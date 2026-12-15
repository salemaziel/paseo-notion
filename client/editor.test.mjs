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

test("save reports pageNotLoaded when the page is missing and sends nothing", () => {
  const h = makeHarness([paragraph("b1", "first")], async () => ({ block: null }));
  const block = h.getPage().blocks[0];

  h.setPageData(undefined);
  h.editor().save(block, rich("orphan"));
  assert.deepEqual(h.errors, ["saveFailed:pageNotLoaded"]);
  assert.equal(h.calls.length, 0);
  assert.equal(h.session.saving, 0);
});

test("rename updates the page and calls onTitleSaved once it saves", async () => {
  const h = makeHarness([paragraph("b1", "first")], async () => ({ block: null }));

  h.editor().rename(rich("New Title"));
  await h.session.queue;

  assert.equal(h.getPage().title, "New Title");
  assert.deepEqual(
    h.calls.map((change) => [change.op, change.title]),
    [["title", "New Title"]],
  );
  assert.equal(h.getTitleInvalidations(), 1);
});

test("a failed rename keeps the title unsaved, and retry sends the current title", async () => {
  let fail = true;
  const h = makeHarness([paragraph("b1", "first")], async () => {
    if (fail) throw new Error("offline");
    return { block: null };
  });

  h.editor().rename(rich("First try"));
  await h.session.queue;
  assert.equal(h.getTitleInvalidations(), 0);
  assert.equal(h.session.unsaved.length, 1);

  // A second failed rename leaves two title entries; retry sends the title once.
  h.editor().rename(rich("Second try"));
  await h.session.queue;
  assert.equal(h.session.unsaved.length, 2);

  fail = false;
  h.editor().retry();
  await h.session.queue;

  assert.deepEqual(
    h.calls.slice(2).map((change) => [change.op, change.title]),
    [["title", "Second try"]],
  );
  assert.equal(h.getTitleInvalidations(), 1);
  assert.equal(h.session.unsaved.length, 0);
});

test("discard drops changes already waiting, so retry sends nothing", async () => {
  let fail = true;
  const h = makeHarness([paragraph("b1", "first")], async () => {
    if (fail) throw new Error("offline");
    return { block: null };
  });

  h.editor().save(h.getPage().blocks[0], rich("unsaved"));
  await h.session.queue;
  assert.equal(h.session.unsaved.length, 1);

  h.editor().discard();
  assert.equal(h.session.unsaved.length, 0);
  fail = false;
  h.editor().retry();
  await h.session.queue;
  assert.equal(h.calls.length, 1);
});

const todo = (id, text, checked) => ({
  id,
  type: "to_do",
  to_do: { rich_text: rich(text), checked, color: "default" },
  parent: { type: "page_id", page_id: "page-1" },
  has_children: false,
});

test("retry sends one text and one check per block, from what the page shows now", async () => {
  let fail = true;
  const h = makeHarness([paragraph("b1", "first"), todo("t1", "task", false)], async () => {
    if (fail) throw new Error("offline");
    return { block: null };
  });

  h.editor().save(h.getPage().blocks[0], rich("one"));
  h.editor().save(h.getPage().blocks[0], rich("two"));
  h.editor().check(h.getPage().blocks[1]);
  h.editor().check(h.getPage().blocks[1]);
  h.editor().check(h.getPage().blocks[1]);
  await h.session.queue;
  assert.equal(h.session.unsaved.length, 5);

  fail = false;
  h.editor().retry();
  await h.session.queue;

  const sent = h.calls.slice(5);
  assert.equal(sent.length, 2);
  assert.deepEqual(
    sent.map((change) => [change.op, change.blockId]),
    [
      ["text", "b1"],
      ["check", "t1"],
    ],
  );
  assert.equal(sent[0].richText[0].text.content, "two");
  assert.equal(sent[1].checked, true);
});

test("retry resends a failed delete", async () => {
  let fail = true;
  const h = makeHarness([paragraph("b1", "first"), paragraph("b2", "second")], async () => {
    if (fail) throw new Error("offline");
    return { block: null };
  });

  h.editor().remove(h.getPage().blocks[1]);
  await h.session.queue;
  assert.equal(h.getEditing(), "b1");
  assert.equal(h.session.unsaved.length, 1);

  fail = false;
  h.editor().retry();
  await h.session.queue;
  assert.deepEqual(h.calls.at(-1), { op: "delete", blockId: "b2" });
  assert.equal(h.session.unsaved.length, 0);
});

