import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  loadDirectConfig,
  readBuildDirectory,
  upsertDirectComment,
  runDirectPreview,
} from "../.internal-tools/direct-preview.mjs";

const BASE_ENV = {
  GITHUB_API_URL: "https://api.github.com",
  GITHUB_GRAPHQL_URL: "https://api.github.com/graphql",
  GITHUB_EVENT_NAME: "pull_request",
  GITHUB_REPOSITORY: "org/repo",
  GITHUB_REPOSITORY_ID: "123",
  HEAD_REPOSITORY_ID: "123",
  PR_NUMBER: "5",
  PR_ACTION: "synchronize",
  PR_HEAD_SHA: "a".repeat(40),
  TARGET_BRANCH: "main",
  PAGES_BASE_URL: "https://org.github.io/repo",
  COMMENT_HEADER: "pr-preview",
  COMMENT_TITLE: "PR Preview",
  COMMENT_FOOTER: "",
  QR_CODE: "true",
  INCLUDE_SEARCH_INDEXES: "false",
  BUILD_DIR: "build",
  GITHUB_TOKEN: "fixture-token",
};

test("loadDirectConfig: accepts valid same-repository pull_request env", () => {
  const config = loadDirectConfig(BASE_ENV);
  assert.equal(config.prNumber, "5");
  assert.equal(config.prAction, "synchronize");
  assert.equal(config.headSha, "a".repeat(40));
  assert.equal(config.targetRepository, "org/repo");
  assert.equal(config.branch, "main");
  assert.equal(config.pagesBaseUrl, "https://org.github.io/repo");
  assert.equal(config.commentHeader, "pr-preview");
  assert.equal(config.qr, true);
});

test("loadDirectConfig: rejects non-pull_request events", () => {
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, GITHUB_EVENT_NAME: "workflow_run" }), /pull_request/);
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, GITHUB_EVENT_NAME: "push" }), /pull_request/);
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, GITHUB_EVENT_NAME: "pull_request_target" }), /pull_request/);
});

test("loadDirectConfig: rejects fork pull requests", () => {
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, HEAD_REPOSITORY_ID: "456" }), /same-repository/);
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, HEAD_REPOSITORY_ID: "" }), /same-repository/);
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, HEAD_REPOSITORY_ID: "0" }), /same-repository/);
});

test("loadDirectConfig: rejects invalid PR number", () => {
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, PR_NUMBER: "0" }), /Invalid pull request number/);
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, PR_NUMBER: "abc" }), /Invalid pull request number/);
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, PR_NUMBER: "" }), /Invalid pull request number/);
});

test("loadDirectConfig: rejects invalid Git branch names", () => {
  for (const branch of [
    "../preview",
    "preview..pages",
    "preview/pages.lock",
    "preview/pages.",
    "preview//pages",
    "preview pages",
    "preview@{next",
    "preview[pages",
    "-preview",
    "HEAD",
  ]) {
    assert.throws(() => loadDirectConfig({ ...BASE_ENV, TARGET_BRANCH: branch }), /Invalid target branch/, branch);
  }
});

test("loadDirectConfig: accepts closed action", () => {
  const config = loadDirectConfig({ ...BASE_ENV, PR_ACTION: "closed" });
  assert.equal(config.prAction, "closed");
});

test("loadDirectConfig: rejects unsupported PR action", () => {
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, PR_ACTION: "edited" }), /Unsupported pull_request action/);
});

test("loadDirectConfig: requires at least one token", () => {
  const env = { ...BASE_ENV };
  delete env.GITHUB_TOKEN;
  assert.throws(() => loadDirectConfig({ ...env, PUBLICATION_TOKEN: "" }), /token/i);
});

test("loadDirectConfig: validates pages base URL", () => {
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, PAGES_BASE_URL: "http://insecure.example.com" }), /Invalid/);
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, PAGES_BASE_URL: "not-a-url" }), /Invalid/);
});

test("loadDirectConfig: accepts custom target repo", () => {
  const config = loadDirectConfig({ ...BASE_ENV, TARGET_REPOSITORY: "org/pages" });
  assert.equal(config.targetRepository, "org/pages");
});

