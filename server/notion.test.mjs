import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Node's strip-types loader expects explicit file extensions; TypeScript bundler-mode source omits them.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const { describeWorkspace, editPage, forgetOtherWorkspaces, getIndex, getPage, hashToken, verifyToken } = await import("./notion.ts");

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function withEnv(fn) {
  const dir = await mkdtemp(join(tmpdir(), "paseo-notion-cache-"));
  const prevCache = process.env.XDG_CACHE_HOME;
  const prevFetch = globalThis.fetch;
  process.env.XDG_CACHE_HOME = dir;
  try {
    await fn(dir);
  } finally {
    globalThis.fetch = prevFetch;
    await forgetOtherWorkspaces([]);
    if (prevCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prevCache;
    await rm(dir, { recursive: true, force: true });
  }
}

test("getIndex builds tree, resolves block parents, skips trashed pages, and writes 0700/0600 cache", async () => {
  await withEnv(async (dir) => {
    const token = "ntn_test_index_1";
    const calls = [];
    globalThis.fetch = async (url, init) => {
      const path = String(url).replace("https://api.notion.com/v1", "");
      calls.push({ method: init?.method, path });
      if (path === "/search") {
        return jsonResponse({
          results: [
            {
              object: "page",
              id: "11111111-1111-1111-1111-111111111111",
              in_trash: false,
              parent: { type: "workspace", workspace: true },
              last_edited_time: "2026-12-10T00:00:00.000Z",
              url: "https://notion.so/root",
              properties: { title: { type: "title", title: [{ plain_text: "Root" }] } },
            },
            {
              object: "page",
              id: "22222222-2222-2222-2222-222222222222",
              in_trash: false,
              parent: { type: "block_id", block_id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" },
              last_edited_time: "2026-12-10T01:00:00.000Z",
              url: "https://notion.so/child",
              properties: { title: { type: "title", title: [{ plain_text: "Child" }] } },
            },
            {
              object: "page",
              id: "33333333-3333-3333-3333-333333333333",
              in_trash: true,
              parent: { type: "workspace", workspace: true },
              last_edited_time: "2026-12-10T02:00:00.000Z",
              url: "https://notion.so/trashed",
              properties: { title: { type: "title", title: [{ plain_text: "Trashed" }] } },
            },
          ],
          has_more: false,
        });
      }
      if (path === "/blocks/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb") {
        return jsonResponse({
          id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
          parent: { type: "page_id", page_id: "11111111-1111-1111-1111-111111111111" },
        });
      }
      throw new Error(`Unexpected fetch: ${path}`);
    };

    const result = await getIndex(token, true);
    assert.equal(result.status, "ready");
    assert.deepEqual(
      result.nodes.map((n) => [n.id, n.title, n.parentId]),
      [
        ["11111111-1111-1111-1111-111111111111", "Root", null],
        ["22222222-2222-2222-2222-222222222222", "Child", "11111111-1111-1111-1111-111111111111"],
      ],
    );

    const cacheDirPath = join(dir, "paseo-notion");
    const filePath = join(cacheDirPath, `index-${hashToken(token)}.json`);
    assert.equal((await stat(cacheDirPath)).mode & 0o777, 0o700);
    assert.equal((await stat(filePath)).mode & 0o777, 0o600);
    assert.ok(calls.some((c) => c.path === "/blocks/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"));
  });
});

test("editPage persists title renames to disk cache and reports half-finished move delete errors", async () => {
  await withEnv(async (dir) => {
    const token = "ntn_test_edit_1";
    const pageId = "11111111-1111-1111-1111-111111111111";
    const oldBlockId = "44444444-4444-4444-4444-444444444444";
    const newBlockId = "55555555-5555-5555-5555-555555555555";

    globalThis.fetch = async (url, init) => {
      const path = String(url).replace("https://api.notion.com/v1", "");
      if (path === "/search") {
        return jsonResponse({
          results: [
            {
              object: "page",
              id: pageId,
              in_trash: false,
              parent: { type: "workspace", workspace: true },
              last_edited_time: "2026-12-10T00:00:00.000Z",
              url: "https://notion.so/root",
              properties: { title: { type: "title", title: [{ plain_text: "Old Title" }] } },
            },
          ],
          has_more: false,
        });
      }
      if (path === `/pages/${pageId}` && init?.method === "PATCH") {
        return jsonResponse({ id: pageId });
      }
      if (path === `/blocks/${pageId}/children` && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        assert.deepEqual(body.position, { type: "start" });
        return jsonResponse({ results: [{ id: newBlockId, type: "paragraph" }] });
      }
      if (path === `/blocks/${oldBlockId}` && init?.method === "DELETE") {
        return jsonResponse({ message: "conflict" }, 409);
      }
      throw new Error(`Unexpected fetch: ${init?.method} ${path}`);
    };

    await getIndex(token, true);
    await editPage(token, pageId, {
      op: "title",
      title: "New Title",
      richText: [{ type: "text", text: { content: "New Title" } }],
    });

    const cached = JSON.parse(await readFile(join(dir, "paseo-notion", `index-${hashToken(token)}.json`), "utf8"));
    assert.equal(cached.nodes[0].title, "New Title");

    const moved = await editPage(token, pageId, {
      op: "insert",
      parentId: pageId,
      atStart: true,
      type: "paragraph",
      richText: [{ type: "text", text: { content: "Moved" } }],
      removeId: oldBlockId,
    });
    assert.equal(moved.block.id, newBlockId);
    assert.match(moved.removeFailed, /409: conflict/);
  });
});

test("forgetOtherWorkspaces cancels an in-flight build and removes the empty cache dir", async () => {
  await withEnv(async (dir) => {
    const token = "ntn_test_cancel_1";
    let releaseSearch;
    const searchStarted = new Promise((resolve) => {
      globalThis.fetch = async (url) => {
        const path = String(url).replace("https://api.notion.com/v1", "");
        if (path === "/search") {
          resolve();
          await new Promise((r) => {
            releaseSearch = r;
          });
          return jsonResponse({ results: [], has_more: false });
        }
        throw new Error(`Unexpected fetch: ${path}`);
      };
    });

    const pending = getIndex(token, true);
    await searchStarted;
    await forgetOtherWorkspaces([]);
    releaseSearch();
    await pending;

    const cacheDirPath = join(dir, "paseo-notion");
    await assert.rejects(() => access(join(cacheDirPath, `index-${hashToken(token)}.json`)));
    await assert.rejects(() => access(cacheDirPath));
  });
});

test("verifyToken and describeWorkspace cache workspace names", async () => {
  await withEnv(async () => {
    const token = "ntn_test_name_1";
    let calls = 0;
    globalThis.fetch = async (url) => {
      const path = String(url).replace("https://api.notion.com/v1", "");
      if (path === "/users/me") {
        calls += 1;
        return jsonResponse({ bot: { workspace_name: "Acme Workspace" } });
      }
      throw new Error(`Unexpected fetch: ${path}`);
    };

    const verified = await verifyToken(token);
    assert.equal(verified.name, "Acme Workspace");
    const described = await describeWorkspace(token);
    assert.equal(described.name, "Acme Workspace");
    assert.equal(calls, 1, "describeWorkspace should reuse the cached name within TTL");
  });
});

test("getPage stops recursing past the block depth cap", async () => {
  await withEnv(async () => {
    const token = "ntn_test_depth_1";
    const pageId = "99999999-9999-9999-9999-999999999999";
    let childCalls = 0;
    globalThis.fetch = async (url) => {
      const path = String(url).replace("https://api.notion.com/v1", "");
      if (path === `/pages/${pageId}`) {
        return jsonResponse({
          id: pageId,
          object: "page",
          last_edited_time: "2026-12-10T00:00:00.000Z",
          url: "https://notion.so/deep",
          properties: { title: { type: "title", title: [{ plain_text: "Deep" }] } },
        });
      }
      if (path.endsWith("/children?page_size=100")) {
        const next = `depth-${++childCalls}`;
        return jsonResponse({
          results: [{ id: next, type: "toggle", has_children: true, toggle: { rich_text: [] } }],
          has_more: false,
        });
      }
      throw new Error(`Unexpected fetch: ${path}`);
    };

    const page = await getPage(token, pageId);
    assert.equal(page.title, "Deep");
    // Depth 0..6 = 7 levels fetched; stops instead of recursing forever.
    assert.equal(childCalls, 7);
  });
});
