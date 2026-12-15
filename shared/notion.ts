import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { EDITABLE_TYPES, type RichItem } from "./edit";

// Notion IDs, dashed or not; checked because they go into request paths.
const notionId = z.string().regex(/^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i);

/** A workspace's token hash; null means the first token. A hash whose token was removed is rejected. */
const space = z.string().nullable();

const tokenSummary = z.object({
  id: z.string(),
  name: z.string().nullable(),
  lastFour: z.string(),
  error: z.string().optional(),
});
export type NotionTokenSummary = z.infer<typeof tokenSummary>;

export const listTokensRpc = defineRpc({
  name: "notion.tokens.list",
  input: z.object({}),
  output: z.array(tokenSummary),
});

export const addTokenRpc = defineRpc({
  name: "notion.tokens.add",
  input: z.object({ token: z.string().trim().min(1) }),
  output: z.discriminatedUnion("status", [
    z.object({ status: z.literal("added"), token: tokenSummary }),
    z.object({ status: z.literal("duplicate"), id: z.string() }),
  ]),
});

export const removeTokenRpc = defineRpc({
  name: "notion.tokens.remove",
  input: z.object({ id: z.string().min(1) }),
  output: z.object({ removed: z.boolean() }),
});

export const workspacesRpc = defineRpc({
  name: "notion.workspaces",
  input: z.object({}),
  /** `name` is null when Notion has none; `error` is the raw message when the token could not be read. */
  output: z.array(z.object({ id: z.string(), name: z.string().nullable(), error: z.string().optional() })),
});

/** A property value; the client words `checked`, `links`, and `items` in the app language. */
const value = z.object({
  text: z.string(),
  /** Checkbox properties. */
  checked: z.boolean().optional(),
  /** Relations: how many pages they link, when any. */
  links: z.number().optional(),
  /** Rollups that collect an array: how many items it holds, when any. */
  items: z.number().optional(),
});
export type PropertyValue = z.infer<typeof value>;

const node = z.object({
  id: z.string(),
  kind: z.enum(["page", "database"]),
  title: z.string(),
  /** Emoji icons only; uploaded icons use signed URLs that expire within an hour. */
  icon: z.string().nullable(),
  parentId: z.string().nullable(),
  /** Database nodes: the database ID that child_database blocks carry. */
  databaseId: z.string().nullable(),
  lastEdited: z.string(),
  url: z.string(),
});
export type NotionNode = z.infer<typeof node>;

export const indexRpc = defineRpc({
  name: "notion.index",
  input: z.object({ space, refresh: z.boolean() }),
  output: z.discriminatedUnion("status", [
    z.object({
      status: z.literal("ready"),
      space: z.string(),
      nodes: z.array(node),
      builtAt: z.string(),
      refreshing: z.boolean(),
    }),
    /** The first tree for this token is still being built; ask again shortly. */
    z.object({ status: z.literal("building"), space: z.string() }),
    z.object({ status: z.literal("no-token") }),
    /** `space` named a workspace whose token was removed. */
    z.object({ status: z.literal("workspace-removed") }),
  ]),
});

const annotations = z.object({
  bold: z.boolean(),
  italic: z.boolean(),
  strikethrough: z.boolean(),
  underline: z.boolean(),
  code: z.boolean(),
  color: z.string(),
});

// Notion's response objects are read loosely throughout: fields this plugin does not name are kept as sent.
const notionMentionSchema = z.looseObject({
  type: z.string(),
  page: z.looseObject({ id: z.string() }).optional(),
  database: z.looseObject({ id: z.string() }).optional(),
});

/** A Notion rich text item as returned by the API. */
export const richItemSchema: z.ZodType<RichItem> = z.looseObject({
  type: z.string(),
  plain_text: z.string(),
  href: z.string().nullable().optional(),
  annotations: annotations.loose().optional(),
  text: z.looseObject({ content: z.string(), link: z.looseObject({ url: z.string() }).nullable() }).optional(),
  mention: notionMentionSchema.optional(),
  equation: z.looseObject({ expression: z.string() }).optional(),
});
const richItems = z.array(richItemSchema);

export const notionParentSchema = z.looseObject({
  type: z.string(),
  page_id: z.string().optional(),
  block_id: z.string().optional(),
  database_id: z.string().optional(),
  data_source_id: z.string().optional(),
});
export type NotionParent = z.infer<typeof notionParentSchema>;