test("a block removed while its insert was failing is never sent again", async () => {
  let fail = true;
  let release;
  const h = makeHarness([paragraph("b1", "first")], async () => {
    if (fail) {
      await new Promise((resolve) => {
        release = resolve;
      });
      throw new Error("offline");
    }
    return { block: { id: "notion-x" } };
  });

  h.editor().insertAfter(h.getPage().blocks[0]);
  const added = h.getPage().blocks[1];
  // Removed while the insert is still in flight: the delete waits on the local ID.
  h.editor().remove(added);
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await h.session.queue;
  assert.equal(h.calls.length, 1);
  assert.deepEqual(
    h.session.unsaved.map((entry) => entry.op === "create" ? "create" : entry.change.op),
    ["create", "delete"],
  );

  fail = false;
  h.editor().retry();
  await h.session.queue;
  assert.equal(h.calls.length, 1);
  assert.equal(h.session.unsaved.length, 0);
});

test("retry sends several new blocks in page order, each after the one above it", async () => {
  let fail = true;
  let made = 0;
  const h = makeHarness([paragraph("b1", "first")], async ({ change }) => {
    if (fail) throw new Error("offline");
    return { block: change.op === "insert" ? { id: `notion-${++made}` } : null };
  });

  h.editor().insertAfter(h.getPage().blocks[0]);
  h.editor().insertAfter(h.getPage().blocks[0]);
  await h.session.queue;
  const [, upper, lower] = h.getPage().blocks;
  assert.equal(h.session.unsaved.length, 2);

  fail = false;
  h.editor().retry();
  await h.session.queue;

  const sent = h.calls.slice(2);
  assert.deepEqual(
    sent.map((change) => [change.op, change.afterId]),
    [
      ["insert", "b1"],
      ["insert", "notion-1"],
    ],
  );
  assert.equal(h.session.alias.get(upper.id), "notion-1");
  assert.equal(h.session.alias.get(lower.id), "notion-2");
});

test("retrying a remake of a block that never reached Notion sends no removeId", async () => {
  let fail = true;
  const h = makeHarness([paragraph("b1", "first")], async ({ change }) => {
    if (fail) throw new Error("offline");
    return { block: change.op === "insert" ? { id: "notion-new" } : null };
  });

  h.editor().insertAfter(h.getPage().blocks[0]);
  await h.session.queue;
  const added = h.getPage().blocks[1];
  assert.equal(h.editor().turnInto(added, "heading_1", rich("Heading")), true);
  await h.session.queue;

  fail = false;
  h.editor().retry();
  await h.session.queue;

  const sent = h.calls.filter((change, i) => i > 0 && change.op === "insert");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, "heading_1");
  assert.equal(sent[0].removeId, undefined);
  assert.equal(sent[0].afterId, "b1");
});

const pageOrder = (blocks) => blocks.map((block) => [block.id, ...(block.children ?? []).map((child) => `  ${child.id}`)]).flat();

for (const { action, target, order, place } of [
  { action: "up", target: "b2", order: ["b2", "b1", "b3"], place: { parentId: "page-1", atStart: true } },
  { action: "up", target: "b3", order: ["b1", "b3", "b2"], place: { parentId: "page-1", afterId: "b1" } },
  { action: "down", target: "b1", order: ["b2", "b1", "b3"], place: { parentId: "page-1", afterId: "b2" } },
  { action: "indent", target: "b2", order: ["b1", "  b2", "b3"], place: { parentId: "b1" } },
]) {
  test(`act ${action} on ${target} moves it and remakes it in Notion`, async () => {
    const h = makeHarness([paragraph("b1", "one"), paragraph("b2", "two"), paragraph("b3", "three")], async () => ({
      block: { id: `${target}-new` },
    }));
    const block = h.getPage().blocks.find((item) => item.id === target);

    assert.equal(h.editor().act(block, action, rich("edited")), true);
    assert.deepEqual(pageOrder(h.getPage().blocks), order);
    assert.equal(h.getEpoch(), 1);
    await h.session.queue;

    assert.equal(h.calls.length, 1);
    const { op, parentId, afterId, atStart, removeId, richText } = h.calls[0];
    assert.deepEqual({ op, parentId, afterId, atStart, removeId }, { op: "insert", afterId: undefined, atStart: undefined, ...place, removeId: target });
    assert.equal(richText[0].text.content, "edited");
  });
}

test("act outdent moves a nested block after its parent", async () => {
  const child = { ...paragraph("c1", "child"), parent: { type: "block_id", block_id: "b1" } };
  const h = makeHarness([{ ...paragraph("b1", "one"), has_children: true, children: [child] }, paragraph("b2", "two")], async () => ({
    block: { id: "c1-new" },
  }));

  assert.equal(h.editor().act(child, "outdent", rich("child")), true);
  assert.deepEqual(pageOrder(h.getPage().blocks), ["b1", "c1", "b2"]);
  assert.deepEqual(h.getPage().blocks[1].parent, { type: "page_id", page_id: "page-1" });
  await h.session.queue;
  assert.deepEqual(
    [h.calls[0].parentId, h.calls[0].afterId, h.calls[0].removeId],
    ["page-1", "b1", "c1"],
  );
});

