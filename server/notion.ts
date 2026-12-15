import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BlockChange, DatabaseCell, NotionDatabase, NotionNode, NotionPage, PropertyValue } from "../shared/notion";
import { plainText } from "../shared/edit";
import { linkParents } from "../shared/tree";
import { forgetBuckets, pause, take } from "./limit";

// Notion API objects are large and loosely typed; this module reads only the fields it names.
type Json = any;

const API = "https://api.notion.com/v1";
const VERSION = "2026-03-11";
const cacheDir = () => join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "paseo-notion");
const cacheFile = (tokenHash: string) => join(cacheDir(), `index-${tokenHash}.json`);
const INDEX_STALE_MS = 10 * 60_000;
const NAME_CACHE_MS = 30 * 60_000;
/** After a failed name refresh, how long to wait before trying again. */
const NAME_RETRY_MS = 60_000;
// File and image URLs in block payloads are signed for one hour.
const PAGE_CACHE_MS = 45 * 60_000;
const PAGE_CACHE_LIMIT = 50;
const TIMEOUT_MS = 30_000;
const RATE_LIMIT_RETRIES = 5;
const ERROR_RETRIES = 3;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface RequestOptions {
  /** Index builds; page loads and edits go before them. */
  background?: boolean;
  /** Requests that add content are not repeated after a timeout or a server error, which may have saved them. */
  once?: boolean;
}

async function notion(
  token: string,
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
  { background = false, once = false }: RequestOptions = {},
): Promise<Json> {
  const key = hashToken(token);
  for (let attempt = 0, failures = 0; ; attempt++) {
    await take(key, background);
    // The timeout covers the whole exchange, body included.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let response: Response;
    let text: string;
    try {
      response = await fetch(API + path, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Notion-Version": VERSION,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      text = await response.text();
    } catch (error) {
      if (!once && failures++ < ERROR_RETRIES) {
        await sleep(backoff(failures));
        continue;
      }
      throw new Error(
        controller.signal.aborted
          ? `Notion API did not answer within ${TIMEOUT_MS / 1000} seconds`
          : `Notion API unreachable: ${(error as Error).message}`,
      );
    } finally {
      clearTimeout(timer);
    }
    if (response.status === 429 && attempt < RATE_LIMIT_RETRIES) {
      pause(key, Number(response.headers.get("retry-after")) || 1);
      continue;
    }
    if (response.status >= 500 && !once && failures++ < ERROR_RETRIES) {
      await sleep(backoff(failures));
      continue;
    }
    let json: Json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      // A non-JSON error page; the status line below still says what happened.
    }
    if (!response.ok) {
      throw Object.assign(new Error(`Notion API ${response.status}: ${json.message ?? response.statusText}`), {
        status: response.status,
      });
    }
    return json;
  }
}

/** Half a second, then one, then two, each with up to a quarter second of jitter. */
const backoff = (failures: number) => 500 * 2 ** (failures - 1) + Math.random() * 250;

function titleRichOf(item: Json): Json[] {
  if (item.object !== "page") return item.title ?? [];
  const title = Object.values(item.properties ?? {}).find((property: Json) => property.type === "title") as Json;
  return title?.title ?? [];
}

const titleOf = (item: Json) => plainText(titleRichOf(item));

const emojiOf = (item: Json): string | null => (item.icon?.type === "emoji" ? item.icon.emoji : null);

// ---------------------------------------------------------------------------
// Page tree

interface IndexFile {
  tokenHash: string;
  builtAt: string;
  nodes: NotionNode[];
  /** Block ID to the page or database that contains it; blocks rarely move. */
  blockParents: Record<string, string | null>;
}

// Keyed by token hash, one entry per workspace.
const indexes = new Map<string, IndexFile>();
const builds = new Map<string, Promise<IndexFile>>();
/** Builds whose token was removed while they were in flight; they must not write back to memory or disk. */
const cancelledBuilds = new WeakSet<Promise<IndexFile>>();
/** Why the last build failed, for a token with no tree yet; the next request reports it once. */
const buildErrors = new Map<string, Error>();
/** How long a request waits for a build before answering that it is still building. Paseo gives up on a plugin request after 30 seconds. */
const BUILD_WAIT_MS = 20_000;
/** `error` is set once Notion has refused the token, so a revoked token stops looking healthy. */
const names = new Map<string, { name: string | null; at: number; error?: string }>();
/** Name refreshes in flight, one per token. */
const refreshingNames = new Set<string>();

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 16);

