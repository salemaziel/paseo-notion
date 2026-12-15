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

const { getSession, pendingSession, sessionKey, sessionsChanged } = await import("./session.ts");

test("sessionKey distinguishes workspaces and null", () => {
  assert.notEqual(sessionKey("ws-a", "p1"), sessionKey("ws-b", "p1"));
  assert.notEqual(sessionKey(null, "p1"), sessionKey("null", "p1"));
  assert.equal(sessionKey("ws-a", "p1"), sessionKey("ws-a", "p1"));
});

test("getSession returns a persistent session per (space, id) and pendingSession tracks saving and unsaved", () => {
  const space = "ws-session-test";
  const id = "page-1";
  assert.equal(pendingSession(space, id), undefined);

  const session = getSession(space, id);
  assert.equal(getSession(space, id), session);
  assert.equal(session.saving, 0);
  assert.equal(session.unsaved.length, 0);
  assert.equal(session.generation, 0);
  assert.equal(pendingSession(space, id), undefined);

  session.saving = 1;
  sessionsChanged();
  assert.equal(pendingSession(space, id), session);

  session.saving = 0;
  session.unsaved.push({ op: "leftover", notionId: "n-1" });
  sessionsChanged();
  assert.equal(pendingSession(space, id), session);

  session.unsaved = [];
  sessionsChanged();
  assert.equal(pendingSession(space, id), undefined);
});
