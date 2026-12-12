import { useSyncExternalStore } from "react";
import type { BlockChange, NotionPage } from "../shared/notion";
import type { Block } from "./Blocks";

/**
 * A change Notion has not saved: a block made or remade here, a block a remake left behind in Notion
 * (by its Notion ID, which the page no longer shows), or any other change.
 */
export type Unsaved =
  | { op: "create"; id: string; remove: boolean }
  | { op: "leftover"; notionId: string }
  | { op: "other"; change: BlockChange; done?: (block: Block | null) => void };

/** One page's edits. They outlive the page's view, so opening another page and coming back keeps them. */
export interface Session {
  /** One edit at a time, so a later save never lands before an earlier one. */
  queue: Promise<unknown>;
  /** Notion's IDs for blocks made or remade here, by the local ID the page shows. */
  alias: Map<string, string>;
  /** Changes Notion has not saved; they wait for Try again. */
  unsaved: Unsaved[];
  /** Changes sent or waiting their turn to be sent. */
  saving: number;
  /** Goes up when unsaved changes are discarded, so changes sent before that are not kept when they fail. */
  generation: number;
  /** The page as last edited here, shown again if the query cache let it go while changes were pending. */
  data?: NotionPage;
}

const sessions = new Map<string, Session>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
let version = 0;

export const sessionKey = (space: string | null, id: string) => JSON.stringify([space, id]);

export function getSession(space: string | null, id: string): Session {
  const key = sessionKey(space, id);
  let found = sessions.get(key);
  if (!found) {
    found = { queue: Promise.resolve(), alias: new Map(), unsaved: [], saving: 0, generation: 0 };
    sessions.set(key, found);
  }
  return found;
}

const pending = (session: Session | undefined) => !!session && (session.unsaved.length > 0 || session.saving > 0);

/** The session of a page with changes not yet saved, if it has any. */
export function pendingSession(space: string | null, id: string): Session | undefined {
  const session = sessions.get(sessionKey(space, id));
  return pending(session) ? session : undefined;
}

/** Call after changing a session's `unsaved` or `saving`. */
export function sessionsChanged() {
  version += 1;
  listeners.forEach((listener) => listener());
}

/** Re-renders when any session's counts change. */
export function useSessions(): number {
  return useSyncExternalStore(subscribe, () => version);
}

/** Whether any page under these keys (from `sessionKey`) has changes not yet saved. */
export function useAnyPending(keys: ReadonlySet<string>): boolean {
  return useSyncExternalStore(subscribe, () => [...keys].some((key) => pending(sessions.get(key))));
}
