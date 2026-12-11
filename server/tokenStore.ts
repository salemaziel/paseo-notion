import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const defaultHash = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 16);

interface TokenFile {
  version: 1;
  tokens: string[];
}

export interface TokenStore {
  readonly filePath: string;
  list(): Promise<string[]>;
  add(token: string): Promise<{ added: boolean; tokens: string[] }>;
  remove(id: string): Promise<{ removed: boolean; tokens: string[] }>;
}

export function defaultTokenStorePath() {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "paseo-notion", "tokens.json");
}

function normalize(tokens: unknown): string[] {
  if (!Array.isArray(tokens)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tokens) {
    if (typeof raw !== "string") continue;
    const token = raw.trim();
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

export function createTokenStore(filePath = defaultTokenStorePath(), hash: (token: string) => string = defaultHash): TokenStore {
  let queue: Promise<unknown> = Promise.resolve();

  const read = async (): Promise<string[]> => {
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<TokenFile>;
      return normalize(parsed.tokens);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };

  const write = async (tokens: string[]) => {
    const dir = dirname(filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const payload: TokenFile = { version: 1, tokens };
    try {
      await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, filePath);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  };

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };

  return {
    filePath,
    list: () => queue.then(read, read),
    add: (rawToken) =>
      serialize(async () => {
        const token = rawToken.trim();
        if (!token) throw new Error("Token must not be empty.");
        const tokens = await read();
        const id = hash(token);
        if (tokens.some((existing) => hash(existing) === id)) {
          return { added: false, tokens };
        }
        const next = [...tokens, token];
        await write(next);
        return { added: true, tokens: next };
      }),
    remove: (id) =>
      serialize(async () => {
        const tokens = await read();
        const next = tokens.filter((token) => hash(token) !== id);
        if (next.length === tokens.length) return { removed: false, tokens };
        await write(next);
        return { removed: true, tokens: next };
      }),
  };
}
