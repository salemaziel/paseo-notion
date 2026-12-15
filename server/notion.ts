import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type BlockChange,
  type DatabaseCell,
  type NotionBlock,
  notionBlockSchema,
  notionParentSchema,
  type NotionDatabase,
  type NotionIcon,
  type NotionNode,
  type NotionPage,
  type NotionParent,
  type PropertyValue,
  richItemSchema,
} from "../shared/notion";
import { plainText, type RichItem } from "../shared/edit";
import { linkParents } from "../shared/tree";
import { forgetBuckets, pause, take } from "./limit";

interface NotionErrorBody {
  message?: string;
}

interface NotionUserResponse {
  name?: string | null;
  bot?: { workspace_name?: string | null };
}

interface NotionListResponse<T> {
  results: T[];
  has_more: boolean;
  next_cursor: string | null;
}

interface NotionDateValue {
  start: string;
  end?: string | null;
}

interface NotionSelectOption {
  name: string;
  color: string;
}

interface NotionFormulaValue {
  type: string;
  string?: string | null;
  number?: number | null;
  boolean?: boolean | null;
  date?: NotionDateValue | null;
}

interface NotionRollupValue {
  type: string;
  number?: number | null;
  date?: NotionDateValue | null;
  array?: unknown[];
}

interface NotionProperty {
  type: string;
  title?: RichItem[];
  rich_text?: RichItem[];
  number?: number | null;
  select?: NotionSelectOption | null;
  status?: NotionSelectOption | null;
  multi_select?: NotionSelectOption[];
  date?: NotionDateValue | null;
  url?: string | null;
  email?: string | null;
  phone_number?: string | null;
  people?: Array<{ name?: string | null }>;
  files?: Array<{ name: string }>;
  created_time?: string;
  last_edited_time?: string;
  created_by?: { name?: string | null } | null;
  last_edited_by?: { name?: string | null } | null;
  formula?: NotionFormulaValue;
  rollup?: NotionRollupValue;
  unique_id?: { number: number | null; prefix?: string | null };
  checkbox?: boolean;
  relation?: unknown[];
}

interface NotionPageResponse {
  object: "page";
  id: string;
  url: string;
  last_edited_time: string;
  in_trash?: boolean;
  icon?: NotionIcon | null;
  parent?: NotionParent;
  properties?: Record<string, NotionProperty>;
}

interface NotionDataSourceResponse {
  object: "data_source";
  id: string;
  url: string;
  last_edited_time: string;
  in_trash?: boolean;
  icon?: NotionIcon | null;
  title?: RichItem[];
  parent?: NotionParent;
  database_parent?: NotionParent;
  properties?: Record<string, { type: string }>;
}

type NotionSearchItem = NotionPageResponse | NotionDataSourceResponse;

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

async function notion<T = unknown>(
  token: string,
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
  { background = false, once = false }: RequestOptions = {},
): Promise<T> {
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
    let json: unknown = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      // A non-JSON error page; the status line below still says what happened.
    }
    if (!response.ok) {
      const errorMessage = (json as NotionErrorBody | null)?.message;
      throw Object.assign(new Error(`Notion API ${response.status}: ${errorMessage ?? response.statusText}`), {
        status: response.status,
      });
    }
    return json as T;
  }
}

/** Half a second, then one, then two, each with up to a quarter second of jitter. */
const backoff = (failures: number) => 500 * 2 ** (failures - 1) + Math.random() * 250;

function titleRichOf(item: NotionSearchItem): RichItem[] {
  if (item.object !== "page") return item.title ?? [];
  const title = Object.values(item.properties ?? {}).find((property) => property.type === "title");
  return title?.title ?? [];
}

const titleOf = (item: NotionSearchItem) => plainText(titleRichOf(item));

const emojiOf = (item: { icon?: NotionIcon | null }): string | null =>
  item.icon?.type === "emoji" ? (item.icon.emoji ?? null) : null;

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
const refreshingNames = new Map<string, Promise<void>>();
/** How long a stale name waits for its refresh before answering with the old name. */
const NAME_REFRESH_WAIT_MS = 2_000;
/** How long a request waits for a page or tree before answering that it is still loading. Paseo gives up on a plugin request after 30 seconds. */
let requestWaitMs = BUILD_WAIT_MS;
/** Tests shorten the wait so the `loading` answer can be checked without waiting 20 seconds. */
export function setRequestWaitForTests(ms: number) {
  requestWaitMs = ms;
}

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 16);