test("readBuildDirectory: reads files and computes OIDs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await writeFile(join(dir, "index.html"), "<html></html>");
    await writeFile(join(dir, "style.css"), "body{}");
    await mkdir(join(dir, "sub"), { recursive: true });
    await writeFile(join(dir, "sub", "page.html"), "<p>sub</p>");
    const files = await readBuildDirectory(dir);
    assert.ok(files.has("index.html"), "includes index.html");
    assert.ok(files.has("style.css"), "includes style.css");
    assert.ok(files.has("sub/page.html"), "includes sub/page.html");
    const { oid, contents } = files.get("index.html");
    const content = Buffer.from(contents, "base64").toString();
    assert.equal(content, "<html></html>");
    const expected = createHash("sha1")
      .update("blob " + content.length + "\0")
      .update(Buffer.from(content))
      .digest("hex");
    assert.equal(oid, expected);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readBuildDirectory: skips .git entries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await mkdir(join(dir, ".git"), { recursive: true });
    await writeFile(join(dir, ".git", "config"), "[core]");
    await writeFile(join(dir, "index.html"), "ok");
    const files = await readBuildDirectory(dir);
    assert.ok(!files.has(".git/config"), ".git/config excluded");
    assert.ok(files.has("index.html"), "index.html included");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readBuildDirectory: computes correct base64 contents", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    await writeFile(join(dir, "image.png"), bytes);
    const files = await readBuildDirectory(dir);
    const { contents } = files.get("image.png");
    assert.deepEqual(Buffer.from(contents, "base64"), bytes);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const SHA = "a".repeat(40);
const COMMIT_OID = "f".repeat(40);

function makeApiMock({
  exists = false,
  namespace = "",
  prState = "open",
  prHeadSha = SHA,
  staleAttempts = 0,
  removedByOther = false,
  prDraft = false,
  failFirstPatch = false,
  hasNojekyll = true,
} = {}) {
  const botUser = { id: 41898282, login: "github-actions[bot]", type: "Bot" };
  const comments = [];
  let commentIdSeq = 1;
  const commits = [];
  const patches = [];
  let previewExists = exists;
  const refReads = [];

  async function fetchImpl(url, options) {
    const method = options?.method ?? "GET";
    const urlStr = url.toString();

    if (method === "POST" && urlStr.includes("/graphql")) {
      const input = JSON.parse(options.body).variables.input;
      commits.push(input);
      const body =
        commits.length <= staleAttempts
          ? { errors: [{ type: "STALE_DATA", message: "Branch moved" }] }
          : {
              data: {
                createCommitOnBranch: {
                  commit: {
                    oid: COMMIT_OID,
                    signature: { isValid: true, wasSignedByGitHub: true, state: "VALID" },
                  },
                },
              },
            };
      if (prState === "closed" && (!body.errors || (removedByOther && commits.length === staleAttempts))) {
        previewExists = false;
      }
      return new Response(JSON.stringify(body));
    }

    if (method === "GET" && urlStr.includes("/git/ref/")) {
      const sha = (10 + refReads.length).toString(16).repeat(40);
      refReads.push(sha);
      return new Response(JSON.stringify({ object: { sha } }));
    }
    if (method === "GET" && urlStr.endsWith("/user")) {
      return Response.json(botUser);
    }
    if (method === "GET" && urlStr.includes("/git/commits/")) {
      return new Response(JSON.stringify({ tree: { sha: "c".repeat(40) } }));
    }
    if (method === "GET" && urlStr.includes("recursive=1")) {
      const tree = previewExists ? [{ path: "index.html", type: "blob", mode: "100644", sha: SHA }] : [];
      return new Response(JSON.stringify({ tree }));
    }
    if (method === "GET" && urlStr.includes("/git/trees/")) {
      const isRoot = urlStr.endsWith("/" + "c".repeat(40));
      const tree = isRoot && hasNojekyll ? [{ path: ".nojekyll", type: "blob", mode: "100644", sha: SHA }] : [];
      if (previewExists) {
        const entry =
          isRoot && namespace
            ? { path: namespace, type: "tree", sha: "e".repeat(40) }
            : { path: "pr-5", type: "tree", sha: "d".repeat(40) };
        tree.push(entry);
      }
      return new Response(JSON.stringify({ tree }));
    }

    if (method === "GET" && urlStr.includes("/pulls/5")) {
      const pr = {
        number: 5,
        state: prState,
        draft: prDraft,
        head: { sha: prHeadSha, repo: { id: 123 } },
        base: { repo: { id: 123 } },
      };
      return new Response(JSON.stringify(pr));
    }

    if (method === "GET" && urlStr.includes("/issues/5/comments")) {
      return new Response(JSON.stringify(comments));
    }
    if (method === "POST" && urlStr.includes("/issues/5/comments")) {
      const body = JSON.parse(options.body);
      const id = commentIdSeq++;
      comments.push({ id, body: body.body, user: botUser });
      return new Response(JSON.stringify({ id }));
    }
    if (method === "PATCH" && urlStr.includes("/issues/comments/")) {
      const id = Number(urlStr.split("/issues/comments/")[1]);
      const body = JSON.parse(options.body);
      patches.push(id);
      if (failFirstPatch && patches.length === 1) return Response.json({}, { status: 503 });
      const comment = comments.find((c) => c.id === id);
      if (comment) comment.body = body.body;
      return new Response(JSON.stringify({ id }));
    }
    return new Response(JSON.stringify({}), { status: 404 });
  }

  return { fetchImpl, commits, comments, patches, refReads };
}

function makeConfig(overrides = {}) {
  return {
    ...loadDirectConfig({
      ...BASE_ENV,
      TARGET_REPOSITORY: "org/pages",
      PAGES_BASE_URL: "https://org.github.io/pages",
      PUBLICATION_TOKEN: "fixture-publication-token",
    }),
    ...overrides,
  };
}

for (const [branch, encodedRef] of [
  ["_preview", "_preview"],
  ["preview+pages", "preview%2Bpages"],
  ["preview./r\u00e9vision", "preview./r%C3%A9vision"],
]) {
  test("deploy and cleanup accept Git branch " + branch, async () => {
    const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
    try {
      await writeFile(join(dir, "index.html"), "<h1>Preview</h1>");
      for (const action of ["synchronize", "closed"]) {
        const closed = action === "closed";
        const api = makeApiMock({ exists: closed, prState: closed ? "closed" : "open" });
        const config = loadDirectConfig({ ...BASE_ENV, BUILD_DIR: dir, PR_ACTION: action, TARGET_BRANCH: branch });
        const refs = [];
        const fetchImpl = (url, options) => {
          const path = new URL(url).pathname;
          if (path.includes("/git/ref/")) refs.push(path);
          return api.fetchImpl(url, options);
        };
        const result = await runDirectPreview(config, { fetchImpl, log: () => {} });
        assert.equal(result.changed, true);
        assert.equal(Boolean(result.removed), closed);
        assert.deepEqual([...new Set(refs)], ["/repos/org/repo/git/ref/heads/" + encodedRef]);
        assert.deepEqual(
          api.commits.map((input) => input.branch.branchName),
          [branch],
        );
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("deploy: publishes files and creates comment", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await writeFile(join(dir, "index.html"), "<html></html>");
    const mock = makeApiMock();
    const config = makeConfig({ buildDir: dir, prAction: "synchronize" });
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.equal(result.changed, true);
    assert.ok(result.previewUrl?.includes("pr-5"), "previewUrl contains pr-5");
    assert.equal(mock.commits.length, 1);
    assert.equal(mock.comments.length, 1);
    assert.ok(mock.comments[0].body.includes("<!-- pr-preview -->"));
    assert.ok(mock.comments[0].body.includes("https://org.github.io/pages/pr-5/"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unchanged preview must verify its publishing commit before reporting success", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "direct-preview-signature-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const buildDir = join(temp, "build");
  await mkdir(buildDir);
  await writeFile(join(buildDir, "index.html"), "Preview");
  const file = (await readBuildDirectory(buildDir)).get("index.html");
  const outputFile = join(temp, "output");
  await writeFile(outputFile, "");
  const config = makeConfig({ buildDir, pathPrefix: "docs", outputFile });
  const api = makeApiMock({ exists: true, namespace: "docs" });
  const valid = { isValid: true, wasSignedByGitHub: true, state: "VALID" };
  let signature = { ...valid, isValid: false };
  let head = COMMIT_OID;
  let historyError = false;
  const fetchImpl = async (url, options) => {
    const target = new URL(url);
    if (target.pathname === "/graphql") {
      const { variables } = JSON.parse(options.body);
      if (variables.input) {
        const response = await api.fetchImpl(url, options);
        const body = await response.json();
        body.data.createCommitOnBranch.commit.signature = signature;
        return Response.json(body);
      }
      assert.deepEqual(variables, { owner: "org", name: "pages", head, path: "docs/pr-5" });
      const nodes = [{ oid: COMMIT_OID, signature }];
      return Response.json({
        data: { repository: { object: { oid: head, history: { nodes } } } },
        ...(historyError ? { errors: [{ message: "Incomplete history" }] } : {}),
      });
    }
    // GitHub has already written the files by the time the signature is checked.
    if (api.commits.length && target.pathname.includes("/git/ref/")) {
      return Response.json({ object: { sha: head } });
    }
    if (api.commits.length && target.searchParams.has("recursive")) {
      return Response.json({ tree: [{ path: "index.html", type: "blob", mode: "100644", sha: file.oid }] });
    }
    return api.fetchImpl(url, options);
  };
  const run = (phase) => runDirectPreview({ ...config, phase }, { fetchImpl, log: () => {} });
  await assert.rejects(run("publish"), /verified GitHub signature/);
  assert.equal(api.commits.length, 1);
  await assert.rejects(run("publish"), /verified GitHub signature/);
  // A different preview can advance the shared branch in the meantime.
  head = "b".repeat(40);
  for (const invalid of [null, { ...valid, wasSignedByGitHub: false }, { ...valid, state: "UNKNOWN_KEY" }]) {
    signature = invalid;
    await assert.rejects(run("all"), /verified GitHub signature/);
  }
  signature = valid;
  historyError = true;
  await assert.rejects(run("all"), /verify preview history/);
  assert.equal(await readFile(outputFile, "utf8"), "");
  assert.equal(api.comments.length, 0);

  historyError = false;
  const result = await run("publish");
  assert.equal(result.changed, false);
  assert.equal(api.commits.length, 1);
  assert.match(await readFile(outputFile, "utf8"), /^published=true$/m);
});

async function previewWithoutMarker(t, { staleAttempts = 0, exists = true } = {}) {
  const temp = await mkdtemp(join(tmpdir(), "direct-preview-marker-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const buildDir = join(temp, "build");
  await mkdir(buildDir);
  if (exists) await writeFile(join(buildDir, "index.html"), "Preview");
  const file = (await readBuildDirectory(buildDir)).get("index.html");
  const outputFile = join(temp, "output");
  await writeFile(outputFile, "");
  const config = makeConfig({ buildDir, pathPrefix: "docs", outputFile });
  const api = makeApiMock({ exists, namespace: "docs", hasNojekyll: false, staleAttempts });
  const history = [];
  const valid = { isValid: true, wasSignedByGitHub: true, state: "VALID" };
  let signature = valid;
  const fetchImpl = async (url, options) => {
    const target = new URL(url);
    if (file && target.searchParams.has("recursive")) {
      return Response.json({ tree: [{ path: "index.html", type: "blob", mode: "100644", sha: file.oid }] });
    }
    if (target.pathname === "/graphql") {
      const { variables } = JSON.parse(options.body);
      if (!variables.input) {
        const head = api.refReads.at(-1);
        assert.deepEqual(variables, { owner: "org", name: "pages", head, path: "docs/pr-5" });
        history.push(head);
        const nodes = [{ oid: COMMIT_OID, signature }];
        return Response.json({ data: { repository: { object: { oid: head, history: { nodes } } } } });
      }
    }
    return api.fetchImpl(url, options);
  };
  const run = (phase, previewSignature = valid) => {
    signature = previewSignature;
    return runDirectPreview({ ...config, phase }, { fetchImpl, log: () => {} });
  };
  return { api, run, history, outputFile };
}

test("a missing Pages marker cannot replace the signature of an unchanged preview", async (t) => {
  const { api, run, outputFile } = await previewWithoutMarker(t);
  for (const phase of ["publish", "all"]) {
    for (const signature of [null, { isValid: false, wasSignedByGitHub: true, state: "INVALID" }]) {
      await assert.rejects(run(phase, signature), /verified GitHub signature/);
    }
  }
  assert.equal(api.commits.length, 0);
  assert.equal(api.comments.length, 0);
  assert.equal(await readFile(outputFile, "utf8"), "");
});

test("adding the Pages marker rechecks the preview signature after the branch moves", async (t) => {
  const { api, run, history, outputFile } = await previewWithoutMarker(t, { staleAttempts: 1 });
  assert.equal((await run("publish")).changed, true);
  assert.equal(api.commits.length, 2);
  assert.deepEqual(history, api.refReads);
  assert.notEqual(history[0], history[1]);
  for (const [i, commit] of api.commits.entries()) {
    assert.equal(commit.expectedHeadOid, history[i]);
    assert.deepEqual(commit.fileChanges, { additions: [{ path: ".nojekyll", contents: "" }], deletions: [] });
  }
  assert.match(await readFile(outputFile, "utf8"), /^published=true$/m);
});

for (const phase of ["publish", "all"]) {
  test("an empty build preserves the existing preview in phase " + phase, async (t) => {
    const temp = await mkdtemp(join(tmpdir(), "direct-preview-empty-"));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const buildDir = join(temp, "build");
    await mkdir(buildDir);
    const outputFile = join(temp, "output");
    await writeFile(outputFile, "");
    const api = makeApiMock({ exists: true });
    const config = makeConfig({ buildDir, outputFile, phase });
    await assert.rejects(runDirectPreview(config, { fetchImpl: api.fetchImpl, log: () => {} }), /empty preview/);
    assert.deepEqual(api.commits, []);
    assert.deepEqual(api.comments, []);
    assert.deepEqual(api.patches, []);
    assert.equal(await readFile(outputFile, "utf8"), "");
  });
}

test("an empty first upload cannot publish just the Pages marker", async (t) => {
  const { api, run, outputFile } = await previewWithoutMarker(t, { exists: false });
  await assert.rejects(run("publish"), /empty preview/);
  assert.equal(api.commits.length, 0);
  assert.equal(await readFile(outputFile, "utf8"), "");
});

test("the example queues overlapping publishers for the same sticky comment", { timeout: 5000 }, async () => {
  const workflow = await readFile(new URL("../examples/pr-preview.yml", import.meta.url), "utf8");
  const publishJob = workflow.replace(/\r\n/g, "\n").split("\n  publish:\n")[1] ?? "";
  const queuesPublishers =
    /^    concurrency:\n      group: ord-pr-preview-\$\{\{ github\.event\.pull_request\.number \}\}\n      queue: max$/m.test(
      publishJob,
    );
  const config = makeConfig({ phase: "comment" });
  const api = makeApiMock();
  const firstListed = Promise.withResolvers();
  const resumeFirst = Promise.withResolvers();
  let lists = 0;
  const fetchImpl = async (url, options) => {
    const response = await api.fetchImpl(url, options);
    if (options.method === "GET" && new URL(url).pathname.endsWith("/issues/5/comments") && ++lists === 1) {
      firstListed.resolve();
      await resumeFirst.promise;
    }
    return response;
  };

  // Model GitHub Actions' single active job in a concurrency group.
  let tail = Promise.resolve();
  const update = () => runDirectPreview(config, { fetchImpl, log: () => {} });
  const submit = () => {
    if (!queuesPublishers) return update();
    tail = tail.then(update);
    return tail;
  };
  const first = submit();
  try {
    await firstListed.promise;
    const second = submit();
    if (!queuesPublishers) await second;
    const listsWhileHeld = lists;
    resumeFirst.resolve();
    await Promise.all([first, second]);
    assert.equal(api.comments.length, 1);
    assert.equal(listsWhileHeld, 1, "the second publisher must wait for the first write");
  } finally {
    resumeFirst.resolve();
  }

  const commentId = api.comments[0].id;
  assert.deepEqual(api.patches, [commentId]);
  await submit();
  assert.equal(api.comments.length, 1);
  assert.deepEqual(api.patches, [commentId, commentId]);
});

test("deploy: updates existing comment instead of creating duplicate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await writeFile(join(dir, "index.html"), "<html></html>");
    const mock = makeApiMock();
    mock.comments.push({
      id: 99,
      body: "<!-- pr-preview -->\nOld preview content",
      user: { id: 41898282, type: "Bot", login: "github-actions[bot]" },
    });
    const config = makeConfig({ buildDir: dir });
    await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.equal(mock.comments.length, 1, "no duplicate comment created");
    assert.ok(mock.comments[0].body.includes("https://org.github.io/pages/pr-5/"), "comment updated");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deploy: includes QR suffix in comment when qrCommentSuffix is provided", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await writeFile(join(dir, "index.html"), "<html></html>");
    const mock = makeApiMock();
    const qrSuffix = '<img src="https://org.github.io/pages/pr-5/pr-preview-qr.png" alt="QR" width="100">';
    const config = makeConfig({ buildDir: dir, qr: true, qrCommentSuffix: qrSuffix });
    await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.ok(mock.comments[0].body.includes("pr-preview-qr.png"), "QR code included in comment via qrCommentSuffix");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deploy: excludes QR code if disabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await writeFile(join(dir, "index.html"), "<html></html>");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    await writeFile(join(dir, "pr-preview-qr.png"), pngBytes);
    const mock = makeApiMock();
    const config = makeConfig({ buildDir: dir, qr: false });
    await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.ok(!mock.comments[0].body.includes("pr-preview-qr.png"), "QR code not in comment when disabled");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const [commentFooter, suffix] of [
  ["", ""],
  ["Powered by preview-action", "\n\nPowered by preview-action"],
]) {
  test(`cleanup: updates the existing comment with footer "${commentFooter}"`, async () => {
    const mock = makeApiMock({ exists: true, prState: "closed" });
    mock.comments.push({
      id: 1,
      body: "<!-- pr-preview -->\nPR Preview: https://org.github.io/pages/pr-5/",
      user: { id: 41898282, type: "Bot", login: "github-actions[bot]" },
    });
    const config = makeConfig({ prAction: "closed", commentFooter });
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.equal(result.removed, true);
    assert.equal(mock.commits.length, 1);
    const commitInput = mock.commits[0];
    assert.ok(commitInput.fileChanges.deletions.length > 0, "has deletions");
    assert.equal(mock.comments.length, 1);
    assert.equal(mock.comments[0].id, 1);
    const body = `<!-- pr-preview -->\nPR Preview was removed because this PR is closed.${suffix}`;
    assert.equal(mock.comments[0].body, body);
  });
}

test("cleanup: no-op when preview does not exist", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    const mock = makeApiMock({ exists: false, prState: "closed" });
    const config = makeConfig({ buildDir: dir, prAction: "closed" });
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.equal(result.removed, false);
    assert.equal(mock.commits.length, 0, "no commit on no-op cleanup");
    assert.deepEqual(mock.comments, []);
    assert.deepEqual(mock.patches, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const removedByOther of [true, false]) {
  const outcome = removedByOther ? "gone" : "still present";
  test("cleanup: rechecks the branch after five conflicts, preview " + outcome, async () => {
    const mock = makeApiMock({ exists: true, prState: "closed", staleAttempts: 5, removedByOther });
    mock.comments.push({
      id: 42,
      body: "<!-- pr-preview -->\nPR Preview: https://org.github.io/pages/pr-5/",
      user: { id: 41898282, login: "github-actions[bot]", type: "Bot" },
    });
    const config = makeConfig({ prAction: "closed" });
    const run = () => runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });

    if (removedByOther) {
      const result = await run();
      assert.equal(result.removed, true);
      assert.equal(result.changed, false);
      assert.equal(result.oid, mock.refReads.at(-1));
      assert.deepEqual(mock.patches, [42]);
      assert.match(mock.comments[0].body, /was removed/);
    } else {
      await assert.rejects(run, /failed to publish the preview after 5 attempts/);
      assert.deepEqual(mock.patches, []);
      assert.match(mock.comments[0].body, /PR Preview: https/);
    }
    assert.equal(mock.comments.length, 1);
    assert.equal(mock.commits.length, 5);
    assert.equal(mock.refReads.length, 6);
  });
}

test("cleanup: ignores a quoted marker in another comment from the same bot", async () => {
  const mock = makeApiMock({ prState: "closed" });
  const user = { id: 41898282, login: "github-actions[bot]", type: "Bot" };
  const unrelated = "Release notes\n> <!-- pr-preview -->\n> Example";
  mock.comments.push({ id: 12, body: unrelated, user });
  const config = makeConfig({ prAction: "closed" });
  const run = () => runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });

  await run();
  assert.deepEqual(mock.patches, []);
  assert.equal(mock.comments.length, 1);

  mock.comments.push({ id: 42, body: "<!-- pr-preview -->\r\nPR Preview: https://org.github.io/pages/pr-5/", user });
  await run();
  assert.deepEqual(mock.patches, [42]);
  assert.equal(mock.comments[0].body, unrelated);
  assert.match(mock.comments[1].body, /was removed/);
});

test("cleanup: retries an existing removal comment after a successful deletion", async () => {
  const mock = makeApiMock({ exists: true, prState: "closed", failFirstPatch: true });
  mock.comments.push({
    id: 42,
    body: "<!-- pr-preview -->\nPR Preview: https://org.github.io/pages/pr-5/",
    user: { id: 41898282, login: "github-actions[bot]", type: "Bot" },
  });
  const config = makeConfig({ prAction: "closed" });
  const run = () => runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });

  await assert.rejects(run, /HTTP 503/);
  assert.equal(mock.commits.length, 1);
  assert.match(mock.comments[0].body, /PR Preview: https/);
  const retry = await run();
  assert.equal(retry.removed, false);
  assert.equal(retry.changed, false);
  assert.equal(mock.comments.length, 1);
  assert.equal(mock.comments[0].id, 42);
  assert.match(mock.comments[0].body, /was removed/);
  await run();
  assert.equal(mock.commits.length, 1);
  assert.deepEqual(mock.patches, [42, 42]);
});

for (const header of ["pr-preview", "Docs Preview"]) {
  for (const prAction of ["synchronize", "closed"]) {
    test(`legacy comment with header "${header}" is updated on ${prAction}`, async () => {
      const isClosed = prAction === "closed";
      const namespace = "explorer";
      const config = loadDirectConfig({
        ...BASE_ENV,
        PR_ACTION: prAction,
        DIRECT_PREVIEW_PHASE: isClosed ? "all" : "comment",
        COMMENT_HEADER: header,
        PREVIEW_PATH_PREFIX: namespace,
      });
      const mock = makeApiMock({ exists: isClosed, namespace, prState: isClosed ? "closed" : "open" });
      const legacyBody = `Old preview\n<!-- Sticky Pull Request Comment${header} -->`;
      const foreign = { id: 10, body: legacyBody, user: { id: 10, login: "other-bot[bot]", type: "Bot" } };
      mock.comments.push(structuredClone(foreign), {
        id: 42,
        body: legacyBody,
        user: { id: 41898282, login: "github-actions[bot]", type: "Bot" },
      });

      const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });

      assert.equal(mock.comments.length, 2);
      assert.deepEqual(mock.comments[0], foreign);
      assert.equal(mock.comments[1].id, 42);
      assert.ok(mock.comments[1].body.startsWith(`<!-- ${header} -->\n`));
      if (isClosed) {
        assert.equal(result.removed, true);
        assert.equal(mock.commits.length, 1);
        assert.deepEqual(mock.commits[0].fileChanges.deletions, [{ path: "explorer/pr-5/index.html" }]);
        assert.match(mock.comments[1].body, /removed/);
      } else {
        const previewUrl = "https://org.github.io/repo/explorer/pr-5/";
        assert.equal(result.previewUrl, previewUrl);
        assert.ok(mock.comments[1].body.includes(previewUrl));
      }
    });
  }
}

test("skips when PR head changes between setup and publish", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await writeFile(join(dir, "index.html"), "<html></html>");
    const differentSha = "b".repeat(40);
    const mock = makeApiMock({ prHeadSha: differentSha });
    const config = makeConfig({ buildDir: dir, headSha: SHA });
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.equal(result.skipped, true);
    assert.equal(mock.commits.length, 0, "no commit published for stale head");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("skips when PR is a draft", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await writeFile(join(dir, "index.html"), "<html></html>");
    const mock = makeApiMock({ prDraft: true });
    const config = makeConfig({ buildDir: dir });
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.equal(result.skipped, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("handles stale head OID on publish with retry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await writeFile(join(dir, "index.html"), "<html></html>");
    const mock = makeApiMock({ staleAttempts: 1 });
    const config = makeConfig({ buildDir: dir });
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.equal(result.changed, true);
    assert.ok(mock.commits.length >= 2, "retried after stale head");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("respects custom pathPrefix in comment URL and publication path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await writeFile(join(dir, "index.html"), "<html></html>");
    const mock = makeApiMock();
    const config = makeConfig({ buildDir: dir, pathPrefix: "custom-ns" });
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.ok(result.previewUrl?.includes("custom-ns/pr-5/"), "URL includes pathPrefix");
    const additions = mock.commits[0].fileChanges.additions.map((a) => a.path);
    assert.ok(
      additions.some((p) => p.startsWith("custom-ns/pr-5/")),
      "published under pathPrefix",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("upsertDirectComment: foreign bot with marker is not reused (own ID required)", async () => {
  // A different bot (id 10) posted a comment with our marker.
  // The caller is github-actions[bot] (id 41898282).
  // The foreign bot's comment must NOT be patched — a new POST must occur.
  const config = makeConfig({ prNumber: "5", commentHeader: "my-preview" });
  const comments = [
    { id: 10, body: "<!-- my-preview -->\nForeign bot body", user: { id: 10, type: "Bot", login: "other-bot[bot]" } },
    { id: 11, body: "some other comment", user: { id: 99, type: "User", login: "human" } },
  ];
  const patchedIds = [];
  let postCalled = false;
  const fetchImpl = async (url, options) => {
    const method = options?.method ?? "GET";
    const urlStr = url.toString();
    if (method === "GET" && urlStr.endsWith("/user")) {
      return new Response(JSON.stringify({ id: 41898282, login: "github-actions[bot]", type: "Bot" }));
    }
    if (method === "GET") return new Response(JSON.stringify(comments));
    if (method === "PATCH") {
      patchedIds.push(Number(urlStr.split("/comments/")[1]));
      return new Response(JSON.stringify({}));
    }
    if (method === "POST") {
      postCalled = true;
      return new Response(JSON.stringify({ id: 20 }));
    }
    return new Response(JSON.stringify({}));
  };
  await upsertDirectComment(config, "synchronize", false, new Map(), fetchImpl);
  assert.equal(patchedIds.length, 0, "must not patch a foreign bot's comment");
  assert.ok(postCalled, "must create a new comment when only foreign bots are present");
});

test("upsertDirectComment: own comment by ID is reused even when foreign bot comment comes first", async () => {
  // Foreign bot (id 12) comment appears before own (id 11 = actions-bot id 41898282).
  // Only comment 11 must receive a PATCH; comment 12 must be untouched.
  const config = makeConfig({ prNumber: "5", commentHeader: "pr-preview" });
  const ownId = 41898282;
  const comments = [
    { id: 12, body: "<!-- pr-preview -->\nForeign first", user: { id: 12, type: "Bot", login: "other-bot[bot]" } },
    {
      id: 11,
      body: "<!-- pr-preview -->\nOwn second",
      user: { id: ownId, type: "Bot", login: "github-actions[bot]" },
    },
  ];
  const patchedIds = [];
  const fetchImpl = async (url, options) => {
    const method = options?.method ?? "GET";
    const urlStr = url.toString();
    if (method === "GET" && urlStr.endsWith("/user")) {
      return new Response(JSON.stringify({ id: ownId, login: "github-actions[bot]", type: "Bot" }));
    }
    if (method === "GET") return new Response(JSON.stringify(comments));
    if (method === "PATCH") {
      patchedIds.push(Number(urlStr.split("/comments/")[1]));
      return new Response(JSON.stringify({}));
    }
    if (method === "POST") throw new Error("Must not create duplicate comment");
    return new Response(JSON.stringify({}));
  };
  await upsertDirectComment(config, "synchronize", false, new Map(), fetchImpl);
  assert.equal(patchedIds.length, 1, "must patch exactly one comment");
  assert.equal(patchedIds[0], 11, "must patch the own comment (id 11), not the foreign one (id 12)");
});

test("upsertDirectComment: own comment by ID is reused when it appears before foreign bot comment", async () => {
  // Reverse order: own (id 11) before foreign (id 12). Same expectation.
  const config = makeConfig({ prNumber: "5", commentHeader: "pr-preview" });
  const ownId = 41898282;
  const comments = [
    {
      id: 11,
      body: "<!-- pr-preview -->\nOwn first",
      user: { id: ownId, type: "Bot", login: "github-actions[bot]" },
    },
    { id: 12, body: "<!-- pr-preview -->\nForeign second", user: { id: 12, type: "Bot", login: "other-bot[bot]" } },
  ];
  const patchedIds = [];
  const fetchImpl = async (url, options) => {
    const method = options?.method ?? "GET";
    const urlStr = url.toString();
    if (method === "GET" && urlStr.endsWith("/user")) {
      return new Response(JSON.stringify({ id: ownId, login: "github-actions[bot]", type: "Bot" }));
    }
    if (method === "GET") return new Response(JSON.stringify(comments));
    if (method === "PATCH") {
      patchedIds.push(Number(urlStr.split("/comments/")[1]));
      return new Response(JSON.stringify({}));
    }
    if (method === "POST") throw new Error("Must not create duplicate comment");
    return new Response(JSON.stringify({}));
  };
  await upsertDirectComment(config, "synchronize", false, new Map(), fetchImpl);
  assert.equal(patchedIds.length, 1, "must patch exactly one comment");
  assert.equal(patchedIds[0], 11, "must patch the own comment (id 11), not the foreign one (id 12)");
});

for (const publicationToken of [BASE_ENV.GITHUB_TOKEN, "fixture-target-pat"]) {
  test(`Actions comments survive a /user 403 with ${publicationToken} for publication`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, "index.html"), "preview");
    const env = { ...BASE_ENV, BUILD_DIR: dir, TARGET_REPOSITORY: "org/pages", PUBLICATION_TOKEN: publicationToken };
    const open = makeApiMock();
    const closed = makeApiMock({ exists: true, prState: "closed" });
    const foreign = { id: 12, body: "<!-- pr-preview -->", user: { type: "Bot", login: "other[bot]" } };
    open.comments.push(structuredClone(foreign));
    const writes = [];
    const wrongToken = [];
    async function run(phase, close = false) {
      const config = loadDirectConfig({
        ...env,
        DIRECT_PREVIEW_PHASE: phase,
        PR_ACTION: close ? "closed" : "synchronize",
      });
      const fetchImpl = async (url, opts) => {
        const path = new URL(url).pathname;
        const target = path === "/graphql" || path.startsWith("/repos/org/pages/git/");
        if (opts.headers.authorization !== "Bearer " + (target ? publicationToken : BASE_ENV.GITHUB_TOKEN))
          wrongToken.push(path);
        if (path === "/user") return new Response(null, { status: 403 });
        if (!target && opts.method !== "GET") writes.push(opts.method + " " + path);
        return (close ? closed : open).fetchImpl(url, opts);
      };
      await runDirectPreview(config, { fetchImpl, log: () => {} });
    }
    await run("publish");
    assert.equal(open.commits.length, 1);
    assert.deepEqual(writes, []);
    await run("comment");
    assert.deepEqual(writes, ["POST /repos/org/repo/issues/5/comments"]);
    await run("comment");
    closed.comments.push(...open.comments);
    await run("all", true);
    assert.equal(closed.commits.length, 1);
    assert.deepEqual(writes.slice(1), Array(2).fill("PATCH /repos/org/repo/issues/comments/1"));
    assert.deepEqual(wrongToken, []);
    assert.deepEqual(closed.comments[0], foreign);
    assert.match(closed.comments[1].body, /removed/);
  });
}

for (const status of [401, 403, 500]) {
  test(`PAT-only source skips writes on /user HTTP ${status}`, async () => {
    const config = loadDirectConfig({ ...BASE_ENV, GITHUB_TOKEN: "", PUBLICATION_TOKEN: "fixture-pat" });
    const calls = [];
    const fetchImpl = async (url, { method }) => {
      calls.push(method + " " + new URL(url).pathname);
      return new Response(null, { status });
    };
    assert.equal(await upsertDirectComment(config, "synchronize", false, new Map(), fetchImpl), null);
    assert.deepEqual(calls, ["GET /user"]);
  });
}

test("runDirectPreview: phase=publish does not post a comment (comment deferred to comment step)", async () => {
  // phase=publish is set by the action.yml Publish step. It must NOT create
  // a comment — the comment step runs later after the wait steps.
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await writeFile(join(dir, "index.html"), "<html></html>");
    const mock = makeApiMock();
    const config = makeConfig({ buildDir: dir, phase: "publish", outputFile: join(dir, "outputs") });
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.ok(!result.skipped, "phase=publish: should not skip");
    assert.match(await readFile(config.outputFile, "utf8"), /^published=true$/m);
    assert.equal(mock.comments.length, 0, "phase=publish: must not create a comment");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runDirectPreview: skipped publish produces no comment", async () => {
  // If the PR head changes before publish commits (beforeCommit returns false),
  // the result is skipped and no comment must be posted.
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await writeFile(join(dir, "index.html"), "<html></html>");
    const mock = makeApiMock({ prHeadSha: "changed" });
    const config = makeConfig({ buildDir: dir, phase: "publish", outputFile: join(dir, "outputs") });
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.ok(result.skipped, "PR head mismatch should skip");
    assert.match(await readFile(config.outputFile, "utf8"), /^published=false$/m);
    assert.equal(mock.comments.length, 0, "skipped publish must not create a comment");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("upsertDirectComment: pagination — own comment on page 2 is found and reused", async () => {
  // Simulate GitHub pagination: page 1 returns 100 entries (all foreign bots),
  // page 2 returns the own comment.
  const config = makeConfig({ prNumber: "5", commentHeader: "pr-preview" });
  const ownId = 41898282;
  const page1 = Array.from({ length: 100 }, (_, i) => ({
    id: 100 + i,
    body: "other content",
    user: { id: 200 + i, type: "Bot", login: `bot-${i}[bot]` },
  }));
  const page2 = [
    {
      id: 999,
      body: "<!-- pr-preview -->\nOwn comment on page 2",
      user: { id: ownId, type: "Bot", login: "github-actions[bot]" },
    },
  ];
  const patchedIds = [];
  const fetchImpl = async (url, options) => {
    const method = options?.method ?? "GET";
    const urlStr = url.toString();
    if (method === "GET" && urlStr.endsWith("/user")) {
      return new Response(JSON.stringify({ id: ownId, login: "github-actions[bot]", type: "Bot" }));
    }
    if (method === "GET" && urlStr.includes("/issues/5/comments")) {
      const data = urlStr.includes("page=2") ? page2 : page1;
      return new Response(JSON.stringify(data));
    }
    if (method === "PATCH") {
      patchedIds.push(Number(urlStr.split("/comments/")[1]));
      return new Response(JSON.stringify({}));
    }
    if (method === "POST") throw new Error("Must not create a new comment when own exists on page 2");
    return new Response(JSON.stringify({}));
  };
  await upsertDirectComment(config, "synchronize", false, new Map(), fetchImpl);
  assert.equal(patchedIds.length, 1, "pagination: must find and patch own comment on page 2");
  assert.equal(patchedIds[0], 999, "pagination: must patch the own comment (id 999)");
});

test("upsertDirectComment: repeated run does not create a duplicate comment", async () => {
  // Simulates two sequential runs with the same github-actions[bot] token.
  // After the first run a comment exists. The second run must PATCH, not POST.
  const config = makeConfig({ prNumber: "5", commentHeader: "pr-preview" });
  const ownId = 41898282;
  const comments = [];
  let commentIdSeq = 1;
  const patchedIds = [];
  const fetchImpl = async (url, options) => {
    const method = options?.method ?? "GET";
    const urlStr = url.toString();
    if (method === "GET" && urlStr.endsWith("/user")) {
      return new Response(JSON.stringify({ id: ownId, login: "github-actions[bot]", type: "Bot" }));
    }
    if (method === "GET" && urlStr.includes("/issues/5/comments")) {
      return new Response(JSON.stringify(comments));
    }
    if (method === "POST" && urlStr.includes("/issues/5/comments")) {
      const body = JSON.parse(options.body);
      const id = commentIdSeq++;
      comments.push({ id, body: body.body, user: { id: ownId, type: "Bot", login: "github-actions[bot]" } });
      return new Response(JSON.stringify({ id }));
    }
    if (method === "PATCH") {
      patchedIds.push(Number(urlStr.split("/comments/")[1]));
      const body = JSON.parse(options.body);
      const comment = comments.find((c) => c.id === Number(urlStr.split("/comments/")[1]));
      if (comment) comment.body = body.body;
      return new Response(JSON.stringify({}));
    }
    return new Response(JSON.stringify({}), { status: 404 });
  };

  // First run: should create a new comment
  await upsertDirectComment(config, "synchronize", false, new Map(), fetchImpl);
  assert.equal(comments.length, 1, "first run: one comment created");
  assert.equal(patchedIds.length, 0, "first run: no patch yet");

  // Second run: should reuse (patch) the existing comment
  await upsertDirectComment(config, "synchronize", false, new Map(), fetchImpl);
  assert.equal(comments.length, 1, "second run: no duplicate created");
  assert.equal(patchedIds.length, 1, "second run: existing comment patched");
  assert.equal(patchedIds[0], 1, "second run: patched the original comment");
});

test("upsertDirectComment: does not match non-bot comments", async () => {
  const config = makeConfig({ prNumber: "5", commentHeader: "pr-preview" });
  const comments = [{ id: 20, body: "<!-- pr-preview -->\nmanual comment", user: { type: "User", login: "human" } }];
  let postCalled = false;
  const fetchImpl = async (url, options) => {
    const method = options?.method ?? "GET";
    if (method === "GET") return new Response(JSON.stringify(comments));
    if (method === "POST") {
      postCalled = true;
      return new Response(JSON.stringify({ id: 21 }));
    }
    if (method === "PATCH") throw new Error("Should not patch a human comment");
    return new Response(JSON.stringify({}));
  };
  await upsertDirectComment(config, "synchronize", false, new Map(), fetchImpl);
  assert.ok(postCalled, "created new comment rather than patching human comment");
});

test("deploy: comment includes footer when configured", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await writeFile(join(dir, "index.html"), "<html></html>");
    const mock = makeApiMock();
    const config = makeConfig({ buildDir: dir, commentFooter: "Powered by preview-action" });
    await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.ok(mock.comments[0].body.includes("Powered by preview-action"), "footer in comment");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadDirectConfig: rejects invalid comment header", () => {
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, COMMENT_HEADER: "bad header!" }), /Invalid comment marker/);
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, COMMENT_HEADER: "a".repeat(129) }), /Invalid comment marker/);
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, COMMENT_HEADER: "   " }), /Invalid comment marker/);
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, COMMENT_HEADER: "Docs\nPreview" }), /Invalid comment marker/);
});