const notionIconSchema = z.looseObject({
  type: z.string(),
  emoji: z.string().optional(),
  external: z.looseObject({ url: z.string() }).optional(),
  file: z.looseObject({ url: z.string() }).optional(),
  custom_emoji: z.looseObject({ id: z.string() }).optional(),
});
export type NotionIcon = z.infer<typeof notionIconSchema>;

/**
 * The type-specific payload of a block (`block[block.type]`): every field the plugin reads or edits is checked,
 * so the client can trust these types. Image, video, audio, file and pdf blocks keep their media here too.
 */
const notionBlockPayloadSchema = z.looseObject({
  rich_text: richItems.optional(),
  caption: richItems.optional(),
  cells: z.array(richItems).optional(),
  color: z.string().optional(),
  checked: z.boolean().optional(),
  is_toggleable: z.boolean().optional(),
  icon: notionIconSchema.nullable().optional(),
  language: z.string().optional(),
  type: z.string().optional(),
  external: z.looseObject({ url: z.string() }).optional(),
  file: z.looseObject({ url: z.string() }).optional(),
  name: z.string().optional(),
  url: z.string().optional(),
  title: z.string().optional(),
  page_id: z.string().optional(),
  database_id: z.string().optional(),
  data_source_id: z.string().optional(),
  expression: z.string().optional(),
  width_ratio: z.number().optional(),
  has_column_header: z.boolean().optional(),
  has_row_header: z.boolean().optional(),
});
export type NotionBlockPayload = z.infer<typeof notionBlockPayloadSchema>;
/** File or external media inside image, video, audio, file and pdf blocks. */
export type NotionMedia = Pick<NotionBlockPayload, "type" | "external" | "file" | "caption" | "name">;

/** A Notion block object as returned by `notion.page` and `notion.edit`. */
export interface NotionBlock {
  id: string;
  type: string;
  has_children?: boolean;
  children?: NotionBlock[];
  parent?: NotionParent;
  paragraph?: NotionBlockPayload;
  heading_1?: NotionBlockPayload;
  heading_2?: NotionBlockPayload;
  heading_3?: NotionBlockPayload;
  heading_4?: NotionBlockPayload;
  bulleted_list_item?: NotionBlockPayload;
  numbered_list_item?: NotionBlockPayload;
  to_do?: NotionBlockPayload;
  toggle?: NotionBlockPayload;
  quote?: NotionBlockPayload;
  callout?: NotionBlockPayload;
  code?: NotionBlockPayload;
  image?: NotionBlockPayload;
  video?: NotionBlockPayload;
  audio?: NotionBlockPayload;
  file?: NotionBlockPayload;
  pdf?: NotionBlockPayload;
  bookmark?: NotionBlockPayload;
  embed?: NotionBlockPayload;
  link_preview?: NotionBlockPayload;
  child_page?: NotionBlockPayload;
  child_database?: NotionBlockPayload;
  link_to_page?: NotionBlockPayload;
  table?: NotionBlockPayload;
  table_row?: NotionBlockPayload;
  column?: NotionBlockPayload;
  equation?: NotionBlockPayload;
  [key: string]: unknown;
}

/** Checks a block Notion sent, including its type-specific payload. The server runs it; see `page` below. */
export const notionBlockSchema: z.ZodType<NotionBlock> = z.lazy(() =>
  z
    .looseObject({
      id: z.string(),
      type: z.string(),
      has_children: z.boolean().optional(),
      children: z.array(notionBlockSchema).optional(),
      parent: notionParentSchema.optional(),
    })
    .superRefine((block, ctx) => {
      const payload = block[block.type];
      if (payload === undefined) return;
      const checked = notionBlockPayloadSchema.safeParse(payload);
      if (checked.success) return;
      for (const issue of checked.error.issues) {
        ctx.addIssue({ code: "custom", message: issue.message, path: [block.type, ...issue.path] });
      }
    }),
);

/** The type-specific payload (`block[block.type]`), which `notionBlockSchema` checked on the server. */
export function blockData(block: NotionBlock): NotionBlockPayload {
  const raw = block[block.type];
  return raw && typeof raw === "object" ? (raw as NotionBlockPayload) : {};
}

/*
 * The server checks blocks and title items against the schemas above before it answers, so the app takes
 * them as sent instead of walking a large page's whole tree a second time.
 */
