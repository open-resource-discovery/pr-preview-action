import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import yazl from "yazl";
const { loadWorkerConfig, runTrustedWorker } = await import(
  process.env.TEST_WORKER_BUNDLE === "1"
    ? "../.internal-tools/trusted-preview.bundle.mjs"
    : "../.internal-tools/trusted-preview.mjs"
);

const SHA = "a".repeat(40);
async function zip(content) {
  const archive = new yazl.ZipFile();
  archive.addBuffer(content, "data.json", { mode: 0o100644 });
  archive.end();
  const chunks = [];
  for await (const chunk of archive.outputStream) chunks.push(chunk);
  return Buffer.concat(chunks);
}
test("stages only verified JSON from current schedule and default-branch push runs", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "worker-test-"));
  try {
    const content = Buffer.from('{"value":"\uFFFD"}\n');
    let archive = await zip(content);
    const repo = { id: 123, full_name: "ORD/repo", default_branch: "main" };
    const records = {
      "": repo,
      "actions/workflows/data.yml": { id: 9, path: ".github/workflows/data.yml" },
      "actions/runs/7": {
        id: 7,
        workflow_id: 9,
        repository: repo,
        head_repository: repo,
        head_branch: "main",
        head_sha: SHA,
        event: "schedule",
      },
      "git/ref/heads/main": { object: { sha: SHA } },
      "actions/runs/7/artifacts": {
        artifacts: [
          {
            id: 4,
            name: "data",
            size_in_bytes: archive.length,
            expired: false,
            workflow_run: { id: 7, head_sha: SHA },
          },
        ],
      },
    };
    let writes = 0;
    const config = loadWorkerConfig({
      GITHUB_API_URL: "https://api.example.test",
      GITHUB_GRAPHQL_URL: "https://api.example.test/graphql",
      WORKER_MODE: "download-verified",
      GITHUB_REPOSITORY: "ORD/repo",
      GITHUB_EVENT_NAME: "schedule",
      GITHUB_EVENT_PATH: "/unused-fixture-event.json",
      GITHUB_RUN_ID: "7",
      SOURCE_TOKEN: "fixture",
      PRODUCER_WORKFLOW: "data.yml",
      PRODUCER_RUN_ID: "7",
      STATIC_ARTIFACT_NAME: "data",
      EXPECTED_BASE_BRANCH: "main",
      EXPECTED_ARTIFACT_FILES: '["data.json"]',
      INCLUDE_SEARCH_INDEXES: "TRUE",
      RUNNER_TEMP: tempRoot,
    });
    assert.equal(config.includeSearchIndexes, true);
    const fetchImpl = async (url, options) => {
      if (options.method && options.method !== "GET") writes++;
      const key = url
        .replace(config.apiUrl + "/repos/ORD/repo", "")
        .replace(/^[/]/, "")
        .split("?")[0];
      if (key === "actions/artifacts/4/zip") return new Response(archive);
      assert.ok(key in records, key);
      return new Response(JSON.stringify(records[key]));
    };
    const result = await runTrustedWorker(config, { fetchImpl, event: {} });
    assert.deepEqual(await readdir(result.directory), ["data.json"]);
    assert.deepEqual(await readFile(path.join(result.directory, "data.json")), content);
    records["git/ref/heads/main"].object.sha = "b".repeat(40);
    await assert.rejects(runTrustedWorker(config, { fetchImpl, event: {} }), /current protected/);

    records["git/ref/heads/main"].object.sha = SHA;
    records["actions/runs/7"].event = "push";
    const pushConfig = { ...config, eventName: "push" };
    const pushed = await runTrustedWorker(pushConfig, { fetchImpl, event: { ref: "refs/heads/main" } });
    assert.deepEqual(await readdir(pushed.directory), ["data.json"]);
    assert.deepEqual(await readFile(path.join(pushed.directory, "data.json")), content);
    const staged = await readdir(tempRoot);
    await assert.rejects(
      runTrustedWorker(pushConfig, { fetchImpl, event: { ref: "refs/tags/v1.0.0" } }),
      /own trusted/,
    );
    archive = await zip(Buffer.concat([Buffer.from('{"value":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}')]));
    records["actions/runs/7/artifacts"].artifacts[0].size_in_bytes = archive.length;
    await assert.rejects(
      runTrustedWorker(pushConfig, { fetchImpl, event: { ref: "refs/heads/main" } }),
      /invalid JSON/,
    );
    assert.deepEqual(await readdir(tempRoot), staged);
    assert.equal(writes, 0);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

function closedPreviewFixture(published, { failFirstPatch = false, reopenOnList = false } = {}) {
  const repo = { id: 123, full_name: "ORD/repo", default_branch: "main" };
  const config = loadWorkerConfig({
    GITHUB_API_URL: "https://api.example.test",
    GITHUB_GRAPHQL_URL: "https://api.example.test/graphql",
    WORKER_MODE: "workflow-run",
    GITHUB_REPOSITORY: repo.full_name,
    GITHUB_EVENT_NAME: "workflow_run",
    GITHUB_EVENT_PATH: "/unused-fixture-event.json",
    GITHUB_RUN_ID: "8",
    SOURCE_TOKEN: "fixture",
    PRODUCER_WORKFLOW: "preview.yml",
    PRODUCER_RUN_ID: "7",
    STATIC_ARTIFACT_NAME: "preview",
    TARGET_BRANCH: "gh-pages",
    PAGES_BASE_URL: "https://pages.example.test",
  });
  const comment = {
    id: 17,
    body: "<!-- pr-preview -->\nPR Preview: https://pages.example.test/pr-2/",
    user: { type: "Bot", login: "github-actions[bot]" },
  };
  const comments = published ? [comment] : [];
  const commits = [];
  const patches = [];
  const replacementHead = "b".repeat(40);
  const rootTree = "c".repeat(40);
  const emptyTree = "d".repeat(40);
  const previewTree = "e".repeat(40);
  const marker = { path: ".nojekyll", type: "blob", mode: "100644", sha: SHA };
  const records = {
    "": repo,
    "actions/workflows/preview.yml": { id: 9, path: ".github/workflows/preview.yml" },
    "actions/runs/7": {
      id: 7,
      workflow_id: 9,
      repository: repo,
      head_repository: repo,
      head_sha: SHA,
      event: "pull_request",
      status: "completed",
      conclusion: "success",
      pull_requests: [{ number: 2 }],
    },
    "pulls/2": { number: 2, state: "closed", base: { ref: "main", repo }, head: { sha: SHA, repo } },
    ["git/commits/" + SHA]: { tree: { sha: rootTree } },
    ["git/commits/" + replacementHead]: { tree: { sha: emptyTree } },
    ["git/trees/" + rootTree]: { tree: [marker, { path: "pr-2", type: "tree", sha: previewTree }] },
    ["git/trees/" + emptyTree]: { tree: [marker] },
    ["git/trees/" + previewTree]: { tree: [{ path: "index.html", type: "blob", mode: "100644", sha: SHA }] },
    "issues/2/comments": comments,
  };
  let hasPreview = published;
  const fetchImpl = async (url, options) => {
    const resource = new URL(url).pathname.replace(/^\/repos\/ORD\/repo\/?/, "");
    if (resource === "/graphql" && options.method === "POST") {
      commits.push(JSON.parse(options.body).variables.input);
      hasPreview = false;
      return Response.json({
        data: {
          createCommitOnBranch: {
            commit: { oid: replacementHead, signature: { isValid: true, wasSignedByGitHub: true, state: "VALID" } },
          },
        },
      });
    }
    if (resource === "issues/comments/17" && options.method === "PATCH") {
      patches.push(JSON.parse(options.body).body);
      if (failFirstPatch && patches.length === 1) return Response.json({}, { status: 503 });
      comment.body = patches.at(-1);
      return Response.json(comment);
    }
    assert.equal(options.method, "GET", resource);
    if (resource === "git/ref/heads/gh-pages") {
      return Response.json({ object: { sha: hasPreview ? SHA : replacementHead } });
    }
    if (reopenOnList && resource === "issues/2/comments") records["pulls/2"].state = "open";
    assert.ok(resource in records, resource);
    return Response.json(records[resource]);
  };
  const run = () => runTrustedWorker(config, { fetchImpl, event: { workflow_run: { id: 7 } }, log: () => {} });
  return { run, commits, patches, comments, comment };
}

test("the worker retries an existing removal comment after a successful deletion", async () => {
  const { run, commits, patches, comments } = closedPreviewFixture(true, { failFirstPatch: true });
  await assert.rejects(run, /HTTP 503/);
  assert.equal(commits.length, 1);
  assert.deepEqual(commits[0].fileChanges.deletions, [{ path: "pr-2/index.html" }]);
  assert.match(comments[0].body, /PR Preview: https/);

  const retry = await run();
  assert.equal(retry.changed, false);
  assert.equal(retry.removed, false);
  assert.equal(comments.length, 1);
  assert.equal(comments[0].id, 17);
  assert.match(comments[0].body, /was removed/);
  await run();
  assert.equal(commits.length, 1);
  assert.equal(patches.length, 2);
});

test("the worker preserves the preview comment if the PR reopens during lookup", async () => {
  const { run, commits, patches, comments, comment } = closedPreviewFixture(false, { reopenOnList: true });
  comments.push(comment);
  const original = comment.body;

  const result = await run();
  assert.deepEqual(patches, []);
  assert.deepEqual(commits, []);
  assert.equal(comment.body, original);
  assert.equal(result.skipped, true);
});

test("the worker skips posting a removal comment if the PR reopens after deletion", async () => {
  const { run, commits, patches, comments } = closedPreviewFixture(true, { reopenOnList: true });
  comments.length = 0;

  const result = await run();
  assert.equal(commits.length, 1);
  assert.deepEqual(patches, []);
  assert.equal(result.skipped, true);
});

test("the worker leaves a closed PR with no preview or preview comment alone", async () => {
  const { run, commits, patches, comments } = closedPreviewFixture(false);
  const result = await run();
  assert.equal(result.changed, false);
  assert.equal(result.removed, false);
  assert.equal(result.previewUrl, undefined);
  assert.deepEqual(commits, []);
  assert.deepEqual(patches, []);
  assert.deepEqual(comments, []);
});

for (const hasPreviewComment of [false, true]) {
  test(
    "the worker ignores quoted markers when closing a PR, preview comment present: " + hasPreviewComment,
    async () => {
      const { run, commits, patches, comments, comment } = closedPreviewFixture(false);
      const quoted = "Release notes\n> <!-- pr-preview -->\n> Example";
      comments.push({ id: 22, body: quoted, user: comment.user });
      if (hasPreviewComment) {
        comment.body = comment.body.replace("\n", "\r\n");
        comments.push(comment);
      }

      await run();
      assert.equal(comments[0].body, quoted);
      assert.equal(patches.length, hasPreviewComment ? 1 : 0);
      assert.deepEqual(commits, []);
      if (hasPreviewComment) assert.match(comment.body, /was removed/);
    },
  );
}