test("publish: an invalid comment header prevents the first preview commit", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "index.html"), "Preview");
  const mock = makeApiMock();
  const env = { ...BASE_ENV, BUILD_DIR: dir, DIRECT_PREVIEW_PHASE: "publish", COMMENT_HEADER: "bad header!" };
  const run = async () => runDirectPreview(loadDirectConfig(env), { fetchImpl: mock.fetchImpl, log: () => {} });

  await assert.rejects(run, /Invalid comment marker/);
  assert.deepEqual(mock.commits, []);
  assert.deepEqual(mock.comments, []);
});

test("cleanup: an old HTTP Pages URL does not block removal or override a reopened PR", async () => {
  const env = { ...BASE_ENV, PAGES_BASE_URL: "http://pages.example.test" };
  const config = loadDirectConfig({ ...env, PR_ACTION: "closed" });
  const original = {
    id: 42,
    body: "<!-- pr-preview -->\nPR Preview: http://pages.example.test/pr-5/",
    user: { id: 41898282, login: "github-actions[bot]", type: "Bot" },
  };
  for (const prState of ["open", "closed"]) {
    const mock = makeApiMock({ exists: true, prState });
    mock.comments.push(structuredClone(original));
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    if (prState === "open") {
      assert.equal(result.skipped, true);
      assert.deepEqual(mock.commits, []);
      assert.deepEqual(mock.patches, []);
      assert.deepEqual(mock.comments, [original]);
    } else {
      assert.equal(result.removed, true);
      assert.equal(mock.commits.length, 1);
      assert.deepEqual(mock.commits[0].fileChanges.deletions, [{ path: "pr-5/index.html" }]);
      assert.equal(mock.comments.length, 1);
      assert.equal(mock.comments[0].id, original.id);
      assert.equal(mock.comments[0].body, "<!-- pr-preview -->\nPR Preview was removed because this PR is closed.");
    }
  }
});

