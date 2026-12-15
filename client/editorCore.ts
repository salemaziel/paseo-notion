import {
  EDITABLE_TYPES,
  type EditableType,
  editSiblings,
  LIST_TYPES,
  locate,
  NESTABLE,
  plainText,
  type RichItem,
  richTextRequest,
} from "../shared/edit";
import { blockData, type BlockChange, type BlockIcon, type NotionIcon, type NotionPage } from "../shared/notion";
import type { Block } from "./Blocks";
import { type Session, sessionsChanged, type Unsaved } from "./session";

export interface BlockEditor {
  /** The block whose text is open in an input. */
  editing: string | null;
  start(id: string): void;
  /** Leaves edit mode unless another block took it over meanwhile. */
  stop(id: string): void;
  save(block: Block, richText: RichItem[]): void;
  check(block: Block): void;
  /** Adds a block below: `type` if given, else another list item after a list item and a paragraph after the rest. */
  insertAfter(block: Block, type?: EditableType): void;
  remove(block: Block): void;
  rename(title: RichItem[]): void;
  /** Both take the text now in the input and return true when they changed the page. */
  turnInto(block: Block, type: EditableType, richText: RichItem[]): boolean;
  act(block: Block, action: BlockAction, richText: RichItem[]): boolean;
  /** Goes up with each move or type change; inputs take it as their key so they open again on the changed block. */
  epoch: number;
  /** Changes Notion has not saved; they stay on the page until `retry` sends them or `discard` drops them. */
  unsaved: number;
  /** Changes sent or waiting their turn to be sent. */
  saving: number;
  retry(): void;
  /** Forgets unsaved changes, for a reload that shows what Notion has. */
  discard(): void;
}

export type BlockAction = "indent" | "outdent" | "up" | "down" | "duplicate" | "check" | "previous" | "next";

export interface EditorHost {
  space: string | null;
  session: Session;
  editing: string | null;
  epoch: number;
  getPage(): NotionPage | undefined;
  setPage(change: (data: NotionPage) => NotionPage): NotionPage | undefined;
  edit(input: { space: string | null; pageId: string; change: BlockChange }): Promise<{ block: Block | null; removeFailed?: string }>;
  onError(message: string): void;
  messages: {
    saveFailed(message: string): string;
    pageNotLoaded: string;
    cannotMove: string;
    cannotMoveIcon: string;
  };
  setEditing(next: string | null | ((current: string | null) => string | null)): void;
  bumpEpoch(): void;
  onTitleSaved(): void;
}

const flat = (blocks: Block[]): Block[] => blocks.flatMap((block) => [block, ...flat(block.children ?? [])]);
const drop = (blocks: Block[], id: string) => editSiblings(blocks, id, (list, i) => list.filter((_, j) => j !== i));
const putAfter = (blocks: Block[], id: string, block: Block) =>
  editSiblings(blocks, id, (list, i) => [...list.slice(0, i + 1), block, ...list.slice(i + 1)]);
const putBefore = (blocks: Block[], id: string, block: Block) =>
  editSiblings(blocks, id, (list, i) => [...list.slice(0, i), block, ...list.slice(i)]);
/** Where a block goes in its parent: after `afterId`, first with `atStart`, else last. */
type Place = { parentId: string; afterId?: string; atStart?: boolean };
const putInside = (blocks: Block[], id: string, block: Block) =>
  editSiblings(blocks, id, (list, i) =>
    list.map((item, j) =>
      j === i
        ? {
            ...item,
            has_children: true,
            children: [...(item.children ?? []), block],
          }
        : item,
    ),
  );
// A block made here keeps this ID on the page for good; `alias` in the editor knows the ID Notion gave it.
let serial = 0;
const localId = () => `local-${++serial}`;
const ID_FIELDS = ["blockId", "parentId", "afterId", "removeId"];
const parentOf = (block: Block): string | undefined => block.parent?.page_id ?? block.parent?.block_id;
/** A callout icon in Notion's request form, or undefined for icons Notion hosts, whose URLs expire. */
const iconRequest = (icon: NotionIcon | null | undefined): BlockIcon | undefined => {
  switch (icon?.type) {
    case "emoji":
      return icon.emoji ? { type: "emoji", emoji: icon.emoji } : undefined;
    case "external":
      return icon.external?.url ? { type: "external", external: { url: icon.external.url } } : undefined;
    case "custom_emoji":
      return icon.custom_emoji?.id ? { type: "custom_emoji", custom_emoji: { id: icon.custom_emoji.id } } : undefined;
    default:
      return undefined;
  }
};

