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
    // The cancelled build stops at its next step instead of finishing for a token that is gone.
    await assert.rejects(pending, /cancelled/);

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

test("getPage loads a long, deeply nested page whole", async () => {
  await withEnv(async () => {
    const token = "ntn_test_long_1";
    const pageId = "99999999-9999-9999-9999-999999999999";
    const TOP = 1_250;
    const DEPTH = 10;
    const toggle = (id, has_children) => ({ id, type: "toggle", has_children, toggle: { rich_text: [] } });
    globalThis.fetch = async (url) => {
      const path = String(url).replace("https://api.notion.com/v1", "");
      if (path === `/pages/${pageId}`) {
        return jsonResponse({
          id: pageId,
          object: "page",
          last_edited_time: "2026-12-10T00:00:00.000Z",
          url: "https://notion.so/long",
          properties: { title: { type: "title", title: [{ plain_text: "Long" }] } },
        });
      }
      const match = path.match(/^\/blocks\/([^/]+)\/children\?page_size=100(?:&start_cursor=(\d+))?$/);
      if (!match) throw new Error(`Unexpected fetch: ${path}`);
      const [, parent, cursor] = match;
      if (parent === pageId) {
        // 1,250 top-level blocks in pages of 100; the first one nests 10 levels deep.
        const start = Number(cursor ?? 0);
        const end = Math.min(start + 100, TOP);
        const results = [];
        for (let i = start; i < end; i++) results.push(toggle(`top-${i}`, i === 0));
        return jsonResponse({ results, has_more: end < TOP, next_cursor: end < TOP ? String(end) : null });
      }
      const level = parent === "top-0" ? 1 : Number(parent.slice(6)) + 1;
      return jsonResponse({ results: [toggle(`level-${level}`, level < DEPTH)], has_more: false });
    };

    const page = await getPage(token, pageId);
    assert.equal(page.blocks.length, TOP);
    assert.equal(page.blocks.at(-1).id, `top-${TOP - 1}`);
    let depth = 0;
    for (let block = page.blocks[0]; block.children?.length; block = block.children[0]) depth++;
    assert.equal(depth, DEPTH);
  });
});

test("describeWorkspace answers a stale name at once and reports a revoked token", async () => {
  await withEnv(async () => {
    const token = "ntn_test_name_2";
    let status = 200;
    let releaseRefresh = () => {};
    globalThis.fetch = async (url) => {
      const path = String(url).replace("https://api.notion.com/v1", "");
      if (path !== "/users/me") throw new Error(`Unexpected fetch: ${path}`);
      if (status === 200) return jsonResponse({ bot: { workspace_name: "Acme Workspace" } });
      await new Promise((resolve) => {
        releaseRefresh = resolve;
      });
      return jsonResponse({ message: "API token is invalid." }, status);
    };
    await verifyToken(token);

    const realNow = Date.now;
    Date.now = () => realNow() + 31 * 60_000;
    try {
      status = 401;
      // The refresh is held open; the stale name still answers without waiting for it.
      const stale = await describeWorkspace(token);
      assert.deepEqual(stale, { id: hashToken(token), name: "Acme Workspace" });
      releaseRefresh();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const revoked = await describeWorkspace(token);
      assert.equal(revoked.name, "Acme Workspace");
      assert.match(revoked.error, /401/);
    } finally {
      Date.now = realNow;
    }
  });
});