test("act refuses moves past the edges and of blocks Notion cannot remake", async () => {
  const hosted = {
    id: "co",
    type: "callout",
    callout: { rich_text: rich("note"), icon: { type: "file", file: { url: "https://signed.example/x.png" } }, color: "default" },
    parent: { type: "page_id", page_id: "page-1" },
    has_children: false,
  };
  const parent = { ...paragraph("p1", "parent"), has_children: true, children: [] };
  const h = makeHarness([paragraph("b1", "one"), hosted, parent, paragraph("b2", "two")], async () => ({ block: null }));
  const [first, callout, withChildren, last] = h.getPage().blocks;

  assert.equal(h.editor().act(first, "up", rich("one")), false);
  assert.equal(h.editor().act(last, "down", rich("two")), false);
  assert.equal(h.editor().act(first, "indent", rich("one")), false);
  assert.equal(h.editor().act(first, "outdent", rich("one")), false);
  assert.deepEqual(h.errors, []);

  assert.equal(h.editor().act(callout, "down", rich("note")), false);
  assert.equal(h.editor().act(withChildren, "up", rich("parent")), false);
  assert.deepEqual(h.errors, ["cannotMoveIcon", "cannotMove"]);
  assert.deepEqual(pageOrder(h.getPage().blocks), ["b1", "co", "p1", "b2"]);
  assert.equal(h.getEpoch(), 0);
  await h.session.queue;
  assert.equal(h.calls.length, 0);
});

test("act duplicate adds a local copy after the block and opens it", async () => {
  const h = makeHarness([paragraph("b1", "one"), paragraph("b2", "two")], async () => ({ block: { id: "copy-new" } }));

  h.editor().act(h.getPage().blocks[0], "duplicate", rich("one edited"));
  const copy = h.getPage().blocks[1];
  assert.ok(copy.id.startsWith("local-"));
  assert.equal(copy.paragraph.rich_text[0].text.content, "one edited");
  assert.equal(h.getEditing(), copy.id);
  await h.session.queue;

  const { op, parentId, afterId, removeId } = h.calls[0];
  assert.deepEqual({ op, parentId, afterId, removeId }, { op: "insert", parentId: "page-1", afterId: "b1", removeId: undefined });
  assert.equal(h.session.alias.get(copy.id), "copy-new");
});

test("act previous and next open the neighbouring editable block, including nested ones", () => {
  const child = { ...paragraph("c1", "child"), parent: { type: "block_id", block_id: "b1" } };
  const h = makeHarness([{ ...paragraph("b1", "one"), has_children: true, children: [child] }, paragraph("b2", "two")], async () => ({
    block: null,
  }));
  const [b1, b2] = h.getPage().blocks;

  h.editor().act(b1, "next", rich("one"));
  assert.equal(h.getEditing(), "c1");
  h.editor().act(b2, "previous", rich("two"));
  assert.equal(h.getEditing(), "c1");
  // Nothing comes before the first block, so editing stays where it was.
  h.editor().start("b2");
  h.editor().act(b1, "previous", rich("one"));
  assert.equal(h.getEditing(), "b2");
  assert.equal(h.calls.length, 0);
});

test("act check toggles a to-do and ignores other blocks", async () => {
  const h = makeHarness([todo("t1", "task", false), paragraph("b1", "one")], async () => ({ block: null }));
  const [task, para] = h.getPage().blocks;

  h.editor().act(task, "check", rich("task"));
  h.editor().act(para, "check", rich("one"));
  await h.session.queue;

  assert.equal(h.getPage().blocks[0].to_do.checked, true);
  assert.deepEqual(h.calls, [{ op: "check", blockId: "t1", checked: true }]);
});

test("act indent refuses when the block above cannot hold children", async () => {
  const heading = { id: "h1", type: "heading_1", heading_1: { rich_text: rich("Title"), color: "default" }, parent: { type: "page_id", page_id: "page-1" }, has_children: false };
  const h = makeHarness([heading, paragraph("b1", "one")], async () => ({ block: null }));

  assert.equal(h.editor().act(h.getPage().blocks[1], "indent", rich("one")), false);
  assert.deepEqual(pageOrder(h.getPage().blocks), ["h1", "b1"]);
  await h.session.queue;
  assert.equal(h.calls.length, 0);
});