/** Validates a token against Notion's `/users/me` and caches its workspace name. */
export async function verifyToken(token: string) {
  const me = await notion(token, "/users/me");
  const id = hashToken(token);
  const name = me.bot?.workspace_name || me.name || null;
  names.set(id, { name, at: Date.now() });
  return { id, name };
}

/** The workspace a token belongs to, named as Notion's workspace switcher names it. */
export async function describeWorkspace(token: string): Promise<{ id: string; name: string | null; error?: string }> {
  const id = hashToken(token);
  const cached = names.get(id);
  if (!cached) {
    // Uncached errors stay uncached, so the next call tries again.
    try {
      return await verifyToken(token);
    } catch (error) {
      return { id, name: null, error: (error as Error).message };
    }
  }
  // A stale name answers at once and refreshes in the background, so a slow or offline network never
  // holds up the settings and workspace lists.
  if (Date.now() - cached.at >= NAME_CACHE_MS && !refreshingNames.has(id)) {
    refreshingNames.add(id);
    notion(token, "/users/me", undefined, "GET", { once: true })
      .then((me) => names.set(id, { name: me.bot?.workspace_name || me.name || null, at: Date.now() }))
      .catch((error: Error & { status?: number }) => {
        if (!names.has(id)) return;
        // Notion refused the token: report it. Anything else keeps the old name and tries again later.
        if (error.status === 401 || error.status === 403) names.set(id, { ...cached, at: Date.now(), error: error.message });
        else names.set(id, { ...cached, at: Date.now() - NAME_CACHE_MS + NAME_RETRY_MS });
      })
      .finally(() => refreshingNames.delete(id));
  }
  return cached.error ? { id, name: cached.name, error: cached.error } : { id, name: cached.name };
}

/**
 * Writes the tree to a temporary file and renames it into place, so two writers never leave a mixed file.
 * `cancelled` is asked again after each wait; a tree whose token was removed meanwhile never stays on disk.
 */
async function writeCache(tokenHash: string, index: IndexFile, cancelled: () => boolean = () => false) {
  const dir = cacheDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  if (cancelled()) return;
  const file = cacheFile(tokenHash);
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(index), { mode: 0o600 });
    if (cancelled()) return;
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
  if (cancelled()) {
    await rm(file, { force: true }).catch(() => {});
    await rmdir(dir).catch(() => {});
  }
}

async function loadCache(tokenHash: string): Promise<IndexFile | null> {
  try {
    const cached = JSON.parse(await readFile(cacheFile(tokenHash), "utf8")) as IndexFile;
    return cached.tokenHash === tokenHash ? cached : null;
  } catch {
    return null;
  }
}

async function buildIndex(
  token: string,
  knownBlockParents: Record<string, string | null>,
  cancelled: () => boolean,
): Promise<IndexFile> {
  // A build whose token was removed stops sending requests at its next step.
  const stopIfCancelled = () => {
    if (cancelled()) throw new Error("Building the Notion tree was cancelled because its token was removed");
  };
  const results: Json[] = [];
  let cursor: string | undefined;
  do {
    const page = await notion(token, "/search", { page_size: 100, start_cursor: cursor }, "POST", { background: true });
    stopIfCancelled();
    results.push(...page.results);
    cursor = page.has_more ? page.next_cursor : undefined;
  } while (cursor);

  const blockParents = { ...knownBlockParents };
  const resolving = new Map<string, Promise<string | null>>();
  const parentOf = (parent: Json): string | null | Promise<string | null> => {
    switch (parent?.type) {
      case "page_id":
        return parent.page_id;
      case "data_source_id":
        return parent.data_source_id;
      case "database_id":
        return parent.database_id;
      case "block_id":
        return blockParent(parent.block_id);
      default:
        return null;
    }
  };
  const blockParent = (id: string): string | null | Promise<string | null> => {
    if (id in blockParents) return blockParents[id];
    let pending = resolving.get(id);
    if (!pending) {
      pending = Promise.resolve()
        .then(() => {
          stopIfCancelled();
          return notion(token, `/blocks/${id}`, undefined, "GET", { background: true });
        })
        .then((block) => parentOf(block.parent))
        .then((parent) => (blockParents[id] = parent))
        // An unreadable block leaves its page at the root for this build only.
        .catch(() => null);
      resolving.set(id, pending);
    }
    return pending;
  };

  const nodes = await Promise.all(
    results
      .filter((item) => !item.in_trash)
      .map(
        async (item): Promise<NotionNode> => ({
          id: item.id,
          kind: item.object === "page" ? "page" : "database",
          title: titleOf(item),
          icon: emojiOf(item),
          parentId: await parentOf(item.object === "page" ? item.parent : item.database_parent),
          databaseId: item.object === "data_source" ? (item.parent?.database_id ?? null) : null,
          lastEdited: item.last_edited_time,
          url: item.url,
        }),
      ),
  );
  return { tokenHash: hashToken(token), builtAt: new Date().toISOString(), nodes: linkParents(nodes), blockParents };
}

