import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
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

const { describeWorkspace, editPage, forgetOtherWorkspaces, getIndex, getPage, hashToken, setRequestWaitForTests, verifyToken, writeCache } =
  await import("./notion.ts");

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

test("forgetOtherWorkspaces stops an in-flight build, which leaves nothing on disk", async () => {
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

const PAGE_ID = "88888888-8888-8888-8888-888888888888";
const pageMeta = () =>
  jsonResponse({
    id: PAGE_ID,
    object: "page",
    last_edited_time: new Date().toISOString(),
    url: "https://notion.so/p",
    properties: { title: { type: "title", title: [{ plain_text: "P" }] } },
  });
const toggleBlock = (id, has_children) => ({ id, type: "toggle", has_children, toggle: { rich_text: [] } });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("getPage answers loading for a slow page, then gives the same load's result", async () => {
  await withEnv(async () => {
    setRequestWaitForTests(30);
    try {
      let pageFetches = 0;
      globalThis.fetch = async (url) => {
        const path = String(url).replace("https://api.notion.com/v1", "");
        if (path === `/pages/${PAGE_ID}`) {
          pageFetches++;
          return pageMeta();
        }
        await sleep(120);
        return jsonResponse({ results: [toggleBlock("a", false)], has_more: false });
      };
      const token = "ntn_test_slow_1";
      assert.deepEqual(await getPage(token, PAGE_ID), { status: "loading" });
      assert.deepEqual(await getPage(token, PAGE_ID), { status: "loading" });
      await sleep(150);
      const page = await getPage(token, PAGE_ID);
      assert.equal(page.blocks.length, 1);
      // The second and third requests joined the first load instead of starting their own.
      assert.equal(pageFetches, 1);
    } finally {
      setRequestWaitForTests(20_000);
    }
  });
});

test("getPage reports a failure that outlived its request once, and forgets an old one", async () => {
  await withEnv(async () => {
    setRequestWaitForTests(30);
    const realNow = Date.now;
    try {
      let fail = true;
      globalThis.fetch = async (url) => {
        const path = String(url).replace("https://api.notion.com/v1", "");
        if (path === `/pages/${PAGE_ID}`) return pageMeta();
        await sleep(80);
        return fail
          ? jsonResponse({ message: "Bad request" }, 400)
          : jsonResponse({ results: [toggleBlock("a", false)], has_more: false });
      };
      const token = "ntn_test_fail_1";
      assert.deepEqual(await getPage(token, PAGE_ID), { status: "loading" });
      await sleep(120);
      await assert.rejects(getPage(token, PAGE_ID), /400/);
      // Reported once: the next request starts a new load.
      assert.deepEqual(await getPage(token, PAGE_ID), { status: "loading" });
      await sleep(120);
      // That one failed too, but the page is opened again much later: the old failure is not shown.
      Date.now = () => realNow() + 5 * 60_000;
      fail = false;
      assert.deepEqual(await getPage(token, PAGE_ID), { status: "loading" });
      await sleep(120);
      assert.equal((await getPage(token, PAGE_ID)).blocks.length, 1);
    } finally {
      Date.now = realNow;
      setRequestWaitForTests(20_000);
    }
  });
});

test("getPage treats a nested block deleted mid-load as empty and keeps at most three requests in flight", async () => {
  await withEnv(async () => {
    let inFlight = 0;
    let most = 0;
    globalThis.fetch = async (url) => {
      const path = String(url).replace("https://api.notion.com/v1", "");
      if (path === `/pages/${PAGE_ID}`) return pageMeta();
      const parent = path.split("/")[2];
      inFlight++;
      most = Math.max(most, inFlight);
      await sleep(5);
      inFlight--;
      if (parent === PAGE_ID) {
        return jsonResponse({ results: Array.from({ length: 12 }, (_, i) => toggleBlock(`t${i}`, true)), has_more: false });
      }
      if (parent === "t3") return jsonResponse({ message: "Could not find block" }, 404);
      return jsonResponse({ results: [toggleBlock(`${parent}-child`, false)], has_more: false });
    };
    const page = await getPage("ntn_test_404_1", PAGE_ID);
    assert.equal(page.blocks.length, 12);
    assert.deepEqual(page.blocks[3].children, []);
    assert.equal(page.blocks[4].children[0].id, "t4-child");
    assert.ok(most <= 3, `at most 3 requests at once, saw ${most}`);
  });
});

test("writeCache leaves nothing behind when its token is removed during the write", async () => {
  await withEnv(async (dir) => {
    const index = { tokenHash: "0123456789abcdef", builtAt: new Date().toISOString(), nodes: [], blockParents: {} };
    // Not cancelled when the write starts, cancelled by the time it is renamed into place.
    let checks = 0;
    await writeCache(index.tokenHash, index, () => ++checks > 1);
    await assert.rejects(() => access(join(dir, "paseo-notion")));
    // Cancelled before anything is written: the directory it made goes too.
    await writeCache(index.tokenHash, index, () => true);
    await assert.rejects(() => access(join(dir, "paseo-notion")));
  });
});

test("a tree whose cache file cannot be written still loads", async () => {
  await withEnv(async (dir) => {
    const token = "ntn_test_unwritable_1";
    // A directory where the file should go makes the rename fail.
    await mkdir(join(dir, "paseo-notion", `index-${hashToken(token)}.json`), { recursive: true });
    globalThis.fetch = async () => jsonResponse({ results: [], has_more: false });
    const result = await getIndex(token, true);
    assert.equal(result.status, "ready");
    // Only the blocking directory is there: the temporary file was removed.
    const left = await readdir(join(dir, "paseo-notion"));
    assert.deepEqual(left, [`index-${hashToken(token)}.json`]);
    await rm(join(dir, "paseo-notion", left[0]), { recursive: true });
  });
});

test("describeWorkspace refreshes a stale name: a revoked token shows its error, other failures keep the name", async () => {
  await withEnv(async () => {
    const token = "ntn_test_name_2";
    let answer = () => jsonResponse({ bot: { workspace_name: "Acme Workspace" } });
    globalThis.fetch = async () => answer();
    await verifyToken(token);
    const realNow = Date.now;
    let offset = 31 * 60_000;
    Date.now = () => realNow() + offset;
    try {
      answer = () => jsonResponse({ message: "Internal error" }, 500);
      assert.deepEqual(await describeWorkspace(token), { id: hashToken(token), name: "Acme Workspace" });
      offset += 2 * 60_000;
      answer = () => jsonResponse({ message: "API token is invalid." }, 401);
      const revoked = await describeWorkspace(token);
      assert.equal(revoked.name, "Acme Workspace");
      assert.match(revoked.error, /401/);
    } finally {
      Date.now = realNow;
    }
  });
});

test("describeWorkspace does not wait long for a slow refresh", async () => {
  await withEnv(async () => {
    const token = "ntn_test_name_3";
    globalThis.fetch = async () => jsonResponse({ bot: { workspace_name: "Acme Workspace" } });
    await verifyToken(token);
    const realNow = Date.now;
    Date.now = () => realNow() + 31 * 60_000;
    let release;
    globalThis.fetch = () => new Promise((resolve) => (release = () => resolve(jsonResponse({ bot: { workspace_name: "Renamed" } }))));
    try {
      const started = realNow();
      assert.deepEqual(await describeWorkspace(token), { id: hashToken(token), name: "Acme Workspace" });
      const waited = realNow() - started;
      assert.ok(waited < 3_000, `waited ${waited} ms`);
      release();
      await sleep(10);
      assert.equal((await describeWorkspace(token)).name, "Renamed");
    } finally {
      Date.now = realNow;
    }
  });
});

const { notionBlockSchema, richItemSchema } = await import("../shared/notion.ts");

const plain = (content) => ({
  type: "text",
  plain_text: content,
  href: null,
  annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" },
  text: { content, link: null },
});

test("the block schema checks the fields the plugin reads and keeps the rest as sent", () => {
  const block = {
    object: "block",
    id: "b1",
    type: "paragraph",
    created_time: "2026-12-10T00:00:00.000Z",
    paragraph: { rich_text: [{ ...plain("Hi"), future_field: 1 }], color: "default", future_field: true },
  };
  assert.deepEqual(notionBlockSchema.parse(block), block);
  assert.deepEqual(notionBlockSchema.parse({ id: "b2", type: "synced_block", synced_block: { synced_from: null } }), {
    id: "b2",
    type: "synced_block",
    synced_block: { synced_from: null },
  });
  const bad = notionBlockSchema.safeParse({ id: "b3", type: "to_do", to_do: { rich_text: [], checked: "yes" } });
  assert.equal(bad.success, false);
  assert.deepEqual(bad.error.issues[0].path, ["to_do", "checked"]);
  assert.equal(richItemSchema.safeParse({ plain_text: "no type" }).success, false);
});

test("getPage shows a block that fails the schema as unsupported and still loads the rest", async () => {
  await withEnv(async () => {
    const token = "ntn_test_malformed_block";
    const pageId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa9";
    const badId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb9";
    const parent = { type: "page_id", page_id: pageId };
    const good = { object: "block", id: "cccccccc-cccc-cccc-cccc-ccccccccccc9", type: "paragraph", parent, has_children: false, paragraph: { rich_text: [plain("Fine")], color: "default" } };
    globalThis.fetch = async (url) => {
      const path = new URL(String(url)).pathname.replace(/^\/v1/, "");
      if (path === `/pages/${pageId}`) {
        return jsonResponse({
          id: pageId,
          object: "page",
          last_edited_time: "2026-12-10T00:00:00.000Z",
          url: "https://notion.so/bad",
          // The second item has no type, so it is kept as plain text.
          properties: { title: { type: "title", title: [plain("Half "), { plain_text: "bad" }] } },
        });
      }
      if (path.startsWith(`/blocks/${pageId}/children`)) {
        return jsonResponse({
          results: [good, { type: "paragraph" }, { object: "block", id: badId, type: "paragraph", parent, has_children: true, paragraph: { rich_text: "oops" } }],
          has_more: false,
        });
      }
      throw new Error(`unexpected ${path}`);
    };
    const page = await getPage(token, pageId);
    assert.equal(page.title, "Half bad");
    assert.deepEqual(page.titleRich[1], { type: "text", plain_text: "bad", text: { content: "bad", link: null }, href: null });
    assert.deepEqual(page.blocks, [good, { id: badId, type: "unsupported", has_children: false, parent }]);
  });
});

test("editPage counts an insert as saved when Notion's reply has an ID, and keeps the old block when it has none", async () => {
  await withEnv(async () => {
    const token = "ntn_test_insert_reply";
    const pageId = "dddddddd-dddd-dddd-dddd-ddddddddddd9";
    const oldBlockId = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee9";
    const newBlockId = "ffffffff-ffff-ffff-ffff-fffffffffff9";
    let reply;
    const deleted = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(String(url)).pathname.replace(/^\/v1/, "");
      if (path === `/blocks/${pageId}/children` && init?.method === "PATCH") return jsonResponse({ results: [reply] });
      if (path === `/blocks/${oldBlockId}` && init?.method === "DELETE") {
        deleted.push(oldBlockId);
        return jsonResponse({});
      }
      throw new Error(`unexpected ${init?.method} ${path}`);
    };
    const insert = { op: "insert", parentId: pageId, atStart: true, type: "paragraph", richText: [], removeId: oldBlockId };

    reply = { id: newBlockId, type: "paragraph", paragraph: { rich_text: 5 } };
    assert.deepEqual(await editPage(token, pageId, insert), { block: { id: newBlockId, type: "paragraph" } });
    assert.deepEqual(deleted, [oldBlockId]);

    reply = { type: "paragraph" };
    await assert.rejects(() => editPage(token, pageId, insert), /did not say its ID/);
    assert.deepEqual(deleted, [oldBlockId]);
  });
});