test("publish: an HTTP Pages URL is rejected before the first write", async () => {
  const mock = makeApiMock();
  const env = { ...BASE_ENV, DIRECT_PREVIEW_PHASE: "publish", PAGES_BASE_URL: "http://pages.example.test" };
  const run = async () => runDirectPreview(loadDirectConfig(env), { fetchImpl: mock.fetchImpl, log: () => {} });
  await assert.rejects(run, /Invalid Pages URL/);
  assert.deepEqual(mock.commits, []);
  assert.deepEqual(mock.comments, []);
});

test("cleanup: an invalid comment header still permits verified removal without touching comments", async () => {
  const config = loadDirectConfig({ ...BASE_ENV, PR_ACTION: "closed", COMMENT_HEADER: "bad header!" });
  const original = {
    id: 42,
    body: "<!-- pr-preview -->\nPR Preview: https://org.github.io/repo/pr-5/",
    user: { id: 41898282, login: "github-actions[bot]", type: "Bot" },
  };
  for (const prState of ["open", "closed"]) {
    const mock = makeApiMock({ exists: true, prState });
    mock.comments.push(structuredClone(original));
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });

    assert.deepEqual(mock.comments, [original]);
    assert.deepEqual(mock.patches, []);
    if (prState === "open") {
      assert.equal(result.skipped, true);
      assert.deepEqual(mock.commits, []);
    } else {
      assert.equal(result.removed, true);
      assert.equal(mock.commits.length, 1);
      assert.deepEqual(mock.commits[0].fileChanges.deletions, [{ path: "pr-5/index.html" }]);
    }
  }
});

