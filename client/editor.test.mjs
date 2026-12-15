import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const { createEditor } = await import("./editorCore.ts");
const { getSession } = await import("./session.ts");

const plain = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" };
const rich = (content) => [
  { type: "text", text: { content, link: null }, annotations: plain, plain_text: content, href: null },
];
const paragraph = (id, text, pageId = "page-1") => ({
  id,
  type: "paragraph",
  paragraph: { rich_text: rich(text), color: "default" },
  parent: { type: "page_id", page_id: pageId },
  has_children: false,
});

let spaceSeq = 0;
function makeHarness(blocks, editImpl) {
  const space = `ws-editor-test-${++spaceSeq}`;
  const pageId = "page-1";
  let pageData = {
    id: pageId,
    title: "Test Page",
    titleRich: rich("Test Page"),
    icon: null,
    url: "https://notion.so/page-1",
    lastEdited: "2026-12-15T00:00:00.000Z",
    properties: [],
    blocks,
  };
  let editing = null;
  let epoch = 0;
  let titleInvalidations = 0;
  const errors = [];
  const calls = [];
  const session = getSession(space, pageId);

  const editor = () =>
    createEditor({
      space,
      session,
      editing,
      epoch,
      getPage: () => pageData,
      setPage: (change) => {
        pageData = pageData ? change(pageData) : pageData;
        return pageData;
      },
      edit: async (input) => {
        calls.push(input.change);
        return editImpl(input);
      },
      onError: (msg) => errors.push(msg),
      messages: {
        saveFailed: (message) => `saveFailed:${message}`,
        pageNotLoaded: "pageNotLoaded",
        cannotMove: "cannotMove",
        cannotMoveIcon: "cannotMoveIcon",
      },
      setEditing: (next) => {
        editing = typeof next === "function" ? next(editing) : next;
      },
      bumpEpoch: () => {
        epoch += 1;
      },
      onTitleSaved: () => {
        titleInvalidations += 1;
      },
    });

  return {
    session,
    editor,
    calls,
    errors,
    getPage: () => pageData,
    setPageData: (next) => {
      pageData = next;
    },
    getEditing: () => editing,
    getEpoch: () => epoch,
    getTitleInvalidations: () => titleInvalidations,
  };
}

test("save queue serializes edits in order and maps local block aliases to Notion IDs", async () => {
  const order = [];
  let releaseInsert;
  let markInsertStarted;
  const insertStarted = new Promise((resolve) => {
    markInsertStarted = resolve;
  });
  const h = makeHarness([paragraph("b1", "first")], async ({ change }) => {
    order.push(`start:${change.op}`);
    if (change.op === "insert") {
      markInsertStarted();
      await new Promise((resolve) => {
        releaseInsert = resolve;
      });
      order.push("end:insert");
      return { block: { id: "notion-new-1" } };
    }
    order.push(`end:${change.op}`);
    return { block: null };
  });

  h.editor().insertAfter(h.getPage().blocks[0]);
  const added = h.getPage().blocks[1];
  assert.ok(added.id.startsWith("local-"));
  assert.equal(h.getEditing(), added.id);

  // Queue a text save on the new local block before its insert finishes.
  h.editor().save(added, rich("typed after insert"));
  assert.equal(h.session.saving, 2);

  await insertStarted;
  releaseInsert();
  await h.session.queue;

  assert.deepEqual(order, ["start:insert", "end:insert", "start:text", "end:text"]);
  assert.equal(h.session.alias.get(added.id), "notion-new-1");
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].op, "text");
  assert.equal(h.calls[1].blockId, "notion-new-1");
  assert.equal(h.session.saving, 0);
  assert.equal(h.session.unsaved.length, 0);
});