/**
 * The editor behind `useEditor`, free of React and Paseo hooks so tests can drive it. It reads `editing`,
 * `epoch` and the counts once, so build a new one after each change instead of keeping one.
 */
export function createEditor(host: EditorHost): BlockEditor {
  const { space, session, editing, epoch, getPage: page, edit, onError, messages, setEditing, bumpEpoch, onTitleSaved } = host;

  // The session keeps a copy so the edits survive the cache dropping the page while it is not shown.
  const setPage = (change: (data: NotionPage) => NotionPage) => {
    session.data = host.setPage(change);
  };
  const setBlocks = (change: (blocks: Block[]) => Block[]) => setPage((data) => ({ ...data, blocks: change(data.blocks) }));
  // Keeps the children loaded now; `block` can be an older render's copy.
  const replace = (block: Block) =>
    setBlocks((blocks) =>
      editSiblings(blocks, block.id, (list, i) => list.map((item, j) => (j === i ? { ...block, children: item.children } : item))),
    );
  // Changes Notion has not saved stay on the page and wait for `retry`; a refetch would wipe them.
  // A change sent before a discard is dropped, not kept, when it fails.
  const keep = (entry: Unsaved, generation = session.generation) => {
    if (generation !== session.generation) return;
    session.unsaved.push(entry);
    sessionsChanged();
  };
  // A block made here whose insert has not reached Notion has no Notion ID to send yet.
  const unresolved = (value: unknown) => typeof value === "string" && value.startsWith("local-") && !session.alias.has(value);

  const send = (change: BlockChange, done?: (block: Block | null) => void, entry: Unsaved = { op: "other", change, done }) => {
    const pageId = page()?.id;
    if (!pageId) {
      onError(messages.saveFailed(messages.pageNotLoaded));
      return;
    }
    session.saving += 1;
    sessionsChanged();
    const generation = session.generation;
    session.queue = session.queue
      .then(() => {
        // Waits with the block it depends on instead of failing on a local ID.
        if (ID_FIELDS.some((name) => unresolved((change as Record<string, unknown>)[name]))) return keep(entry, generation);
        // A leftover's ID is Notion's own: the page may show its replacement under the same ID.
        const sent = Object.fromEntries(
          Object.entries(change).map(([name, value]) => [
            name,
            ID_FIELDS.includes(name) && entry.op !== "leftover" ? (session.alias.get(value as string) ?? value) : value,
          ]),
        ) as BlockChange;
        return edit({ space, pageId, change: sent }).then(
          ({ block, removeFailed }) => {
            done?.(block);
            if (removeFailed && sent.op === "insert" && sent.removeId) {
              onError(messages.saveFailed(removeFailed));
              keep({ op: "leftover", notionId: sent.removeId }, generation);
            }
          },
          (error: unknown) => {
            onError(messages.saveFailed((error as Error).message));
            keep(entry, generation);
          },
        );
      })
      .finally(() => {
        session.saving -= 1;
        sessionsChanged();
      });
  };

  // Sends a block the page already shows. With `remove`, the new block stands in for the one Notion has
  // under the same ID: Notion cannot move a block or change its type, so both remake it.
  const create = (block: Block, to: Place, remove = false) => {
    const value = blockData(block);
    const props = {
      color: value.color,
      checked: value.checked,
      language: value.language,
      toggleable: value.is_toggleable,
      icon: iconRequest(value.icon),
      caption: value.caption?.length ? richTextRequest(value.caption) : undefined,
    };
    send(
      {
        op: "insert",
        ...to,
        type: block.type as EditableType,
        richText: richTextRequest(value.rich_text ?? []),
        removeId: remove ? block.id : undefined,
        props,
      },
      (created) => {
        if (created) session.alias.set(block.id, created.id);
        // A later move that saved supersedes an earlier one that did not.
        const before = session.unsaved.length;
        session.unsaved = session.unsaved.filter((entry) => entry.op !== "create" || entry.id !== block.id);
        if (session.unsaved.length !== before) sessionsChanged();
      },
      { op: "create", id: block.id, remove },
    );
  };

  // Sends what the page shows now for each unsaved change, so nothing older overwrites a later edit.
  const retry = () => {
    const entries = session.unsaved;
    session.unsaved = [];
    sessionsChanged();
    const blocks = page()?.blocks ?? [];
    const find = (blockId: string) => {
      const at = locate(blocks, blockId);
      return at ? at.list[at.index] : undefined;
    };
    // Each block goes where the page shows it now, after the block above it or first in its parent.
    const creates = new Map<string, boolean>();
    for (const entry of entries) if (entry.op === "create") creates.set(entry.id, creates.get(entry.id) || entry.remove);
    // In page order, so a block goes out after the block above it and its parent, and one Try again sends them all.
    const order = new Map(flat(blocks).map((block, i) => [block.id, i]));
    const byPosition = [...creates].sort(([a], [b]) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity));
    const made = new Set<string>();
    for (const [blockId, remove] of byPosition) {
      const at = locate(blocks, blockId);
      const block = at?.list[at.index];
      const parentId = block && parentOf(block);
      if (!at || !block || !parentId) continue;
      const above = at.list[at.index - 1];
      made.add(blockId);
      // Nothing to replace in Notion when the block never reached it.
      create(block, above ? { parentId, afterId: above.id } : { parentId, atStart: true }, remove && !unresolved(blockId));
    }
    const sent = new Set<string>();
    for (const entry of entries) {
      if (entry.op === "create") continue;
      if (entry.op === "leftover") {
        send({ op: "delete", blockId: entry.notionId }, undefined, entry);
        continue;
      }
      const { change, done } = entry;
      if (change.op === "text" || change.op === "check") {
        const block = find(change.blockId);
        if (!block || made.has(block.id) || sent.has(change.op + block.id)) continue;
        sent.add(change.op + block.id);
        send(
          change.op === "text"
            ? { op: "text", blockId: block.id, type: block.type as EditableType, richText: richTextRequest(blockData(block).rich_text ?? []) }
            : { op: "check", blockId: block.id, checked: !!block.to_do?.checked },
          done,
        );
      } else if (change.op === "title") {
        const current = page();
        if (!current || sent.has("title")) continue;
        sent.add("title");
        send({ op: "title", title: current.title, richText: richTextRequest(current.titleRich) }, done);
      } else if (change.op === "delete") {
        // A block deleted before it ever reached Notion needs no request.
        if (unresolved(change.blockId) && !made.has(change.blockId)) continue;
        send(change, done);
      }
    }
  };
  const discard = () => {
    session.unsaved = [];
    session.generation += 1;
    sessionsChanged();
  };
  const withText = (block: Block, richText: RichItem[], type = block.type): Block => {
    const value = blockData(block);
    // A heading turned into another heading keeps folding its children.
    const folds = type.startsWith("heading_") && block.type.startsWith("heading_") && value.is_toggleable;
    return {
      ...block,
      type,
      [type]: type === block.type ? { ...value, rich_text: richText } : { rich_text: richText, color: value.color, ...(folds ? { is_toggleable: true } : {}) },
    };
  };
  const remake = (moved: Block, to: Place, apply: (blocks: Block[]) => Block[]) => {
    setBlocks(apply);
    bumpEpoch();
    create(moved, to, true);
  };
  // Deleting a block deletes its children, so a block that has any stays where it is. A move remakes the
  // block, so a callout whose icon Notion hosts stays too: its signed URL cannot be sent back.
  const movable = (block: Block, keepsType = true) => {
    if (block.has_children) onError(messages.cannotMove);
    else if (keepsType && block.type === "callout" && block.callout?.icon && !iconRequest(block.callout.icon)) {
      onError(messages.cannotMoveIcon);
      return false;
    }
    return !block.has_children && (EDITABLE_TYPES as readonly string[]).includes(block.type);
  };

  return {
    turnInto(block, type, richText) {
      const parentId = parentOf(block);
      if (type === block.type || !parentId || !movable(block, false)) return false;
      const turned = withText(block, richText, type);
      remake(turned, { parentId, afterId: block.id }, (blocks) =>
        editSiblings(blocks, block.id, (list, i) => list.map((item, j) => (j === i ? turned : item))),
      );
      return true;
    },
    act(stale, action, richText) {
      const blocks = page()?.blocks ?? [];
      const at = locate(blocks, stale.id);
      if (!at) return false;
      const block = at.list[at.index];
      const parentId = parentOf(block);
      const previous = at.list[at.index - 1];
      const next = at.list[at.index + 1];
      const moved = withText(block, richText);
      if (action === "check") {
        if (block.type === "to_do") this.check(block);
      } else if (action === "previous" || action === "next") {
        const order = flat(blocks).filter((item) => (EDITABLE_TYPES as readonly string[]).includes(item.type));
        const other = order[order.findIndex((item) => item.id === block.id) + (action === "next" ? 1 : -1)];
        if (other) setEditing(other.id);
      } else if (!parentId) {
        return false;
      } else if (action === "duplicate") {
        const copy = {
          ...moved,
          id: localId(),
          has_children: false,
          children: undefined,
        };
        setBlocks((list) => putAfter(list, block.id, copy));
        setEditing(copy.id);
        create(copy, { parentId, afterId: block.id });
      } else if (action === "up") {
        if (!previous || !movable(block)) return false;
        const above = at.list[at.index - 2];
        remake(moved, above ? { parentId, afterId: above.id } : { parentId, atStart: true }, (list) =>
          putBefore(drop(list, block.id), previous.id, moved),
        );
        return true;
      } else if (action === "down") {
        if (!next || !movable(block)) return false;
        remake(moved, { parentId, afterId: next.id }, (list) => putAfter(drop(list, block.id), next.id, moved));
        return true;
      } else if (action === "indent") {
        if (!previous || !NESTABLE.includes(previous.type) || !movable(block)) return false;
        const inside = {
          ...moved,
          parent: { type: "block_id", block_id: previous.id },
        };
        remake(inside, { parentId: previous.id }, (list) => putInside(drop(list, block.id), previous.id, inside));
        return true;
      } else if (action === "outdent") {
        const parent = at.parent;
        const grand = parent && parentOf(parent);
        if (!parent || !grand || !NESTABLE.includes(parent.type) || !movable(block)) return false;
        const outside = { ...moved, parent: parent.parent };
        remake(outside, { parentId: grand, afterId: parent.id }, (list) => putAfter(drop(list, block.id), parent.id, outside));
        return true;
      }
      return false;
    },
    epoch,
    unsaved: session.unsaved.length,
    saving: session.saving,
    retry,
    discard,
    editing,
    start: setEditing,
    stop: (blockId) => setEditing((current) => (current === blockId ? null : current)),
    save(block, richText) {
      const value = blockData(block);
      replace({ ...block, [block.type]: { ...value, rich_text: richText } });
      send({
        op: "text",
        blockId: block.id,
        type: block.type as EditableType,
        richText: richTextRequest(richText),
      });
    },
    check(block) {
      const checked = !block.to_do?.checked;
      replace({ ...block, to_do: { ...block.to_do, checked } });
      send({ op: "check", blockId: block.id, checked });
    },
    insertAfter(block, chosen) {
      const parentId = parentOf(block);
      if (!parentId) return;
      const type = chosen ?? (LIST_TYPES.includes(block.type) ? (block.type as EditableType) : "paragraph");
      const added: Block = {
        id: localId(),
        type,
        [type]: { rich_text: [] },
        parent: block.parent,
        has_children: false,
      };
      setBlocks((blocks) => putAfter(blocks, block.id, added));
      setEditing(added.id);
      create(added, { parentId, afterId: block.id });
    },
    remove(block) {
      let previous: string | null = null;
      setBlocks((blocks) =>
        editSiblings(blocks, block.id, (list, i) => {
          previous = list[i - 1]?.id ?? null;
          return list.filter((_, j) => j !== i);
        }),
      );
      setEditing(previous);
      // A block whose insert failed never reached Notion, so its unsaved changes go with it.
      if (unresolved(block.id) && session.unsaved.some((entry) => entry.op === "create" && entry.id === block.id)) {
        session.unsaved = session.unsaved.filter((entry) =>
          entry.op === "create"
            ? entry.id !== block.id
            : entry.op === "leftover" || !ID_FIELDS.some((name) => (entry.change as Record<string, unknown>)[name] === block.id),
        );
        sessionsChanged();
        return;
      }
      send({ op: "delete", blockId: block.id });
    },
    rename(richText) {
      const title = plainText(richText);
      setPage((data) => ({ ...data, title, titleRich: richText }));
      // The daemon renamed its tree node; the Explorer and breadcrumbs reload it.
      send({ op: "title", title, richText: richTextRequest(richText) }, onTitleSaved);
    },
  };
}