test("loadDirectConfig: accepts custom TARGET_REPOSITORY", () => {
  const config = loadDirectConfig({ ...BASE_ENV, TARGET_REPOSITORY: "other-org/pages" });
  assert.equal(config.targetRepository, "other-org/pages");
  assert.equal(config.sourceRepository, "org/repo");
});

// ---------------------------------------------------------------------------
// Path-prefix scenario tests (Bug #1)
// The setup step resolves umbrella-dir into preview_target_folder=<dir>/pr-N.
// direct-preview.mjs must receive only the umbrella-dir part (pathPrefix) so
// that publishFiles can append pr-N itself without duplication.
// ---------------------------------------------------------------------------

function makeApiMockForPrefix({
  prNumber = "42",
  prState = "open",
  prHeadSha = SHA,
  exists = false,
  pathPrefix = "catalog",
} = {}) {
  const comments = [];
  let commentIdSeq = 1;
  const commits = [];

  // Build a multi-level OID map for tree navigation.
  // E.g. pathPrefix="docs/nested" → root→docs→nested→pr-N
  const ROOT_TREE_OID = "c0".repeat(20);
  const PR_TREE_OID = "e0".repeat(20);
  const prFiles = exists ? [{ path: "index.html", type: "blob", mode: "100644", sha: SHA }] : [];
  const segments = pathPrefix.split("/");
  const segOids = segments.map((_, i) => ("b" + (i + 1)).padEnd(40, "0"));
  const oidMap = new Map();
  oidMap.set(ROOT_TREE_OID, [
    { path: ".nojekyll", type: "blob", mode: "100644", sha: SHA },
    ...(exists ? [{ path: segments[0], type: "tree", sha: segOids[0] }] : []),
  ]);
  for (let i = 0; i < segments.length; i++) {
    if (i < segments.length - 1) {
      oidMap.set(segOids[i], exists ? [{ path: segments[i + 1], type: "tree", sha: segOids[i + 1] }] : []);
    } else {
      oidMap.set(segOids[i], exists ? [{ path: "pr-" + prNumber, type: "tree", sha: PR_TREE_OID }] : []);
    }
  }
  oidMap.set(PR_TREE_OID, prFiles);

  async function fetchImpl(url, options) {
    const method = options?.method ?? "GET";
    const urlStr = url.toString();

    if (method === "POST" && urlStr.includes("/graphql")) {
      const input = JSON.parse(options.body).variables.input;
      commits.push(input);
      return new Response(
        JSON.stringify({
          data: {
            createCommitOnBranch: {
              commit: { oid: COMMIT_OID, signature: { isValid: true, wasSignedByGitHub: true, state: "VALID" } },
            },
          },
        }),
      );
    }
    if (method === "GET" && urlStr.endsWith("/user")) {
      return new Response(JSON.stringify({ id: 41898282, login: "github-actions[bot]", type: "Bot" }));
    }
    if (method === "GET" && urlStr.includes("/git/ref/")) {
      return new Response(JSON.stringify({ object: { sha: SHA } }));
    }
    if (method === "GET" && urlStr.includes("/git/commits/")) {
      return new Response(JSON.stringify({ tree: { sha: ROOT_TREE_OID } }));
    }
    if (method === "GET" && urlStr.includes("recursive=1")) {
      return new Response(JSON.stringify({ tree: prFiles }));
    }
    for (const [oid, tree] of oidMap) {
      if (urlStr.includes("/git/trees/" + oid)) {
        return new Response(JSON.stringify({ tree }));
      }
    }
    if (method === "GET" && urlStr.includes("/git/trees/")) {
      return new Response(JSON.stringify({ tree: oidMap.get(ROOT_TREE_OID) }));
    }
    if (method === "GET" && urlStr.includes("/pulls/" + prNumber)) {
      return new Response(
        JSON.stringify({
          number: Number(prNumber),
          state: prState,
          draft: false,
          head: { sha: prHeadSha, repo: { id: 123 } },
          base: { repo: { id: 123 } },
        }),
      );
    }
    if (method === "GET" && urlStr.includes("/issues/" + prNumber + "/comments")) {
      return new Response(JSON.stringify(comments));
    }
    if (method === "POST" && urlStr.includes("/issues/" + prNumber + "/comments")) {
      const body = JSON.parse(options.body);
      const id = commentIdSeq++;
      comments.push({ id, body: body.body, user: { type: "Bot", login: "github-actions[bot]" } });
      return new Response(JSON.stringify({ id }));
    }
    if (method === "PATCH" && urlStr.includes("/issues/comments/")) {
      const id = Number(urlStr.split("/issues/comments/")[1]);
      const body = JSON.parse(options.body);
      const comment = comments.find((c) => c.id === id);
      if (comment) comment.body = body.body;
      return new Response(JSON.stringify({ id }));
    }
    return new Response(JSON.stringify({}), { status: 404 });
  }

  return { fetchImpl, commits, comments };
}

