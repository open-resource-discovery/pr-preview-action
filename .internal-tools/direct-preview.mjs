import { appendFile, readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { publishFiles } from "./publish-static-preview.mjs";

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const OID = /^[1-9][0-9]*$/;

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
    !/^[A-Za-z0-9][A-Za-z0-9/_.-]*$/.test(branch) ||
    branch.split("/").some((p) => !p || p.startsWith(".") || p.endsWith(".") || p.endsWith(".lock")) ||
    branch.includes("..")
  ) {
    throw new Error("Invalid target branch");
  }

  const pagesBaseUrl = env.PAGES_BASE_URL || "";
  if (pagesBaseUrl) httpsUrl(pagesBaseUrl, "Pages URL");

  const commentHeader = env.COMMENT_HEADER || "pr-preview";
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(commentHeader)) throw new Error("Invalid comment marker");

  const pathPrefix = env.PREVIEW_PATH_PREFIX || "";

  const config = {
    apiUrl: api.href.replace(/\/+$/, ""),
    graphqlUrl: graphql.href,
    sourceRepository,
    targetRepository,
    token: env.PUBLICATION_TOKEN || env.GITHUB_TOKEN || "",
    sourceToken: env.GITHUB_TOKEN || env.PUBLICATION_TOKEN || "",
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
  async function request(resource, method = "GET", body) {
    const url =
      config.apiUrl + "/repos/" + config.sourceRepository.split("/").map(encodeURIComponent).join("/") + "/" + resource;
    const response = await fetchImpl(url, {
      method,
      redirect: "manual",
      headers: {
        "authorization": "Bearer " + config.sourceToken,
        "accept": "application/vnd.github+json",
        "content-type": "application/json",
        "user-agent": "ord-direct-preview",
      },
      signal: AbortSignal.timeout(60_000),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error("GitHub API request failed (HTTP " + response.status + "): " + text.slice(0, 200));
    }
    return response.json();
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

  return { request, list };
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

export async function upsertDirectComment(config, action, removed, files, fetchImpl = globalThis.fetch) {
  const marker = "<!-- " + config.commentHeader + " -->";
  const prefix = config.pathPrefix ? config.pathPrefix + "/" : "";
  const previewUrl = config.pagesBaseUrl.replace(/\/+$/, "") + "/" + prefix + "pr-" + config.prNumber + "/";

  let body;
  if (action === "closed") {
    if (!removed) return null;
    body = marker + "\n" + config.commentTitle + " was removed because this PR is closed.";
  } else {
    body = marker + "\n" + config.commentTitle + ": " + previewUrl;
    const qr = files.get("pr-preview-qr.png");
    if (
      config.qr &&
      qr &&
      Buffer.from(qr.contents, "base64")
        .subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    ) {
      body += "\n\n[![QR code for the preview](" + previewUrl + "pr-preview-qr.png)](" + previewUrl + ")";
    }
    if (config.commentFooter) body += "\n\n" + config.commentFooter;
  }

  const client = createCommentClient(config, fetchImpl);
  const comments = await client.list("issues/" + config.prNumber + "/comments");
  const existing = comments.find(
    (comment) =>
      comment.user?.type === "Bot" &&
      (comment.user.login === "github-actions[bot]" || comment.user.login?.endsWith("[bot]")) &&
      typeof comment.body === "string" &&
      comment.body.includes(marker),
  );
  if (existing) {
    await client.request("issues/comments/" + existing.id, "PATCH", { body });
  } else {
    await client.request("issues/" + config.prNumber + "/comments", "POST", { body });
  }
  return previewUrl;
}

export async function runDirectPreview(config, { fetchImpl = globalThis.fetch, log = console.log } = {}) {
  const isClosed = config.prAction === "closed";

  let files;
  if (isClosed) {
    files = new Map();
  } else {
    files = await readBuildDirectory(config.buildDir);
  }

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

  const stillCurrent = async () => {
    const client = createCommentClient(config, fetchImpl);
    const pr = await client.request("pulls/" + config.prNumber).catch(() => null);
    if (!pr) return false;
    if (isClosed) return pr.state === "closed";
    return pr.state === "open" && !pr.draft && pr.head?.sha === config.headSha;
  };

  const result = await publishFiles(publication, files, { fetchImpl, log, beforeCommit: stillCurrent });

  if (result.skipped) {
    log("Skipping comment update: PR state changed.");
    if (config.outputFile) {
      await appendFile(config.outputFile, "removed=false\npreview-url=\n");
    }
    return { skipped: true };
  }

  if (!(await stillCurrent())) {
    log("PR state changed after publish; skipping comment.");
    if (config.outputFile) {
      await appendFile(config.outputFile, "removed=" + result.removed + "\npreview-url=\n");
    }
    return { skipped: true };
  }

  const previewUrl = await upsertDirectComment(config, publication.action, result.removed, files, fetchImpl);

  if (config.outputFile) {
    await appendFile(config.outputFile, "removed=" + result.removed + "\npreview-url=" + (previewUrl || "") + "\n");
  }

  return { ...result, previewUrl };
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
