import assert from "node:assert/strict";
import { test } from "node:test";
import { forgetBuckets, pause, take } from "./limit.ts";

test("take allows a burst of 6 and runs interactive requests ahead of queued background ones", async () => {
  const key = `priority-${Date.now()}`;
  // Drain the initial burst of 6 tokens immediately.
  for (let i = 0; i < 6; i++) await take(key, true);

  const order = [];
  const bg1 = take(key, true).then(() => order.push("bg1"));
  const bg2 = take(key, true).then(() => order.push("bg2"));
  const fg = take(key, false).then(() => order.push("fg"));

  await Promise.all([bg1, bg2, fg]);
  assert.deepEqual(order, ["fg", "bg1", "bg2"]);
  forgetBuckets(new Set());
});

test("pause holds only its workspace key and forgetBuckets cleans idle removed keys", async () => {
  const pausedKey = `paused-${Date.now()}`;
  const otherKey = `other-${Date.now()}`;
  pause(pausedKey, 0.25);

  const start = Date.now();
  await take(otherKey, false);
  const otherElapsed = Date.now() - start;
  assert.ok(otherElapsed < 100, `unrelated workspace should not wait (took ${otherElapsed}ms)`);

  await take(pausedKey, false);
  const pausedElapsed = Date.now() - start;
  assert.ok(pausedElapsed >= 150, `paused workspace should wait for retry-after (took ${pausedElapsed}ms)`);

  forgetBuckets(new Set([otherKey]));
  // After forgetting pausedKey, it gets a fresh burst immediately.
  const afterForget = Date.now();
  await take(pausedKey, false);
  assert.ok(Date.now() - afterForget < 100);
  forgetBuckets(new Set());
});
