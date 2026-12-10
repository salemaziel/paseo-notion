import assert from "node:assert/strict";
import { test } from "node:test";
import { safeExternalUrl } from "./link.ts";

test("safeExternalUrl allows web and mail links", () => {
  assert.equal(safeExternalUrl("https://example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(safeExternalUrl("HTTP://example.com"), "HTTP://example.com");
  assert.equal(safeExternalUrl("mailto:someone@example.com"), "mailto:someone@example.com");
  assert.equal(safeExternalUrl("  https://example.com  "), "https://example.com");
});

test("safeExternalUrl drops other schemes, including hidden ones", () => {
  for (const url of [
    "javascript:alert(1)",
    " JaVaScRiPt:alert(1)",
    "java\tscript:alert(1)",
    "\u0001javascript:alert(1)",
    "file:///etc/passwd",
    "vscode://file/x",
    "data:text/html,hi",
    "/relative/path",
    "",
  ]) {
    assert.equal(safeExternalUrl(url), null, url);
  }
});