function startBuild(token: string, fresh: boolean): Promise<IndexFile> {
  const tokenHash = hashToken(token);
  let build = builds.get(tokenHash);
  if (!build) {
    const cancelled = () => cancelledBuilds.has(current);
    const current: Promise<IndexFile> = buildIndex(token, fresh ? {} : (indexes.get(tokenHash)?.blockParents ?? {}), cancelled)
      .then(async (next) => {
        if (cancelled()) return next;
        indexes.set(tokenHash, next);
        // The disk copy only speeds up the next start; failing to write it must not fail the build.
        await writeCache(tokenHash, next, cancelled).catch((error) => console.error("Saving the Notion tree failed", error));
        return next;
      })
      .finally(() => {
        if (builds.get(tokenHash) === current) builds.delete(tokenHash);
      });
    build = current;
    builds.set(tokenHash, current);
    buildErrors.delete(tokenHash);
    current.catch((error: Error) => {
      if (cancelledBuilds.has(current)) return;
      if (!indexes.has(tokenHash)) buildErrors.set(tokenHash, error);
      console.error("Building the Notion tree failed", error);
    });
  }
  return build;
}

/** Deletes the trees of workspaces whose token was removed, so their page titles leave the disk too. */
export async function forgetOtherWorkspaces(tokens: string[]) {
  const keep = new Set(tokens.map(hashToken));
  for (const tokenHash of indexes.keys()) if (!keep.has(tokenHash)) indexes.delete(tokenHash);
  for (const tokenHash of names.keys()) if (!keep.has(tokenHash)) names.delete(tokenHash);
  for (const key of pageErrors.keys()) if (!keep.has(key.split(":")[0])) pageErrors.delete(key);
  for (const [tokenHash, build] of builds) {
    if (!keep.has(tokenHash)) {
      cancelledBuilds.add(build);
      builds.delete(tokenHash);
      buildErrors.delete(tokenHash);
    }
  }
  forgetBuckets(keep);
  const dir = cacheDir();
  const files = await readdir(dir).catch(() => [] as string[]);
  const stale = files.filter((file) => /^index(-[0-9a-f]{16})?\.json$/.test(file) && !keep.has(file.slice(6, 22)));
  await Promise.all(stale.map((file) => rm(join(dir, file), { force: true })));
  if (keep.size === 0) await rmdir(dir).catch(() => {});
}

/**
 * Answers from the cached tree and rebuilds it in the background once it is stale or `refresh` asks.
 * A large workspace takes minutes to list, so with no tree yet this waits a while and then answers
 * `building`; the build carries on and a later request gets its result.
 */
export async function getIndex(
  token: string,
  refresh: boolean,
): Promise<{ status: "ready"; nodes: NotionNode[]; builtAt: string; refreshing: boolean } | { status: "building" }> {
  const tokenHash = hashToken(token);
  const index = indexes.get(tokenHash) ?? (await loadCache(tokenHash));
  if (index) indexes.set(tokenHash, index);
  if (!index) {
    const failed = buildErrors.get(tokenHash);
    if (failed && !builds.has(tokenHash)) {
      buildErrors.delete(tokenHash);
      throw failed;
    }
    const build = startBuild(token, refresh);
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    const wait = new Promise<null>((resolve) => {
      waitTimer = setTimeout(() => resolve(null), BUILD_WAIT_MS);
    });
    const built = await Promise.race([build, wait])
      .catch((error: Error) => {
        // This request reports the failure, so the next one starts a new build instead of reporting it again.
        buildErrors.delete(tokenHash);
        throw error;
      })
      .finally(() => clearTimeout(waitTimer));
    return built ? { status: "ready", nodes: built.nodes, builtAt: built.builtAt, refreshing: false } : { status: "building" };
  }
  if (refresh || Date.now() - Date.parse(index.builtAt) > INDEX_STALE_MS) startBuild(token, refresh).catch(() => {});
  return { status: "ready", nodes: index.nodes, builtAt: index.builtAt, refreshing: builds.has(tokenHash) };
}

// ---------------------------------------------------------------------------
// Pages

const pages = new Map<string, { lastEdited: string; at: number; value: NotionPage }>();

