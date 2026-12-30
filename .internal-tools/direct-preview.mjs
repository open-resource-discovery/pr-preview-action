import { appendFile, readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { publishFiles } from "./publish-static-preview.mjs";

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function requireString(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Missing " + label);
  return value;
}

function httpsUrl(value, label) {
  const url = new URL(requireString(value, label));
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    throw new Error("Invalid " + label);
  return url;
}

export function loadDirectConfig(env = process.env) {
  const api = httpsUrl(env.GITHUB_API_URL, "GitHub API URL");
  const graphql = httpsUrl(env.GITHUB_GRAPHQL_URL, "GitHub GraphQL URL");
  if (api.origin !== graphql.origin) throw new Error("GitHub API origins differ");

  const eventName = env.GITHUB_EVENT_NAME;
  if (eventName !== "pull_request") throw new Error("Direct preview requires a pull_request event");

  const headRepoId = env.HEAD_REPOSITORY_ID;
  const repoId = env.GITHUB_REPOSITORY_ID;
  if (!headRepoId || !repoId || !/^[1-9][0-9]*$/.test(headRepoId) || headRepoId !== repoId)
    throw new Error("Direct preview only supports same-repository pull requests");

  const prNumber = env.PR_NUMBER;
  if (!/^[1-9][0-9]*$/.test(prNumber)) throw new Error("Invalid pull request number");

  const prAction = requireString(env.PR_ACTION, "PR action");
  if (!["opened", "synchronize", "reopened", "closed"].includes(prAction))
    throw new Error("Unsupported pull_request action: " + prAction);

  const sourceRepository = requireString(env.GITHUB_REPOSITORY, "source repository");
  const targetRepository = env.TARGET_REPOSITORY || sourceRepository;
  if (!REPOSITORY.test(sourceRepository) || !REPOSITORY.test(targetRepository)) throw new Error("Invalid repository");

  const branch = env.TARGET_BRANCH || "main";
  if (
    branch === "HEAD" ||
    branch.startsWith("-") ||
    branch.endsWith(".") ||
    branch.includes("..") ||
    branch.includes("@{") ||
    /[\x00-\x20\x7f~^:?*\\[]/.test(branch) ||
    branch.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))
  ) {
    throw new Error("Invalid target branch");
  }

  const pagesBaseUrl = prAction === "closed" ? "" : env.PAGES_BASE_URL || "";
  if (pagesBaseUrl) httpsUrl(pagesBaseUrl, "Pages URL");

  const configuredHeader = env.COMMENT_HEADER || "pr-preview";
  let commentHeader = configuredHeader.trim();
  if (!commentHeader || configuredHeader.length > 128 || /[^A-Za-z0-9_ -]/.test(configuredHeader)) {
    if (prAction !== "closed") throw new Error("Invalid comment marker");
    // Clean up the files without falling back to another comment's marker.
    commentHeader = null;
  }

  const pathPrefix = env.PREVIEW_PATH_PREFIX || "";

  const config = {
    apiUrl: api.href.replace(/\/+$/, ""),
    graphqlUrl: graphql.href,
    sourceRepository,
    targetRepository,
    token: env.PUBLICATION_TOKEN || env.GITHUB_TOKEN || "",
    sourceToken: env.GITHUB_TOKEN || env.PUBLICATION_TOKEN || "",
    useActionsToken: Boolean(env.GITHUB_TOKEN),
    headRepositoryId: headRepoId,
    prNumber,
    prAction,
    headSha: requireString(env.PR_HEAD_SHA, "PR head SHA"),
    branch,
    pathPrefix,
    pagesBaseUrl,
    commentHeader,
    commentTitle: env.COMMENT_TITLE || "PR Preview",
    commentFooter: env.COMMENT_FOOTER || "",
    qr: env.QR_CODE !== "false",
    qrCommentSuffix: env.QR_COMMENT_SUFFIX || "",
    phase: env.DIRECT_PREVIEW_PHASE || "all",
    includeSearchIndexes: (env.INCLUDE_SEARCH_INDEXES ?? "").toLowerCase() === "true",
    buildDir: env.BUILD_DIR || "build",
    outputFile: env.GITHUB_OUTPUT,
  };

  if (!config.token && !config.sourceToken)
    throw new Error("A GitHub token is required for the direct preview publisher");

  return config;
}

