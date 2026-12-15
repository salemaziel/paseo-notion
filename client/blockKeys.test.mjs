import assert from "node:assert/strict";
import { registerHooks } from "node:module";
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

const { resolveKey } = await import("./blockKeys.ts");

function state(overrides = {}) {
  const text = overrides.text ?? "hello";
  return {
    text,
    start: text.length,
    end: text.length,
    hasKeys: true,
    hasEmptyBackspace: true,
    literal: false,
    breakOnEnter: false,
    slashCount: 0,
    slashPick: 0,
    ...overrides,
  };
}

test("slash menu takes priority for ArrowDown, ArrowUp, Enter, and Escape", () => {
  const s = state({ text: "/h", slashCount: 3, slashPick: 2 });
  assert.deepEqual(resolveKey({ key: "ArrowDown" }, s), { kind: "slashMove", index: 0, stop: true });
  assert.deepEqual(resolveKey({ key: "ArrowUp" }, s), { kind: "slashMove", index: 1, stop: true });
  assert.deepEqual(resolveKey({ key: "Enter" }, s), { kind: "slashChoose", index: 2, stop: true });
  assert.deepEqual(resolveKey({ key: "Escape" }, s), { kind: "slashClose", stop: true });
  // Clamps out-of-range slashPick before choosing.
  assert.deepEqual(resolveKey({ key: "Enter" }, state({ slashCount: 2, slashPick: 5 })), {
    kind: "slashChoose",
    index: 1,
    stop: true,
  });
});

test("Escape blurs when slash menu is closed; Backspace removes empty childless block", () => {
  assert.deepEqual(resolveKey({ key: "Escape" }, state()), { kind: "blur", stop: false });
  assert.deepEqual(resolveKey({ key: "Backspace" }, state({ text: "" })), {
    kind: "emptyBackspace",
    stop: false,
    preventDefault: true,
  });
  assert.equal(resolveKey({ key: "Backspace" }, state({ text: "", hasEmptyBackspace: false })), null);
  assert.equal(resolveKey({ key: "Backspace" }, state({ text: "x" })), null);
});

test("Tab inserts a literal tab in code blocks and indents/outdents in normal blocks", () => {
  assert.deepEqual(resolveKey({ key: "Tab" }, state({ text: "ab", start: 1, end: 1, breakOnEnter: true })), {
    kind: "edit",
    text: "a\tb",
    start: 2,
    end: 2,
    stop: true,
  });
  assert.deepEqual(resolveKey({ key: "Tab" }, state()), { kind: "act", action: "indent", stop: true });
  assert.deepEqual(resolveKey({ key: "Tab", shiftKey: true }, state()), { kind: "act", action: "outdent", stop: true });
});

test("block movement, focus navigation at edges, turnInto, check, and duplicate", () => {
  assert.deepEqual(resolveKey({ key: "ArrowUp", metaKey: true, shiftKey: true }, state()), {
    kind: "act",
    action: "up",
    stop: true,
  });
  assert.deepEqual(resolveKey({ key: "ArrowDown", altKey: true, shiftKey: true }, state()), {
    kind: "act",
    action: "down",
    stop: true,
  });
  assert.deepEqual(resolveKey({ key: "ArrowUp" }, state({ text: "abc", start: 0, end: 0 })), {
    kind: "act",
    action: "previous",
    stop: true,
  });
  assert.equal(resolveKey({ key: "ArrowUp" }, state({ text: "abc", start: 1, end: 1 })), null);
  assert.deepEqual(resolveKey({ key: "ArrowDown" }, state({ text: "abc", start: 3, end: 3 })), {
    kind: "act",
    action: "next",
    stop: true,
  });
  assert.deepEqual(resolveKey({ key: "1", code: "Digit1", metaKey: true, altKey: true }, state()), {
    kind: "turnInto",
    type: "heading_1",
    stop: true,
  });
  assert.deepEqual(resolveKey({ key: "Enter", ctrlKey: true }, state()), { kind: "act", action: "check", stop: true });
  assert.deepEqual(resolveKey({ key: "d", code: "KeyD", metaKey: true }, state()), {
    kind: "act",
    action: "duplicate",
    stop: true,
  });
});

test("markdown mark shortcuts toggle wrapping and respect italic vs bold stars and literal mode", () => {
  // Wrap bold
  assert.deepEqual(resolveKey({ key: "b", code: "KeyB", metaKey: true }, state({ text: "hello", start: 0, end: 5 })), {
    kind: "edit",
    text: "**hello**",
    start: 2,
    end: 7,
    stop: true,
  });
  // Unwrap bold
  assert.deepEqual(resolveKey({ key: "b", code: "KeyB", metaKey: true }, state({ text: "**hello**", start: 2, end: 7 })), {
    kind: "edit",
    text: "hello",
    start: 0,
    end: 5,
    stop: true,
  });
  // Italic inside bold (**hello** has even star count -> adds *, does not strip bold)
  assert.deepEqual(resolveKey({ key: "i", code: "KeyI", ctrlKey: true }, state({ text: "**hello**", start: 2, end: 7 })), {
    kind: "edit",
    text: "***hello***",
    start: 3,
    end: 8,
    stop: true,
  });
  // Unwrap italic from ***hello*** (odd star count -> removes one *)
  assert.deepEqual(resolveKey({ key: "i", code: "KeyI", ctrlKey: true }, state({ text: "***hello***", start: 3, end: 8 })), {
    kind: "edit",
    text: "**hello**",
    start: 2,
    end: 7,
    stop: true,
  });
  // Strikethrough & inline code
  assert.deepEqual(
    resolveKey({ key: "S", code: "KeyS", metaKey: true, shiftKey: true }, state({ text: "hi", start: 0, end: 2 })),
    { kind: "edit", text: "~~hi~~", start: 2, end: 4, stop: true },
  );
  assert.deepEqual(resolveKey({ key: "e", code: "KeyE", ctrlKey: true }, state({ text: "hi", start: 0, end: 2 })), {
    kind: "edit",
    text: "`hi`",
    start: 1,
    end: 3,
    stop: true,
  });
  // Link shortcut places caret inside ()
  assert.deepEqual(resolveKey({ key: "k", code: "KeyK", ctrlKey: true }, state({ text: "docs", start: 0, end: 4 })), {
    kind: "edit",
    text: "[docs]()",
    start: 7,
    end: 7,
    stop: true,
  });
  // Disabled in literal mode
  assert.equal(resolveKey({ key: "b", code: "KeyB", metaKey: true }, state({ literal: true, start: 0, end: 5 })), null);
  assert.equal(resolveKey({ key: "k", code: "KeyK", metaKey: true }, state({ literal: true, start: 0, end: 5 })), null);
});