/** Page loads in flight, by token hash and page ID; a long page keeps loading after its request has answered. */
const pageLoads = new Map<string, Promise<NotionPage>>();
/** Why a page load that outlived its request failed; the next request for that page reports it once. */
const pageErrors = new Map<string, Error>();

/** A page's whole block tree. Notion lists children 100 at a time and has no call that returns a tree. */
async function children(token: string, id: string): Promise<Json[]> {
  const blocks: Json[] = [];
  let cursor: string | undefined;
  do {
    const query = cursor ? `?page_size=100&start_cursor=${cursor}` : "?page_size=100";
    const page = await notion(token, `/blocks/${id}/children${query}`);
    blocks.push(...page.results);
    cursor = page.has_more ? page.next_cursor : undefined;
  } while (cursor);
  await Promise.all(
    blocks
      .filter((block) => block.has_children && block.type !== "child_page" && block.type !== "child_database")
      .map(async (block) => {
        block.children = await children(token, block.id);
      }),
  );
  return blocks;
}

const formatDate = (value: string) => (value.length > 10 ? value.slice(0, 16).replace("T", " ") : value);

function propertyText(property: Json): string {
  const value = property[property.type];
  switch (property.type) {
    case "rich_text":
      return plainText(value);
    case "number":
      return value == null ? "" : String(value);
    case "select":
    case "status":
      return value?.name ?? "";
    case "multi_select":
      return value.map((option: Json) => option.name).join(", ");
    case "date":
      return value ? formatDate(value.start) + (value.end ? ` → ${formatDate(value.end)}` : "") : "";
    case "url":
    case "email":
    case "phone_number":
      return value ?? "";
    case "people":
      return value.map((person: Json) => person.name).filter(Boolean).join(", ");
    case "files":
      return value.map((file: Json) => file.name).join(", ");
    case "created_time":
    case "last_edited_time":
      return formatDate(value);
    case "created_by":
    case "last_edited_by":
      return value?.name ?? "";
    case "formula":
      return value.type === "date" ? (value.date ? formatDate(value.date.start) : "") : String(value[value.type] ?? "");
    case "rollup":
      if (value.type === "date") return value.date ? formatDate(value.date.start) : "";
      return String(value[value.type] ?? "");
    case "unique_id":
      return value.number == null ? "" : `${value.prefix ? `${value.prefix}-` : ""}${value.number}`;
    default:
      return "";
  }
}

/** A property's value; checkboxes and counts stay data so the client words them in the app language. */
function propertyValue(property: Json): PropertyValue {
  const value = property[property.type];
  if (property.type === "checkbox") return { text: "", checked: !!value };
  if (property.type === "relation") return value.length ? { text: "", links: value.length } : { text: "" };
  if (property.type === "rollup" && value.type === "array") return value.array.length ? { text: "", items: value.array.length } : { text: "" };
  return { text: propertyText(property) };
}

/**
 * A page with all its blocks. A long page can take longer to list than Paseo waits for a plugin request,
 * so after a while this answers `loading`; the load carries on and a later request gets the page.
 */
export async function getPage(token: string, id: string): Promise<NotionPage | { status: "loading" }> {
  const key = `${hashToken(token)}:${id}`;
  let load = pageLoads.get(key);
  if (!load) {
    const failed = pageErrors.get(key);
    if (failed) {
      pageErrors.delete(key);
      throw failed;
    }
    const current = loadPage(token, id).finally(() => {
      if (pageLoads.get(key) === current) pageLoads.delete(key);
    });
    current.catch((error: Error) => pageErrors.set(key, error));
    pageLoads.set(key, current);
    load = current;
  }
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  const wait = new Promise<null>((resolve) => {
    waitTimer = setTimeout(() => resolve(null), BUILD_WAIT_MS);
  });
  const loaded = await Promise.race([load, wait])
    .catch((error: Error) => {
      // This request reports the failure, so the next one loads the page again.
      pageErrors.delete(key);
      throw error;
    })
    .finally(() => clearTimeout(waitTimer));
  return loaded ?? { status: "loading" };
}