function computeOid(content) {
  return createHash("sha1")
    .update("blob " + content.length + "\0")
    .update(content)
    .digest("hex");
}

export async function readBuildDirectory(buildDir) {
  const files = new Map();

  async function walk(dir, prefix) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      throw new Error("Cannot read build directory: " + error.message);
    }
    for (const entry of entries) {
      const name = entry.name;
      if (
        !name ||
        name === "." ||
        name === ".." ||
        name.startsWith(".git") ||
        name.includes("\0") ||
        name.includes("\\")
      )
        continue;
      const relPath = prefix ? prefix + "/" + name : name;
      if (entry.isDirectory()) {
        await walk(join(dir, name), relPath);
      } else if (entry.isFile()) {
        const content = await readFile(join(dir, name));
        const oid = computeOid(content);
        files.set(relPath, { oid, contents: content.toString("base64") });
      }
    }
  }

  await walk(buildDir, "");
  return files;
}

export function createCommentClient(config, fetchImpl = globalThis.fetch) {
  const headers = {
    "authorization": "Bearer " + config.sourceToken,
    "accept": "application/vnd.github+json",
    "content-type": "application/json",
    "user-agent": "ord-direct-preview",
  };

  async function rawRequest(url, method = "GET", body) {
    const response = await fetchImpl(url, {
      method,
      redirect: "manual",
      headers,
      signal: AbortSignal.timeout(60_000),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error("GitHub API request failed (HTTP " + response.status + "): " + text.slice(0, 200));
    }
    return response.json();
  }

  async function request(resource, method = "GET", body) {
    const url =
      config.apiUrl + "/repos/" + config.sourceRepository.split("/").map(encodeURIComponent).join("/") + "/" + resource;
    return rawRequest(url, method, body);
  }

  async function list(resource) {
    const values = [];
    for (let page = 1; page <= 1000; page++) {
      const sep = resource.includes("?") ? "&" : "?";
      const entries = await request(resource + sep + "per_page=100&page=" + page);
      if (!Array.isArray(entries)) throw new Error("Invalid paginated response from GitHub");
      values.push(...entries);
      if (entries.length < 100) return values;
    }
    throw new Error("GitHub pagination exceeded limits");
  }

  return { request, rawRequest, list };
}

export async function verifyPullRequest(config, fetchImpl = globalThis.fetch) {
  const client = createCommentClient(config, fetchImpl);
  const pr = await client.request("pulls/" + config.prNumber);
  const repoId = pr.base?.repo?.id;
  const headRepoId = pr.head?.repo?.id;
  if (!Number.isSafeInteger(repoId) || repoId !== headRepoId || String(repoId) !== config.headRepositoryId) {
    return { skip: true, reason: "PR identity verification failed" };
  }
  if (config.prAction === "closed") {
    if (pr.state !== "closed") return { skip: true, reason: "PR is not closed" };
    return { action: "closed", pr };
  }
  if (pr.state !== "open" || pr.draft) return { skip: true, reason: "PR is not open or is a draft" };
  if (pr.head?.sha !== config.headSha) return { skip: true, reason: "PR head has changed" };
  return { action: "synchronize", pr };
}

export async function upsertDirectComment(config, action, removed, files, fetchImpl = globalThis.fetch, beforeWrite) {
  const marker = "<!-- " + config.commentHeader + " -->";
  const legacyMarker = "<!-- Sticky Pull Request Comment" + config.commentHeader + " -->";
  const base = config.pagesBaseUrl.replace(/\/+$/, "");
  const previewUrl = [base, config.pathPrefix, "pr-" + config.prNumber].filter(Boolean).join("/") + "/";
  const isClosed = action === "closed";

  let body;
  if (isClosed) {
    body = marker + "\n" + config.commentTitle + " was removed because this PR is closed.";
  } else {
    body = marker + "\n" + config.commentTitle + ": " + previewUrl;
    if (config.qr && config.qrCommentSuffix) body += "\n\n" + config.qrCommentSuffix;
  }
  if (config.commentFooter) body += "\n\n" + config.commentFooter;

  const client = createCommentClient(config, fetchImpl);

  const self = await client.rawRequest(config.apiUrl + "/user").catch(() => null);
  const ownId = Number.isSafeInteger(self?.id) && self.id > 0 ? self.id : null;
  if (ownId === null && !config.useActionsToken) return null;

  const comments = await client.list("issues/" + config.prNumber + "/comments");
  const ownedComments = comments.filter(({ user, body }) => {
    if (typeof body !== "string") return false;
    return ownId === null ? user?.type === "Bot" && user.login === "github-actions[bot]" : user?.id === ownId;
  });
  const existing =
    ownedComments.find(({ body }) => body.split(/\r?\n/, 1)[0] === marker) ??
    ownedComments.find(({ body }) => body.trimEnd().endsWith("\n" + legacyMarker));

  if (isClosed) {
    if (!removed && !existing) return null;
    if (existing?.body === body) return previewUrl;
  }
  if (beforeWrite && !(await beforeWrite())) return null;
  if (existing) {
    await client.request("issues/comments/" + existing.id, "PATCH", { body });
  } else {
    await client.request("issues/" + config.prNumber + "/comments", "POST", { body });
  }
  return previewUrl;
}

export async function runDirectPreview(config, { fetchImpl = globalThis.fetch, log = console.log } = {}) {
  const isClosed = config.prAction === "closed";
  const phase = config.phase || "all";
  if (!["all", "publish", "comment"].includes(phase) || (isClosed && phase !== "all")) {
    throw new Error("Invalid direct preview phase: " + phase);
  }

  const stillCurrent = async () => !(await verifyPullRequest(config, fetchImpl)).skip;
  let result = {};
  const files = isClosed || phase === "comment" ? new Map() : await readBuildDirectory(config.buildDir);
  if (phase !== "comment") {
    const publication = {
      apiUrl: config.apiUrl,
      graphqlUrl: config.graphqlUrl,
      repository: config.targetRepository,
      token: config.token,
      branch: config.branch,
      pathPrefix: config.pathPrefix,
      pr: config.prNumber,
      sha: config.headSha,
      action: isClosed ? "closed" : "synchronize",
    };
    result = await publishFiles(publication, files, { fetchImpl, log, beforeCommit: stillCurrent });
  }

  if (config.commentHeader === null) {
    log("Invalid comment marker. Skipping comment update.");
  } else if (!result.skipped && phase !== "publish") {
    const previewUrl = await upsertDirectComment(
      config,
      config.prAction,
      result.removed,
      files,
      fetchImpl,
      stillCurrent,
    );
    if (previewUrl || !isClosed || result.removed) {
      result.previewUrl = previewUrl;
      if (!previewUrl) result.skipped = true;
    }
  }
  if (result.skipped) log("Skipping preview update.");
  if (config.outputFile) {
    const outputs = [
      `published=${phase === "publish" && !result.skipped}`,
      `removed=${Boolean(result.removed)}`,
      `preview-url=${result.previewUrl ?? ""}`,
    ];
    await appendFile(config.outputFile, outputs.join("\n") + "\n");
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const config = loadDirectConfig();
    await runDirectPreview(config);
  } catch (error) {
    console.error("::error::" + error.message.replace(/[\r\n]/g, " "));
    process.exitCode = 1;
  }
}