test("failed insert queues dependent local save and retry sends latest text once in page order", async () => {
  let failNext = true;
  const h = makeHarness([paragraph("b1", "first")], async ({ change }) => {
    if (failNext) {
      failNext = false;
      throw new Error("offline");
    }
    if (change.op === "insert") return { block: { id: "notion-retried-1" } };
    return { block: null };
  });

  h.editor().insertAfter(h.getPage().blocks[0]);
  const added = h.getPage().blocks[1];
  // Follow-up save on the local block should wait rather than sending a local-* ID to Notion.
  h.editor().save(added, rich("updated offline"));
  await h.session.queue;

  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].op, "insert");
  assert.equal(h.errors.length, 1);
  assert.equal(h.session.unsaved.length, 2);

  // Retry sends the insert with the latest text and skips the superseded text edit.
  h.editor().retry();
  await h.session.queue;

  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].op, "insert");
  assert.equal(h.calls[1].richText[0].text.content, "updated offline");
  assert.equal(h.session.alias.get(added.id), "notion-retried-1");
  assert.equal(h.session.unsaved.length, 0);
});

test("discard bumps generation so an in-flight failure is dropped instead of kept", async () => {
  let rejectRpc;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const h = makeHarness([paragraph("b1", "first")], () => {
    markStarted();
    return new Promise((_resolve, reject) => {
      rejectRpc = reject;
    });
  });

  h.editor().save(h.getPage().blocks[0], rich("will discard"));
  assert.equal(h.session.saving, 1);
  await started;

  h.editor().discard();
  assert.equal(h.session.generation, 1);

  rejectRpc(new Error("boom"));
  await h.session.queue;

  assert.equal(h.session.saving, 0);
  assert.equal(h.session.unsaved.length, 0);
});

test("half-finished remake keeps leftover Notion ID and retry deletes it without alias remapping", async () => {
  let step = 0;
  const h = makeHarness([paragraph("b1", "first")], async ({ change }) => {
    step += 1;
    if (step === 1) {
      assert.equal(change.op, "insert");
      assert.equal(change.removeId, "b1");
      return { block: { id: "b1-replacement" }, removeFailed: "delete timed out" };
    }
    return { block: null };
  });

  const turned = h.editor().turnInto(h.getPage().blocks[0], "heading_1", rich("Heading"));
  assert.equal(turned, true);
  assert.equal(h.getEpoch(), 1);
  await h.session.queue;

  assert.equal(h.session.alias.get("b1"), "b1-replacement");
  assert.deepEqual(h.session.unsaved, [{ op: "leftover", notionId: "b1" }]);
  assert.deepEqual(h.errors, ["saveFailed:delete timed out"]);

  // Retry must delete the original leftover "b1", NOT the replacement "b1-replacement".
  h.editor().retry();
  await h.session.queue;

  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.calls[1], { op: "delete", blockId: "b1" });
  assert.equal(h.session.unsaved.length, 0);
});

test("removing a local block whose insert failed drops its unsaved entries without calling delete", async () => {
  const h = makeHarness([paragraph("b1", "first")], async () => {
    throw new Error("network down");
  });

  h.editor().insertAfter(h.getPage().blocks[0]);
  const added = h.getPage().blocks[1];
  h.editor().save(added, rich("never reached notion"));
  await h.session.queue;

  assert.equal(h.calls.length, 1);
  assert.equal(h.session.unsaved.length, 2);

  h.editor().remove(added);
  await h.session.queue;

  // No delete RPC sent; unsaved queue is now clean.
  assert.equal(h.calls.length, 1);
  assert.equal(h.session.unsaved.length, 0);
  assert.equal(h.getPage().blocks.length, 1);
});

test("save reports pageNotLoaded error when page is missing and rename invalidates index on success", async () => {
  const h = makeHarness([paragraph("b1", "first")], async () => ({ block: null }));
  const block = h.getPage().blocks[0];

  h.setPageData(undefined);
  h.editor().save(block, rich("orphan"));
  assert.deepEqual(h.errors, ["saveFailed:pageNotLoaded"]);
  assert.equal(h.calls.length, 0);
  assert.equal(h.session.saving, 0);

  // Restore page and verify rename updates page data and calls onTitleSaved.
  h.setPageData({
    id: "page-1",
    title: "Old",
    titleRich: rich("Old"),
    icon: null,
    url: "https://notion.so/page-1",
    lastEdited: "2026-12-15T00:00:00.000Z",
    properties: [],
    blocks: [block],
  });
  h.editor().rename(rich("New Title"));
  await h.session.queue;

  assert.equal(h.getPage().title, "New Title");
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].op, "title");
  assert.equal(h.getTitleInvalidations(), 1);
});
