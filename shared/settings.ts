import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

const group = z.object({ id: z.string(), name: z.string(), pageIds: z.array(z.string()).default([]) });
const spaceGroups = z.object({
  groups: z.array(group).default([]),
  /** Lists top-level pages in no group under a heading of their own; otherwise they are hidden. */
  showOthers: z.boolean().default(false),
});
export type ExplorerGroup = z.infer<typeof group>;
export type SpaceGroups = z.infer<typeof spaceGroups>;

/**
 * Explorer groups by workspace (`space`). Notion's API does not say which teamspace a page is in, so
 * the user names groups (one per teamspace, say) and files top-level pages under them.
 */
export const groupSettings = defineSettings({
  id: "groups",
  scope: "host",
  version: 1,
  schema: z.object({ spaces: z.record(z.string(), spaceGroups).default({}) }),
});

/** Open branches by workspace, kept on this device so every Explorer tab and Paseo workspace shares them. */
export const explorerSettings = defineSettings({
  id: "explorer",
  scope: "device",
  version: 1,
  schema: z.object({ expanded: z.record(z.string(), z.array(z.string())).default({}) }),
});

/** Reading preferences kept on this device. */
export const readingSettings = defineSettings({
  id: "reading",
  scope: "device",
  version: 1,
  schema: z.object({
    /** External images load from third-party hosts; off by default so opening a page does not contact them. */
    loadExternalImages: z.boolean().default(false),
  }),
});

export const NO_GROUPS: SpaceGroups = { groups: [], showOthers: false };