async function loadPage(token: string, id: string): Promise<NotionPage> {
  const page = await notion(token, `/pages/${id}`);
  const cached = pages.get(page.id);
  if (cached && cached.lastEdited === page.last_edited_time && Date.now() - cached.at < PAGE_CACHE_MS) {
    return cached.value;
  }
  const blocks = await children(token, page.id);
  const value: NotionPage = {
    id: page.id,
    title: titleOf(page),
    titleRich: titleRichOf(page),
    icon: emojiOf(page),
    url: page.url,
    properties: Object.entries(page.properties ?? {})
      .filter(([, property]: [string, Json]) => property.type !== "title")
      .map(([name, property]) => ({ name, ...propertyValue(property) }))
      .filter((property) => property.text !== "" || property.checked !== undefined || property.links || property.items),
    blocks,
  };
  pages.delete(page.id);
  pages.set(page.id, { lastEdited: page.last_edited_time, at: Date.now(), value });
  if (pages.size > PAGE_CACHE_LIMIT) pages.delete(pages.keys().next().value!);
  return value;
}

function cellOf(property: Json): DatabaseCell {
  const value = property?.[property.type];
  switch (property?.type) {
    case undefined:
      return { text: "" };
    case "title":
      return { text: plainText(value) };
    case "select":
    case "status":
      return { text: value?.name ?? "", chips: value ? [{ name: value.name, color: value.color }] : [] };
    case "multi_select":
      return { text: propertyText(property), chips: value.map((option: Json) => ({ name: option.name, color: option.color })) };
    default:
      return propertyValue(property);
  }
}

/** One page of a database's rows as a table. The public API has no views, so columns follow the schema. */
export async function getDatabase(token: string, id: string, cursor: string | null): Promise<NotionDatabase> {
  const [source, result] = await Promise.all([
    notion(token, `/data_sources/${id}`),
    notion(token, `/data_sources/${id}/query`, {
      page_size: 50,
      start_cursor: cursor ?? undefined,
      sorts: [{ timestamp: "last_edited_time", direction: "descending" }],
    }),
  ]);
  const columns = Object.entries(source.properties ?? {})
    .map(([name, property]: [string, Json]) => ({ name, type: property.type as string }))
    .sort((a, b) => Number(b.type === "title") - Number(a.type === "title"));
  return {
    columns,
    rows: result.results.map((page: Json) => ({
      id: page.id,
      icon: emojiOf(page),
      cells: columns.map((column) => cellOf(page.properties?.[column.name])),
    })),
    nextCursor: result.has_more ? result.next_cursor : null,
  };
}

/** Saves one edit; the page's cached copy is dropped because Notion rounds edit times to the minute. */
export async function editPage(
  token: string,
  pageId: string,
  change: BlockChange,
): Promise<{ block: Json | null; removeFailed?: string }> {
  pages.delete(pageId);
  switch (change.op) {
    case "text":
      return { block: await notion(token, `/blocks/${change.blockId}`, { [change.type]: { rich_text: change.richText } }, "PATCH") };
    case "check":
      return { block: await notion(token, `/blocks/${change.blockId}`, { to_do: { checked: change.checked } }, "PATCH") };
    case "insert": {
      const { type, props = {} } = change;
      const value =
        type === "code"
          ? { rich_text: change.richText, language: props.language ?? "plain text", ...(props.caption ? { caption: props.caption } : {}) }
          : {
              rich_text: change.richText,
              color: props.color,
              ...(type === "to_do" ? { checked: !!props.checked } : {}),
              ...(type.startsWith("heading_") && props.toggleable ? { is_toggleable: true } : {}),
              ...(type === "callout" && props.icon ? { icon: props.icon } : {}),
            };
      const position = change.afterId
        ? { type: "after_block", after_block: { id: change.afterId } }
        : change.atStart
          ? { type: "start" }
          : undefined;
      const created = await notion(
        token,
        `/blocks/${change.parentId}/children`,
        { children: [{ object: "block", type, [type]: value }], position },
        "PATCH",
        { once: true },
      );
      // Created first, so a failed delete leaves the old block instead of losing the text. The new block is
      // still reported, so a retry deletes only the old one instead of making the block again.
      if (change.removeId) {
        try {
          await notion(token, `/blocks/${change.removeId}`, undefined, "DELETE");
        } catch (error) {
          return { block: created.results[0], removeFailed: (error as Error).message };
        }
      }
      return { block: created.results[0] };
    }
    case "delete":
      await notion(token, `/blocks/${change.blockId}`, undefined, "DELETE");
      return { block: null };
    case "title": {
      // The title property's ID is always "title", whatever a database names it.
      await notion(token, `/pages/${pageId}`, { properties: { title: { title: change.richText } } }, "PATCH");
      const tokenHash = hashToken(token);
      const index = indexes.get(tokenHash);
      const node = index?.nodes.find((item) => item.id === pageId);
      if (index && node) {
        node.title = change.title;
        await writeCache(tokenHash, index).catch((error) => console.error("Saving renamed title to cache failed", error));
      }
      return { block: null };
    }
  }
}
