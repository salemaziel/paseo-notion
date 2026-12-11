import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTokenStore } from "./tokenStore.ts";

const hash = (token) => `h-${token}`;

test("tokenStore stores tokens with 0600 permissions, deduplicates, and removes by hash", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-notion-tokens-"));
  try {
    const filePath = join(dir, "config", "tokens.json");
    const store = createTokenStore(filePath, hash);

    assert.deepEqual(await store.list(), []);

    const first = await store.add("  ntn_alpha_1234  ");
    assert.equal(first.added, true);
    assert.deepEqual(first.tokens, ["ntn_alpha_1234"]);

    const fileStat = await stat(filePath);
    assert.equal(fileStat.mode & 0o777, 0o600);
    const dirStat = await stat(join(dir, "config"));
    assert.equal(dirStat.mode & 0o777, 0o700);

    const dup = await store.add("ntn_alpha_1234");
    assert.equal(dup.added, false);
    assert.deepEqual(dup.tokens, ["ntn_alpha_1234"]);

    const [b, c] = await Promise.all([store.add("ntn_beta_5678"), store.add("ntn_gamma_9012")]);
    assert.equal(b.added, true);
    assert.equal(c.added, true);
    assert.deepEqual(await store.list(), ["ntn_alpha_1234", "ntn_beta_5678", "ntn_gamma_9012"]);

    const miss = await store.remove("h-missing");
    assert.equal(miss.removed, false);

    const removed = await store.remove("h-ntn_beta_5678");
    assert.equal(removed.removed, true);
    assert.deepEqual(await store.list(), ["ntn_alpha_1234", "ntn_gamma_9012"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
