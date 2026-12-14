import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  loadDirectConfig,
  readBuildDirectory,
  createCommentClient,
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

test("loadDirectConfig: rejects unsafe target branch", () => {
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, TARGET_BRANCH: "../evil" }), /Invalid target branch/);
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, TARGET_BRANCH: "a..b" }), /Invalid target branch/);
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, TARGET_BRANCH: "ref.lock" }), /Invalid target branch/);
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

function makeApiMock({ exists = false, prState = "open", prHeadSha = SHA, stale = false, prDraft = false } = {}) {
  const comments = [];
  let commentIdSeq = 1;
  const commits = [];

  async function fetchImpl(url, options) {
    const method = options?.method ?? "GET";
    const urlStr = url.toString();

    if (method === "POST" && urlStr.includes("/graphql")) {
      const input = JSON.parse(options.body).variables.input;
      commits.push(input);
      const body =
        stale && commits.length === 1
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
      return new Response(JSON.stringify(body));
    }

    if (method === "GET" && urlStr.includes("/git/ref/")) {
      const sha = commits.length ? "b".repeat(40) : SHA;
      return new Response(JSON.stringify({ object: { sha } }));
    }
    if (method === "GET" && urlStr.includes("/git/commits/")) {
      return new Response(JSON.stringify({ tree: { sha: "c".repeat(40) } }));
    }
    if (method === "GET" && urlStr.includes("recursive=1")) {
      const tree = exists ? [{ path: "index.html", type: "blob", mode: "100644", sha: SHA }] : [];
      return new Response(JSON.stringify({ tree }));
    }
    if (method === "GET" && urlStr.includes("/git/trees/")) {
      const tree = [
        { path: ".nojekyll", type: "blob", mode: "100644", sha: SHA },
        ...(exists ? [{ path: "pr-5", type: "tree", sha: "d".repeat(40) }] : []),
      ];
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

function makeConfig(overrides = {}) {
  return {
    apiUrl: "https://api.github.com",
    graphqlUrl: "https://api.github.com/graphql",
    sourceRepository: "org/repo",
    targetRepository: "org/pages",
    token: "fixture-publication-token",
    sourceToken: "fixture-source-token",
    prNumber: "5",
    prAction: "synchronize",
    headSha: SHA,
    branch: "main",
    pathPrefix: "",
    pagesBaseUrl: "https://org.github.io/pages",
    commentHeader: "pr-preview",
    commentTitle: "PR Preview",
    commentFooter: "",
    qr: true,
    includeSearchIndexes: false,
    ...overrides,
  };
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

test("deploy: updates existing comment instead of creating duplicate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await writeFile(join(dir, "index.html"), "<html></html>");
    const mock = makeApiMock();
    mock.comments.push({
      id: 99,
      body: "<!-- pr-preview -->\nOld preview content",
      user: { type: "Bot", login: "github-actions[bot]" },
    });
    const config = makeConfig({ buildDir: dir });
    await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.equal(mock.comments.length, 1, "no duplicate comment created");
    assert.ok(mock.comments[0].body.includes("https://org.github.io/pages/pr-5/"), "comment updated");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deploy: includes QR code if PNG magic bytes match", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    await writeFile(join(dir, "index.html"), "<html></html>");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    await writeFile(join(dir, "pr-preview-qr.png"), pngBytes);
    const mock = makeApiMock();
    const config = makeConfig({ buildDir: dir, qr: true });
    await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.ok(mock.comments[0].body.includes("pr-preview-qr.png"), "QR code included in comment");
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

test("cleanup: removes preview and updates comment", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    const mock = makeApiMock({ exists: true, prState: "closed" });
    mock.comments.push({
      id: 1,
      body: "<!-- pr-preview -->\nPR Preview: https://org.github.io/pages/pr-5/",
      user: { type: "Bot", login: "github-actions[bot]" },
    });
    const config = makeConfig({ buildDir: dir, prAction: "closed" });
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.equal(result.removed, true);
    assert.equal(mock.commits.length, 1);
    const commitInput = mock.commits[0];
    assert.ok(commitInput.fileChanges.deletions.length > 0, "has deletions");
    assert.ok(mock.comments[0].body.includes("closed"), "comment updated for removal");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cleanup: no-op when preview does not exist", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-preview-test-"));
  try {
    const mock = makeApiMock({ exists: false, prState: "closed" });
    const config = makeConfig({ buildDir: dir, prAction: "closed" });
    const result = await runDirectPreview(config, { fetchImpl: mock.fetchImpl, log: () => {} });
    assert.equal(result.removed, false);
    assert.equal(mock.commits.length, 0, "no commit on no-op cleanup");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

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
    const mock = makeApiMock({ stale: true });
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

test("upsertDirectComment: matches bot comments by marker not by exact login", async () => {
  const config = makeConfig({ prNumber: "5", commentHeader: "my-preview" });
  const comments = [
    { id: 10, body: "<!-- my-preview -->\nOld body", user: { type: "Bot", login: "other-bot[bot]" } },
    { id: 11, body: "some other comment", user: { type: "User", login: "human" } },
  ];
  const patchedIds = [];
  const fetchImpl = async (url, options) => {
    const method = options?.method ?? "GET";
    if (method === "GET") return new Response(JSON.stringify(comments));
    if (method === "PATCH") {
      patchedIds.push(Number(url.toString().split("/comments/")[1]));
      return new Response(JSON.stringify({}));
    }
    return new Response(JSON.stringify({}));
  };
  await upsertDirectComment(config, "synchronize", false, new Map(), fetchImpl);
  assert.equal(patchedIds.length, 1, "patched one comment");
  assert.equal(patchedIds[0], 10, "patched the correct comment by marker");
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
  assert.throws(() => loadDirectConfig({ ...BASE_ENV, COMMENT_HEADER: "has space" }), /Invalid comment marker/);
});

test("loadDirectConfig: accepts custom TARGET_REPOSITORY", () => {
  const config = loadDirectConfig({ ...BASE_ENV, TARGET_REPOSITORY: "other-org/pages" });
  assert.equal(config.targetRepository, "other-org/pages");
  assert.equal(config.sourceRepository, "org/repo");
});