/** Validates a token against Notion's `/users/me` and caches its workspace name. */
export async function verifyToken(token: string) {
  const me = await notion<NotionUserResponse>(token, "/users/me");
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
  // A stale name refreshes with one attempt and waits for it only briefly, so a slow or offline network
  // never holds up the settings and workspace lists; the refresh finishes in the background.
  if (Date.now() - cached.at >= NAME_CACHE_MS) {
    let refresh = refreshingNames.get(id);
    if (!refresh) {
      refresh = notion<NotionUserResponse>(token, "/users/me", undefined, "GET", { once: true })
        .then((me) => {
          // A token removed meanwhile does not get its entry back.
          if (names.has(id)) names.set(id, { name: me.bot?.workspace_name || me.name || null, at: Date.now() });
        })
        .catch((error: Error & { status?: number }) => {
          if (!names.has(id)) return;
          // Notion refused the token: report it. Anything else keeps the old name and tries again in a minute.
          if (error.status === 401 || error.status === 403) names.set(id, { ...cached, at: Date.now(), error: error.message });
          else names.set(id, { ...cached, at: Date.now() - NAME_CACHE_MS + NAME_RETRY_MS });
        })
        .finally(() => refreshingNames.delete(id));
      refreshingNames.set(id, refresh);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([refresh, new Promise((resolve) => (timer = setTimeout(resolve, NAME_REFRESH_WAIT_MS)))]);
    clearTimeout(timer);
  }
  const latest = names.get(id) ?? cached;
  return latest.error ? { id, name: latest.name, error: latest.error } : { id, name: latest.name };
}

/**
 * Writes the tree to a temporary file and renames it into place, so two writers never leave a mixed file.
 * `cancelled` is asked again after each wait; a tree whose token was removed meanwhile never stays on disk.
 */
export async function writeCache(tokenHash: string, index: IndexFile, cancelled: () => boolean = () => false) {
  const dir = cacheDir();
  const file = cacheFile(tokenHash);
  // Removes what this write made; the directory goes only if nothing else is in it.
  const undo = async () => {
    await rm(file, { force: true }).catch(() => {});
    await rmdir(dir).catch(() => {});
  };
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  if (cancelled()) return undo();
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(index), { mode: 0o600 });
    if (!cancelled()) await rename(temp, file);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
  if (cancelled()) await undo();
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
  const results: NotionSearchItem[] = [];
  let cursor: string | undefined;
  do {
    const page = await notion<NotionListResponse<NotionSearchItem>>(
      token,
      "/search",
      { page_size: 100, start_cursor: cursor },
      "POST",
      { background: true },
    );
    stopIfCancelled();
    results.push(...page.results);
    cursor = page.has_more ? (page.next_cursor ?? undefined) : undefined;
  } while (cursor);

  const blockParents = { ...knownBlockParents };
  const resolving = new Map<string, Promise<string | null>>();
  const parentOf = (parent: NotionParent | undefined): string | null | Promise<string | null> => {
    switch (parent?.type) {
      case "page_id":
        return parent.page_id ?? null;
      case "data_source_id":
        return parent.data_source_id ?? null;
      case "database_id":
        return parent.database_id ?? null;
      case "block_id":
        return parent.block_id ? blockParent(parent.block_id) : null;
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
          return notion<{ parent?: NotionParent }>(token, `/blocks/${id}`, undefined, "GET", { background: true });
        })
        .then((block) => parentOf(block.parent))
        .then((parent) => (blockParents[id] = parent))
        // An unreadable block leaves its page at the root for this build only; a cancelled build stops.
        .catch((error) => {
          if (cancelled()) throw error;
          return null;
        });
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
  for (const key of pageOutcomes.keys()) if (!keep.has(key.split(":")[0])) pageOutcomes.delete(key);
  // Page loads for removed tokens stop at their next request.
  for (const [key, control] of pageControls) if (!keep.has(key.split(":")[0])) control.stopped = true;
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
  // Temporary files too: a daemon stopped between writing and renaming leaves one with page titles in it.
  const stale = files.filter(
    (file) => /^index(-[0-9a-f]{16})?\.json(\.\d+\.[0-9a-z]+\.tmp)?$/.test(file) && !keep.has(file.slice(6, 22)),
  );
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
      waitTimer = setTimeout(() => resolve(null), requestWaitMs);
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
/** Lets a page load stop early: its token was removed, or one of its requests failed. */
interface LoadControl {
  stopped: boolean;
}
const pageControls = new Map<string, LoadControl>();
/** How a page load that outlived its request ended; the next request for that page gets it once, if it comes soon. */
const pageOutcomes = new Map<string, ({ value: NotionPage } | { error: Error }) & { at: number }>();
const PAGE_OUTCOME_MS = 60_000;
/**
 * Requests one page load keeps in flight. Notion allows about three a second per token, so a few at a
 * time keeps the load moving while edits and other pages still get their turn in the rate limiter.
 */
const PAGE_LOAD_CONCURRENCY = 3;

/** Runs `work` on each item, `limit` at a time; stops taking new items once one fails, and throws that failure. */
async function eachLimited<T>(items: T[], limit: number, work: (item: T) => Promise<void>) {
  let next = 0;
  let failure: { error: unknown } | null = null;
  const worker = async () => {
    while (!failure && next < items.length) {
      const item = items[next++];
      try {
        await work(item);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw (failure as { error: unknown }).error;
}

const idOf = (raw: unknown): string | undefined => {
  const id = (raw as { id?: unknown } | null)?.id;
  return typeof id === "string" && id ? id : undefined;
};

/**
 * A block as the page shows it. One that does not match the schema shows as an unsupported block under its
 * own ID, so the rest of the page still loads and the block can still be moved or deleted. A block with no
 * ID cannot be shown or edited, so it is left out.
 */
function readBlock(raw: unknown): NotionBlock | null {
  const checked = notionBlockSchema.safeParse(raw);
  if (checked.success) return checked.data;
  const id = idOf(raw);
  if (!id) return null;
  const parent = notionParentSchema.safeParse((raw as { parent?: unknown }).parent);
  return { id, type: "unsupported", has_children: false, ...(parent.success ? { parent: parent.data } : {}) };
}

/**
 * The block an edit saved. The editor needs only its ID, so a reply that does not match the schema still
 * counts as saved; only a reply with no ID fails.
 */
function savedBlock(raw: unknown, type: string): NotionBlock {
  const checked = notionBlockSchema.safeParse(raw);
  if (checked.success) return checked.data;
  const id = idOf(raw);
  if (!id) throw new Error("Notion saved the block but did not say its ID");
  return { id, type };
}

/** A title item; one that does not match the schema keeps its text as plain text. */
function readTitleItem(raw: unknown): RichItem | null {
  const checked = richItemSchema.safeParse(raw);
  if (checked.success) return checked.data;
  const text = (raw as { plain_text?: unknown } | null)?.plain_text;
  return typeof text === "string" ? { type: "text", plain_text: text, text: { content: text, link: null }, href: null } : null;
}

/** One block's direct children; Notion lists them 100 at a time. */
async function listChildren(token: string, id: string, control: LoadControl): Promise<NotionBlock[]> {
  const blocks: NotionBlock[] = [];
  let cursor: string | undefined;
  do {
    if (control.stopped) throw new Error("Loading the page stopped");
    const query = cursor ? `?page_size=100&start_cursor=${cursor}` : "?page_size=100";
    const page = await notion<NotionListResponse<unknown>>(token, `/blocks/${id}/children${query}`);
    for (const item of page.results) {
      const block = readBlock(item);
      if (block) blocks.push(block);
    }
    cursor = page.has_more ? (page.next_cursor ?? undefined) : undefined;
  } while (cursor);
  return blocks;
}

/**
 * A page's whole block tree, one level at a time with a few requests in flight. Notion has no call
 * that returns a tree. A nested block deleted while the page loads counts as having no children.
 */
async function children(token: string, pageId: string, control: LoadControl): Promise<NotionBlock[]> {
  const top = await listChildren(token, pageId, control);
  const opens = (block: NotionBlock) => Boolean(block.has_children && block.type !== "child_page" && block.type !== "child_database");
  let level: NotionBlock[] = top.filter(opens);
  try {
    while (level.length) {
      const next: NotionBlock[] = [];
      await eachLimited(level, PAGE_LOAD_CONCURRENCY, async (block) => {
        try {
          block.children = await listChildren(token, block.id, control);
        } catch (error) {
          if ((error as { status?: number }).status !== 404) throw error;
          block.children = [];
        }
        next.push(...block.children.filter(opens));
      });
      level = next;
    }
  } catch (error) {
    control.stopped = true;
    throw error;
  }
  return top;
}

const formatDate = (value: string) => (value.length > 10 ? value.slice(0, 16).replace("T", " ") : value);

function propertyText(property: NotionProperty): string {
  switch (property.type) {
    case "rich_text":
      return plainText(property.rich_text);
    case "number":
      return property.number == null ? "" : String(property.number);
    case "select":
      return property.select?.name ?? "";
    case "status":
      return property.status?.name ?? "";
    case "multi_select":
      return (property.multi_select ?? []).map((option) => option.name).join(", ");
    case "date":
      return property.date ? formatDate(property.date.start) + (property.date.end ? ` → ${formatDate(property.date.end)}` : "") : "";
    case "url":
      return property.url ?? "";
    case "email":
      return property.email ?? "";
    case "phone_number":
      return property.phone_number ?? "";
    case "people":
      return (property.people ?? []).map((person) => person.name).filter(Boolean).join(", ");
    case "files":
      return (property.files ?? []).map((file) => file.name).join(", ");
    case "created_time":
      return property.created_time ? formatDate(property.created_time) : "";
    case "last_edited_time":
      return property.last_edited_time ? formatDate(property.last_edited_time) : "";
    case "created_by":
      return property.created_by?.name ?? "";
    case "last_edited_by":
      return property.last_edited_by?.name ?? "";
    case "formula": {
      const value = property.formula;
      if (!value) return "";
      if (value.type === "date") return value.date ? formatDate(value.date.start) : "";
      if (value.type === "string") return value.string ?? "";
      if (value.type === "number") return value.number == null ? "" : String(value.number);
      if (value.type === "boolean") return value.boolean == null ? "" : String(value.boolean);
      return "";
    }
    case "rollup": {
      const value = property.rollup;
      if (!value) return "";
      if (value.type === "date") return value.date ? formatDate(value.date.start) : "";
      if (value.type === "number") return value.number == null ? "" : String(value.number);
      return "";
    }
    case "unique_id":
      return property.unique_id?.number == null
        ? ""
        : `${property.unique_id.prefix ? `${property.unique_id.prefix}-` : ""}${property.unique_id.number}`;
    default:
      return "";
  }
}

/** A property's value; checkboxes and counts stay data so the client words them in the app language. */
function propertyValue(property: NotionProperty): PropertyValue {
  if (property.type === "checkbox") return { text: "", checked: !!property.checkbox };
  if (property.type === "relation") return property.relation?.length ? { text: "", links: property.relation.length } : { text: "" };
  if (property.type === "rollup" && property.rollup?.type === "array") {
    return property.rollup.array?.length ? { text: "", items: property.rollup.array.length } : { text: "" };
  }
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
    const finished = pageOutcomes.get(key);
    pageOutcomes.delete(key);
    // A load that finished after its request answered `loading` goes to the next request, if it comes soon;
    // an old result is not news to someone opening the page much later, so that load starts over.
    if (finished && Date.now() - finished.at < PAGE_OUTCOME_MS) {
      if ("error" in finished) throw finished.error;
      return finished.value;
    }
    const control: LoadControl = { stopped: false };
    const current = loadPage(token, id, control).finally(() => {
      if (pageLoads.get(key) === current) {
        pageLoads.delete(key);
        pageControls.delete(key);
      }
    });
    // Kept for a minute only, so a page nobody comes back for does not stay in memory.
    const keep = (outcome: ({ value: NotionPage } | { error: Error }) & { at: number }) => {
      pageOutcomes.set(key, outcome);
      setTimeout(() => {
        if (pageOutcomes.get(key) === outcome) pageOutcomes.delete(key);
      }, PAGE_OUTCOME_MS).unref?.();
    };
    current.then(
      (value) => keep({ value, at: Date.now() }),
      (error: Error) => keep({ error, at: Date.now() }),
    );
    pageLoads.set(key, current);
    pageControls.set(key, control);
    load = current;
  }
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  const wait = new Promise<null>((resolve) => {
    waitTimer = setTimeout(() => resolve(null), requestWaitMs);
  });
  const loaded = await Promise.race([load, wait])
    .catch((error: Error) => {
      // This request reports the failure, so the next one loads the page again.
      pageOutcomes.delete(key);
      throw error;
    })
    .finally(() => clearTimeout(waitTimer));
  // This request has the page, so the next one loads it again.
  if (loaded) pageOutcomes.delete(key);
  return loaded ?? { status: "loading" };
}

async function loadPage(token: string, id: string, control: LoadControl): Promise<NotionPage> {
  const page = await notion<NotionPageResponse>(token, `/pages/${id}`);
  const cached = pages.get(page.id);
  if (cached && cached.lastEdited === page.last_edited_time && Date.now() - cached.at < PAGE_CACHE_MS) {
    return cached.value;
  }
  const blocks = await children(token, page.id, control);
  const titleRich = titleRichOf(page).flatMap((item) => readTitleItem(item) ?? []);
  const value: NotionPage = {
    id: page.id,
    title: plainText(titleRich),
    titleRich,
    icon: emojiOf(page),
    url: page.url,
    properties: Object.entries(page.properties ?? {})
      .filter(([, property]) => property.type !== "title")
      .map(([name, property]) => ({ name, ...propertyValue(property) }))
      .filter((property) => property.text !== "" || property.checked !== undefined || property.links || property.items),
    blocks,
  };
  pages.delete(page.id);
  pages.set(page.id, { lastEdited: page.last_edited_time, at: Date.now(), value });
  if (pages.size > PAGE_CACHE_LIMIT) pages.delete(pages.keys().next().value!);
  return value;
}

function cellOf(property: NotionProperty | undefined): DatabaseCell {
  if (!property) return { text: "" };
  switch (property.type) {
    case "title":
      return { text: plainText(property.title) };
    case "select":
      return { text: property.select?.name ?? "", chips: property.select ? [{ name: property.select.name, color: property.select.color }] : [] };
    case "status":
      return { text: property.status?.name ?? "", chips: property.status ? [{ name: property.status.name, color: property.status.color }] : [] };
    case "multi_select":
      return {
        text: propertyText(property),
        chips: (property.multi_select ?? []).map((option) => ({ name: option.name, color: option.color })),
      };
    default:
      return propertyValue(property);
  }
}

/** One page of a database's rows as a table. The public API has no views, so columns follow the schema. */
export async function getDatabase(token: string, id: string, cursor: string | null): Promise<NotionDatabase> {
  const [source, result] = await Promise.all([
    notion<NotionDataSourceResponse>(token, `/data_sources/${id}`),
    notion<NotionListResponse<NotionPageResponse>>(token, `/data_sources/${id}/query`, {
      page_size: 50,
      start_cursor: cursor ?? undefined,
      sorts: [{ timestamp: "last_edited_time", direction: "descending" }],
    }),
  ]);
  const columns = Object.entries(source.properties ?? {})
    .map(([name, property]) => ({ name, type: property.type }))
    .sort((a, b) => Number(b.type === "title") - Number(a.type === "title"));
  return {
    columns,
    rows: result.results.map((page) => ({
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
): Promise<{ block: NotionBlock | null; removeFailed?: string }> {
  pages.delete(pageId);
  switch (change.op) {
    case "text":
      return {
        block: savedBlock(await notion(token, `/blocks/${change.blockId}`, { [change.type]: { rich_text: change.richText } }, "PATCH"), change.type),
      };
    case "check":
      return {
        block: savedBlock(await notion(token, `/blocks/${change.blockId}`, { to_do: { checked: change.checked } }, "PATCH"), "to_do"),
      };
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
      const created = await notion<NotionListResponse<unknown>>(
        token,
        `/blocks/${change.parentId}/children`,
        { children: [{ object: "block", type, [type]: value }], position },
        "PATCH",
        { once: true },
      );
      // Fails only when Notion's reply has no ID. The old block is then kept, since nothing can say which block
      // replaced it.
      const block = savedBlock(created.results?.[0], type);
      // Created first, so a failed delete leaves the old block instead of losing the text. The new block is
      // still reported, so a retry deletes only the old one instead of making the block again.
      if (change.removeId) {
        try {
          await notion(token, `/blocks/${change.removeId}`, undefined, "DELETE");
        } catch (error) {
          return { block, removeFailed: (error as Error).message };
        }
      }
      return { block };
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