function makeConfigForPR42(pathPrefix, pagesBaseUrl, targetRepository = "org/pages") {
  return makeConfig({
    prNumber: "42",
    headSha: SHA,
    pathPrefix,
    pagesBaseUrl,
    targetRepository,
    sourceRepository: "org/catalog",
  });
}

// Scenario A: cross-repo (org/catalog → org/pages), no umbrella-dir
// setup computes UMBRELLA_DIR=catalog → preview_target_folder=catalog/pr-42
// pathPrefix must be "catalog", not "catalog/pr-42"
// Expected index.html path: catalog/pr-42/index.html
test("path-prefix A synchronize: cross-repo without umbrella-dir → catalog/pr-42/index.html", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await writeFile(join(dir, "index.html"), "<html></html>");
    const mock = makeApiMockForPrefix({ prNumber: "42" });
    const config = { ...makeConfigForPR42("catalog", "https://org.github.io/pages"), buildDir: dir };
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.equal(result.changed, true, "A sync: should publish");
    const additions = mock.commits[0].fileChanges.additions.map((a) => a.path);
    assert.ok(
      additions.some((p) => p === "catalog/pr-42/index.html"),
      "A sync: index.html at catalog/pr-42/index.html, got: " + JSON.stringify(additions),
    );
    assert.ok(result.previewUrl?.includes("catalog/pr-42/"), "A sync: previewUrl contains catalog/pr-42/");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("path-prefix A closed: cross-repo without umbrella-dir removes catalog/pr-42/", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    const mock = makeApiMockForPrefix({ prNumber: "42", prState: "closed", exists: true, pathPrefix: "catalog" });
    mock.comments.push({
      id: 1,
      body: "<!-- pr-preview -->\nPR Preview: https://org.github.io/pages/catalog/pr-42/",
      user: { id: 41898282, type: "Bot", login: "github-actions[bot]" },
    });
    const config = { ...makeConfigForPR42("catalog", "https://org.github.io/pages", "org/pages"), prAction: "closed" };
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.equal(result.removed, true, "A closed: should remove");
    const deletions = mock.commits[0].fileChanges.deletions.map((d) => d.path);
    assert.ok(
      deletions.some((p) => p.startsWith("catalog/pr-42/")),
      "A closed: deletion under catalog/pr-42/, got: " + JSON.stringify(deletions),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Scenario B: same-repo (org/catalog → org/catalog), no umbrella-dir
// setup computes UMBRELLA_DIR=pr-preview → preview_target_folder=pr-preview/pr-42
// pathPrefix must be "pr-preview"
// Expected index.html path: pr-preview/pr-42/index.html
test("path-prefix B synchronize: same-repo without umbrella-dir → pr-preview/pr-42/index.html", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await writeFile(join(dir, "index.html"), "<html></html>");
    const mock = makeApiMockForPrefix({ prNumber: "42" });
    const config = {
      ...makeConfigForPR42("pr-preview", "https://org.github.io/catalog"),
      targetRepository: "org/catalog",
      sourceRepository: "org/catalog",
      buildDir: dir,
    };
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.equal(result.changed, true, "B sync: should publish");
    const additions = mock.commits[0].fileChanges.additions.map((a) => a.path);
    assert.ok(
      additions.some((p) => p === "pr-preview/pr-42/index.html"),
      "B sync: index.html at pr-preview/pr-42/index.html, got: " + JSON.stringify(additions),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("path-prefix B closed: same-repo without umbrella-dir removes pr-preview/pr-42/", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    const mock = makeApiMockForPrefix({ prNumber: "42", prState: "closed", exists: true, pathPrefix: "pr-preview" });
    mock.comments.push({
      id: 1,
      body: "<!-- pr-preview -->\nPR Preview: https://org.github.io/catalog/pr-preview/pr-42/",
      user: { id: 41898282, type: "Bot", login: "github-actions[bot]" },
    });
    const config = {
      ...makeConfigForPR42("pr-preview", "https://org.github.io/catalog"),
      targetRepository: "org/catalog",
      sourceRepository: "org/catalog",
      prAction: "closed",
    };
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.equal(result.removed, true, "B closed: should remove");
    const deletions = mock.commits[0].fileChanges.deletions.map((d) => d.path);
    assert.ok(
      deletions.some((p) => p.startsWith("pr-preview/pr-42/")),
      "B closed: deletion under pr-preview/pr-42/, got: " + JSON.stringify(deletions),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Scenario C: explicit umbrella-dir=docs/nested
// setup computes preview_target_folder=docs/nested/pr-42
// pathPrefix must be "docs/nested"
// Expected index.html path: docs/nested/pr-42/index.html
test("path-prefix C synchronize: explicit umbrella-dir docs/nested → docs/nested/pr-42/index.html", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await writeFile(join(dir, "index.html"), "<html></html>");
    const mock = makeApiMockForPrefix({ prNumber: "42" });
    const config = { ...makeConfigForPR42("docs/nested", "https://org.github.io/pages"), buildDir: dir };
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.equal(result.changed, true, "C sync: should publish");
    const additions = mock.commits[0].fileChanges.additions.map((a) => a.path);
    assert.ok(
      additions.some((p) => p === "docs/nested/pr-42/index.html"),
      "C sync: index.html at docs/nested/pr-42/index.html, got: " + JSON.stringify(additions),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("path-prefix C closed: explicit umbrella-dir docs/nested removes docs/nested/pr-42/", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    const mock = makeApiMockForPrefix({ prNumber: "42", prState: "closed", exists: true, pathPrefix: "docs/nested" });
    mock.comments.push({
      id: 1,
      body: "<!-- pr-preview -->\nPR Preview: https://org.github.io/pages/docs/nested/pr-42/",
      user: { id: 41898282, type: "Bot", login: "github-actions[bot]" },
    });
    const config = { ...makeConfigForPR42("docs/nested", "https://org.github.io/pages"), prAction: "closed" };
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.equal(result.removed, true, "C closed: should remove");
    const deletions = mock.commits[0].fileChanges.deletions.map((d) => d.path);
    assert.ok(
      deletions.some((p) => p.startsWith("docs/nested/pr-42/")),
      "C closed: deletion under docs/nested/pr-42/, got: " + JSON.stringify(deletions),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Cross-contamination guard: a preview from org/other-repo (pathPrefix=other-repo)
// must not be touched when deploying org/catalog (pathPrefix=catalog), same PR number.
test("path-prefix isolation: unrelated prefix untouched on deploy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await writeFile(join(dir, "index.html"), "<html></html>");
    // Mock has a root pr-42/ entry (simulates stray root-level directory) — must not be deleted.
    const unrelatedMock = {
      commits: [],
      comments: [],
      commentIdSeq: 1,
    };
    async function fetchImpl(url, options) {
      const method = options?.method ?? "GET";
      const urlStr = url.toString();
      if (method === "POST" && urlStr.includes("/graphql")) {
        const input = JSON.parse(options.body).variables.input;
        unrelatedMock.commits.push(input);
        return new Response(
          JSON.stringify({
            data: {
              createCommitOnBranch: {
                commit: { oid: COMMIT_OID, signature: { isValid: true, wasSignedByGitHub: true, state: "VALID" } },
              },
            },
          }),
        );
      }
      if (method === "GET" && urlStr.includes("/git/ref/")) {
        return new Response(JSON.stringify({ object: { sha: SHA } }));
      }
      if (method === "GET" && urlStr.includes("/git/commits/")) {
        return new Response(JSON.stringify({ tree: { sha: "c".repeat(40) } }));
      }
      if (method === "GET" && urlStr.includes("recursive=1")) {
        return new Response(JSON.stringify({ tree: [] }));
      }
      if (method === "GET" && urlStr.includes("/git/trees/")) {
        // Root tree contains .nojekyll, a stray pr-42/, and other-repo/ namespace.
        return new Response(
          JSON.stringify({
            tree: [
              { path: ".nojekyll", type: "blob", mode: "100644", sha: SHA },
              { path: "pr-42", type: "tree", sha: "e".repeat(40) },
              { path: "catalog", type: "tree", sha: "f".repeat(40) },
            ],
          }),
        );
      }
      if (method === "GET" && urlStr.includes("/pulls/42")) {
        return new Response(
          JSON.stringify({
            number: 42,
            state: "open",
            draft: false,
            head: { sha: SHA, repo: { id: 123 } },
            base: { repo: { id: 123 } },
          }),
        );
      }
      if (method === "GET" && urlStr.includes("/issues/42/comments")) {
        return new Response(JSON.stringify(unrelatedMock.comments));
      }
      if (method === "GET" && urlStr.endsWith("/user")) {
        return new Response(JSON.stringify({ id: 41898282, login: "github-actions[bot]", type: "Bot" }));
      }
      if (method === "POST" && urlStr.includes("/issues/42/comments")) {
        const body = JSON.parse(options.body);
        const id = unrelatedMock.commentIdSeq++;
        unrelatedMock.comments.push({ id, body: body.body, user: { type: "Bot", login: "github-actions[bot]" } });
        return new Response(JSON.stringify({ id }));
      }
      return new Response(JSON.stringify({}), { status: 404 });
    }

    const config = { ...makeConfigForPR42("catalog", "https://org.github.io/pages"), buildDir: dir };
    await runDirectPreview(config, { fetchImpl, log: () => {} });

    // The commit must only add under catalog/pr-42/, not touch pr-42/ at root.
    assert.equal(unrelatedMock.commits.length, 1, "isolation: exactly one commit");
    const allPaths = [
      ...unrelatedMock.commits[0].fileChanges.additions.map((a) => a.path),
      ...unrelatedMock.commits[0].fileChanges.deletions.map((d) => d.path),
    ];
    assert.ok(
      allPaths.every((p) => p.startsWith("catalog/pr-42/") || p === ".nojekyll"),
      "isolation: all changed paths are within catalog/pr-42/ or .nojekyll, got: " + JSON.stringify(allPaths),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Bug #2: PAT-token identity produces a duplicate comment on re-run
// A PAT authenticates as user type "User", not "Bot". The existing filter
// (comment.user?.type === "Bot") misses PAT comments → second run creates POST
// instead of PATCH.
// ---------------------------------------------------------------------------

test("upsertDirectComment: PAT (User type) comment is reused on re-run, not duplicated", async () => {
  const config = makeConfig({ prNumber: "5", commentHeader: "pr-preview" });
  // Existing comment posted by a PAT-based identity (type "User", id 7777).
  // On re-run, GET /user returns the same identity → matched by numeric ID.
  const patUserId = 7777;
  const comments = [
    {
      id: 50,
      body: "<!-- pr-preview -->\nPR Preview: https://org.github.io/pages/pr-5/",
      user: { id: patUserId, type: "User", login: "mybot" },
    },
  ];
  const patchedIds = [];
  let postCalled = false;
  const fetchImpl = async (url, options) => {
    const method = options?.method ?? "GET";
    const urlStr = url.toString();
    if (method === "GET" && urlStr.endsWith("/user")) {
      return new Response(JSON.stringify({ id: patUserId, login: "mybot", type: "User" }));
    }
    if (method === "GET") return new Response(JSON.stringify(comments));
    if (method === "PATCH") {
      patchedIds.push(Number(urlStr.split("/comments/")[1]));
      return new Response(JSON.stringify({}));
    }
    if (method === "POST") {
      postCalled = true;
      return new Response(JSON.stringify({ id: 51 }));
    }
    return new Response(JSON.stringify({}), { status: 404 });
  };
  await upsertDirectComment(config, "synchronize", false, new Map(), fetchImpl);
  assert.ok(!postCalled, "PAT re-run: must not create a second comment");
  assert.equal(patchedIds.length, 1, "PAT re-run: must patch the existing comment");
  assert.equal(patchedIds[0], 50, "PAT re-run: patched the correct comment ID");
});

test("upsertDirectComment: human comment with marker is not reused (fork safety)", async () => {
  // A human comment that happens to contain the marker must not be patched —
  // only the bot or the action's own comment should be reused.
  // After the fix, the selector must be tighter than just "marker present":
  // it must require that the comment was originally posted by the same actor
  // (github-actions[bot] or any [bot] login) OR by a PAT with the marker.
  // The simplest safe rule: match any comment containing the marker —
  // but NOT a human comment that was manually added with the marker text.
  // We distinguish by checking user.type !== "User" with a known human login,
  // OR we keep the existing "Bot" check and separately handle PAT logins.
  // The expected behaviour: a plain human comment is NOT taken over.
  const config = makeConfig({ prNumber: "5", commentHeader: "pr-preview" });
  const comments = [
    {
      id: 60,
      body: "<!-- pr-preview -->\nI manually wrote this comment",
      user: { id: 9999, type: "User", login: "human-dev" },
    },
  ];
  let postCalled = false;
  const fetchImpl = async (url, options) => {
    const method = options?.method ?? "GET";
    const urlStr = url.toString();
    if (method === "GET" && urlStr.endsWith("/user")) {
      // Token identity is "pr-preview-bot" (id 8888), NOT "human-dev" (id 9999)
      return new Response(JSON.stringify({ id: 8888, login: "pr-preview-bot", type: "User" }));
    }
    if (method === "GET") return new Response(JSON.stringify(comments));
    if (method === "POST") {
      postCalled = true;
      return new Response(JSON.stringify({ id: 61 }));
    }
    if (method === "PATCH") throw new Error("Should not patch a human comment");
    return new Response(JSON.stringify({}), { status: 404 });
  };
  await upsertDirectComment(config, "synchronize", false, new Map(), fetchImpl);
  assert.ok(postCalled, "human comment with marker: must create new comment, not reuse");
});

// ---------------------------------------------------------------------------
// Korrektur 2: QR suffix from resolve_qr_comment.py via qrCommentSuffix
// ---------------------------------------------------------------------------

test("upsertDirectComment: qrCommentSuffix is included in comment body", async () => {
  // The comment step receives QR_COMMENT_SUFFIX from resolve_qr_comment.py
  // and passes it through config.qrCommentSuffix into the comment body.
  const qrSuffix = '<img src="https://org.github.io/pages/catalog/pr-42/pr-preview-qr.png" alt="QR Code" width="100">';
  const config = makeConfig({ prNumber: "5", commentHeader: "pr-preview", qrCommentSuffix: qrSuffix });
  let postedBody = "";
  const fetchImpl = async (url, options) => {
    const method = options?.method ?? "GET";
    const urlStr = url.toString();
    if (method === "GET" && urlStr.endsWith("/user")) {
      return new Response(JSON.stringify({ id: 41898282, login: "github-actions[bot]", type: "Bot" }));
    }
    if (method === "GET") return new Response(JSON.stringify([]));
    if (method === "POST") {
      postedBody = JSON.parse(options.body).body;
      return new Response(JSON.stringify({ id: 1 }));
    }
    return new Response(JSON.stringify({}), { status: 404 });
  };
  await upsertDirectComment(config, "synchronize", false, new Map(), fetchImpl);
  assert.ok(postedBody.includes(qrSuffix), "QR suffix included in comment body");
});

test("upsertDirectComment: no qrCommentSuffix → no QR in comment body", async () => {
  // When qrCommentSuffix is empty (QR disabled or public check failed),
  // the comment must not contain any QR-related img tags.
  const config = makeConfig({ prNumber: "5", commentHeader: "pr-preview", qrCommentSuffix: "" });
  let postedBody = "";
  const fetchImpl = async (url, options) => {
    const method = options?.method ?? "GET";
    const urlStr = url.toString();
    if (method === "GET" && urlStr.endsWith("/user")) {
      return new Response(JSON.stringify({ id: 41898282, login: "github-actions[bot]", type: "Bot" }));
    }
    if (method === "GET") return new Response(JSON.stringify([]));
    if (method === "POST") {
      postedBody = JSON.parse(options.body).body;
      return new Response(JSON.stringify({ id: 1 }));
    }
    return new Response(JSON.stringify({}), { status: 404 });
  };
  await upsertDirectComment(config, "synchronize", false, new Map(), fetchImpl);
  assert.ok(!postedBody.includes("<img"), "no img tag when qrCommentSuffix is empty");
  assert.ok(!postedBody.includes("pr-preview-qr.png"), "no QR filename when qrCommentSuffix is empty");
});

test("upsertDirectComment: GHES cross-repo QR suffix contains blob-raw URL", async () => {
  // For GHES cross-repo (sourceRepo=org/catalog, targetRepo=org/pages, branch=main, PR=42),
  // resolve_qr_comment.py produces a relative blob-raw URL:
  // ../../../org/pages/blob/main/catalog/pr-42/pr-preview-qr.png?raw=true
  // This is passed as qrCommentSuffix to the comment step.
  const ghesQrUrl = "../../../org/pages/blob/main/catalog/pr-42/pr-preview-qr.png?raw=true";
  const qrSuffix = `<img src="${ghesQrUrl}" alt="QR Code" width="100">`;
  const config = makeConfig({
    prNumber: "42",
    commentHeader: "pr-preview",
    qrCommentSuffix: qrSuffix,
    sourceRepository: "org/catalog",
    targetRepository: "org/pages",
  });
  let postedBody = "";
  const fetchImpl = async (url, options) => {
    const method = options?.method ?? "GET";
    const urlStr = url.toString();
    if (method === "GET" && urlStr.endsWith("/user")) {
      return new Response(JSON.stringify({ id: 41898282, login: "github-actions[bot]", type: "Bot" }));
    }
    if (method === "GET") return new Response(JSON.stringify([]));
    if (method === "POST") {
      postedBody = JSON.parse(options.body).body;
      return new Response(JSON.stringify({ id: 1 }));
    }
    return new Response(JSON.stringify({}), { status: 404 });
  };
  await upsertDirectComment(config, "synchronize", false, new Map(), fetchImpl);
  assert.ok(postedBody.includes(ghesQrUrl), "GHES cross-repo: comment contains blob-raw QR URL, got: " + postedBody);
});

test("runDirectPreview: phase=comment checks PR state before posting", async () => {
  // phase=comment is used for the deferred comment step (after wait-for-url/qr).
  // If the PR has changed between publish and comment steps, it must skip.
  const config = makeConfig({ prNumber: "5", commentHeader: "pr-preview", phase: "comment", headSha: SHA });
  let postCalled = false;
  const fetchImpl = async (url, options) => {
    const method = options?.method ?? "GET";
    const urlStr = url.toString();
    if (method === "GET" && urlStr.endsWith("/user")) {
      return new Response(JSON.stringify({ id: 41898282, login: "github-actions[bot]", type: "Bot" }));
    }
    if (method === "GET" && urlStr.includes("/pulls/5")) {
      // Simulate PR head changed: returns different SHA
      return new Response(
        JSON.stringify({
          number: 5,
          state: "open",
          draft: false,
          head: { sha: "d".repeat(40), repo: { id: 123 } },
          base: { repo: { id: 123 } },
        }),
      );
    }
    if (method === "POST") {
      postCalled = true;
      return new Response(JSON.stringify({ id: 1 }));
    }
    return new Response(JSON.stringify([]));
  };
  const result = await runDirectPreview(config, { fetchImpl, log: () => {} });
  assert.ok(result.skipped, "phase=comment: must skip when PR head changed");
  assert.ok(!postCalled, "phase=comment: must not post comment when skipping");
});
