import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * The settings document that held tokens before they moved to the daemon-side token store.
 * Paseo runs `migrate` in this subprocess when it reads a document saved at an older version, then
 * saves what it returns. So reading it once copies any old tokens into the store and leaves the
 * document empty. If the copy fails, `migrate` throws and Paseo keeps the old file unchanged.
 */
export function legacyConnection(importTokens: (tokens: string[]) => Promise<void>) {
  return defineSettings({
    id: "connection",
    scope: "host",
    // Version 1 held `token`, version 2 held `tokens`; version 3 holds nothing.
    version: 3,
    schema: z.object({}),
    migrate: async (values) => {
      const old = (values ?? {}) as { token?: unknown; tokens?: unknown };
      const found = [...(Array.isArray(old.tokens) ? old.tokens : []), old.token].filter(
        (token): token is string => typeof token === "string" && token.trim() !== "",
      );
      await importTokens(found);
      return {};
    },
  });
}