const checkedBlock = z.custom<NotionBlock>();

const page = z.object({
  id: z.string(),
  title: z.string(),
  /** The title as rich text, so editing it keeps its mentions and formatting. */
  titleRich: z.array(z.custom<RichItem>()),
  icon: z.string().nullable(),
  url: z.string(),
  properties: z.array(value.extend({ name: z.string() })),
  /** Notion block objects; blocks with children carry them in `children`. */
  blocks: z.array(checkedBlock),
});
export type NotionPage = z.infer<typeof page>;

export const pageRpc = defineRpc({
  name: "notion.page",
  input: z.object({ space, id: notionId }),
  /** A long page answers `loading` while it is still being listed; ask again shortly. */
  output: z.union([page, z.object({ status: z.literal("loading") })]),
});

const cell = value.extend({
  /** Select, status, and multi-select options with Notion's color names. */
  chips: z.array(z.object({ name: z.string(), color: z.string() })).optional(),
});
export type DatabaseCell = z.infer<typeof cell>;

export const databaseRpc = defineRpc({
  name: "notion.database",
  /** `id` is the data source ID the tree keys databases by; `cursor` continues an earlier answer. */
  input: z.object({ space, id: z.string().regex(/^[0-9a-f-]{32,36}$/i), cursor: z.string().nullable() }),
  output: z.object({
    /** The title column first. */
    columns: z.array(z.object({ name: z.string(), type: z.string() })),
    /** Newest edit first; `cells` line up with `columns`. */
    rows: z.array(z.object({ id: z.string(), icon: z.string().nullable(), cells: z.array(cell) })),
    nextCursor: z.string().nullable(),
  }),
});
export type NotionDatabase = z.infer<typeof databaseRpc.output>;

/** Rich text in Notion's request form, as `richTextRequest` builds it. */
const richText = z.array(
  z.discriminatedUnion("type", [
    z.object({
      type: z.literal("text"),
      text: z.object({ content: z.string().max(2000), link: z.object({ url: z.string() }).nullable() }),
      annotations,
    }),
    z.object({ type: z.literal("mention"), mention: z.record(z.string(), z.unknown()), annotations }),
    z.object({ type: z.literal("equation"), equation: z.object({ expression: z.string() }), annotations }),
  ]),
);
const editable = z.enum(EDITABLE_TYPES);
const blockIcon = z.discriminatedUnion("type", [
  z.object({ type: z.literal("emoji"), emoji: z.string() }),
  z.object({ type: z.literal("external"), external: z.object({ url: z.string().url() }) }),
  z.object({ type: z.literal("custom_emoji"), custom_emoji: z.object({ id: z.string() }) }),
]);

const blockChange = z.discriminatedUnion("op", [
  z.object({ op: z.literal("text"), blockId: notionId, type: editable, richText }),
  z.object({ op: z.literal("check"), blockId: notionId, checked: z.boolean() }),
  // Adds a block at the end of `parentId`, after `afterId`, or first with `atStart`. With `removeId` it stands
  // in for that block, which is how a block moves or changes type: Notion's API can do neither in place.
  z.object({
    op: z.literal("insert"),
    parentId: notionId,
    afterId: notionId.optional(),
    atStart: z.boolean().optional(),
    type: editable,
    richText,
    removeId: notionId.optional(),
    props: z
      .object({
        color: z.string(),
        checked: z.boolean(),
        language: z.string(),
        /** Headings that fold their children. */
        toggleable: z.boolean(),
        /** Callout icons; Notion-hosted files are not here because their URLs expire. */
        icon: blockIcon,
        /** Code block captions. */
        caption: richText,
      })
      .partial()
      .optional(),
  }),
  z.object({ op: z.literal("delete"), blockId: notionId }),
  z.object({ op: z.literal("title"), richText, title: z.string() }),
]);
export type BlockChange = z.infer<typeof blockChange>;
export type BlockIcon = z.infer<typeof blockIcon>;

export const editRpc = defineRpc({
  name: "notion.edit",
  input: z.object({ space, pageId: notionId, change: blockChange }),
  /**
   * The block as Notion saved it; null for deletes and title changes. `removeFailed` is set when an
   * insert made its block but could not delete the one it replaces, which still needs deleting.
   */
  output: z.object({ block: checkedBlock.nullable(), removeFailed: z.string().optional() }),
});
