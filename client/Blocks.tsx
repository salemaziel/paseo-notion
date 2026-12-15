import type { PluginTheme } from "@getpaseo/plugin";
import { useSettings, useTranslation } from "@getpaseo/plugin/client";
import { openLink } from "./link";
import { copyText, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from "react";
import { Image, Pressable, type StyleProp, Text, type TextStyle, View, type ViewStyle } from "react-native";
import { LIST_TYPES, plainText, type RichItem } from "../shared/edit";
import type { NotionNode } from "../shared/notion";
import { readingSettings } from "../shared/settings";
import { listMarker, notionIdFromUrl } from "../shared/tree";
import type { BlockEditor } from "./editor";
import { InlineInput, type InputKeys } from "./InlineInput";
import { MONO, notionColor, SANS } from "./look";
import { messages } from "./messages";
import { Checkbox, HoverPressable, NodeIcon } from "./parts";
import { hasTextSelection } from "./web";

// Notion block JSON, read field by field below.
export type Block = {
  id: string;
  type: string;
  has_children?: boolean;
  children?: Block[];
} & Record<string, any>;

export interface RenderContext {
  theme: PluginTheme;
  compact: boolean;
  /** Shows a page or database inside the panel. */
  open(id: string): void;
  node(id: string): NotionNode | undefined;
  /** Makes text blocks editable; without it the page is read-only. */
  editor?: BlockEditor;
}

const Render = createContext<(RenderContext & { styles: ReturnType<typeof makeStyles>; loadExternalImages: boolean }) | null>(null);

function useRender() {
  const value = useContext(Render);
  if (!value) throw new Error("BlockList must render inside NotionBlocks.");
  return value;
}

// Sizes and spacing measured from notion.so: a block's text sits 8px inside it (6px block padding
// plus 2px line padding), so `paddingVertical: 2` goes on text and 6px or more on the block.
function makeStyles(theme: PluginTheme) {
  const c = theme.colors;
  const body: TextStyle = {
    color: c.foreground,
    fontFamily: SANS,
    fontSize: 16,
    lineHeight: 24,
  };
  return {
    body,
    line: { ...body, paddingVertical: 2 } satisfies TextStyle,
    muted: {
      color: c.foregroundMuted,
      fontFamily: SANS,
      fontSize: 14,
      lineHeight: 20,
    } satisfies TextStyle,
    // `top` is the block padding above the heading; every heading has 6px below.
    heading: {
      heading_1: {
        ...body,
        fontSize: 30,
        lineHeight: 39,
        fontWeight: "600",
        top: 30,
      },
      heading_2: {
        ...body,
        fontSize: 24,
        lineHeight: 31,
        fontWeight: "600",
        top: 26,
      },
      heading_3: {
        ...body,
        fontSize: 20,
        lineHeight: 26,
        fontWeight: "600",
        top: 22,
      },
      heading_4: {
        ...body,
        fontSize: 18,
        lineHeight: 23,
        fontWeight: "600",
        top: 18,
      },
    } satisfies Record<string, TextStyle & { top: number }>,
    nested: { paddingLeft: 24 },
  };
}

export function NotionBlocks({ blocks, ...context }: RenderContext & { blocks: readonly Block[] }) {
  const styles = useMemo(() => makeStyles(context.theme), [context.theme]);
  const reading = useSettings(readingSettings);
  const loadExternalImages = reading.status === "ready" ? reading.values.loadExternalImages : false;
  return (
    <Render.Provider value={{ ...context, styles, loadExternalImages }}>
      <BlockList blocks={blocks} />
    </Render.Provider>
  );
}

/** `depth` counts list nesting, which picks Notion's marker style. */
function BlockList({ blocks, depth = 0 }: { blocks: readonly Block[]; depth?: number }) {
  let number = 0;
  return (
    <>
      {blocks.map((block, i) => {
        number = block.type !== "numbered_list_item" ? 0 : blocks[i - 1]?.type === "numbered_list_item" ? number + 1 : 1;
        // Runs of list items and page links pack tightly, with block padding only at the ends.
        const run = {
          paddingTop: blocks[i - 1]?.type === block.type ? 2 : 6,
          paddingBottom: blocks[i + 1]?.type === block.type ? 2 : 6,
        };
        return <BlockView key={block.id} block={block} number={number} depth={depth} run={run} />;
      })}
    </>
  );
}

function fileUrl(value: any): string | undefined {
  return value?.type === "external" ? value.external?.url : value?.file?.url;
}

function Nested({ block }: { block: Block }) {
  const { styles } = useRender();
  if (!block.children?.length) return null;
  return (
    <View style={styles.nested}>
      <BlockList blocks={block.children} />
    </View>
  );
}

function BlockView({ block, number, depth, run }: { block: Block; number: number; depth: number; run: ViewStyle }) {
  const ctx = useRender();
  const { t } = useTranslation(messages);
  const { styles, theme } = ctx;
  const c = theme.colors;
  const value = block[block.type] ?? {};

  switch (block.type) {
    case "paragraph": {
      const tone = notionColor(value.color);
      return (
        <View style={{ paddingVertical: 6 }}>
          <BlockText block={block} style={[styles.line, { borderRadius: 4 }, tone]} />
          <Nested block={block} />
        </View>
      );
    }
    case "heading_1":
    case "heading_2":
    case "heading_3":
    case "heading_4": {
      const { top, ...heading } = styles.heading[block.type];
      const text = <BlockText block={block} style={[heading, { paddingVertical: 2 }, notionColor(value.color)]} />;
      const box = { paddingTop: top, paddingBottom: 6 };
      return value.is_toggleable ? (
        <Toggle header={text} block={block} lineHeight={heading.lineHeight} style={box} />
      ) : (
        <View style={box}>{text}</View>
      );
    }
    case "bulleted_list_item":
    case "numbered_list_item":
    case "to_do": {
      const done = block.type === "to_do" && !!value.checked;
      const box = block.type === "to_do" ? <Checkbox checked={done} colors={c} accessible={!ctx.editor} /> : null;
      const marker =
        box && ctx.editor ? (
          <Pressable
            accessibilityRole="checkbox"
            aria-checked={done}
            accessibilityLabel={plainText(value.rich_text) || t("todo")}
            hitSlop={4}
            onPress={() => ctx.editor?.check(block)}
          >
            {box}
          </Pressable>
        ) : box ? (
          box
        ) : block.type === "bulleted_list_item" ? (
          <Text style={[styles.body, { fontSize: 24, lineHeight: 24 }]}>{listMarker(false, number, depth)}</Text>
        ) : (
          <Text style={styles.body}>{listMarker(true, number, depth)}</Text>
        );
      return (
        <View style={[{ flexDirection: "row" }, run]}>
          <View
            style={{
              minWidth: 24,
              height: 28,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {marker}
          </View>
          <View style={{ flex: 1, minWidth: 0, paddingLeft: 6 }}>
            <BlockText
              block={block}
              style={[
                styles.line,
                notionColor(value.color),
                done
                  ? {
                      color: c.foregroundMuted,
                      textDecorationLine: "line-through",
                    }
                  : null,
              ]}
            />
            {block.children?.length ? <BlockList blocks={block.children} depth={depth + 1} /> : null}
          </View>
        </View>
      );
    }
    case "toggle":
      return (
        <Toggle
          header={<BlockText block={block} style={[styles.line, notionColor(value.color)]} />}
          block={block}
          style={{ paddingVertical: 6 }}
        />
      );
    case "quote":
      return (
        <View style={{ paddingVertical: 8 }}>
          <View
            style={{
              borderLeftWidth: 3,
              borderLeftColor: c.foreground,
              paddingLeft: 22,
            }}
          >
            <BlockText block={block} style={[styles.body, notionColor(value.color)]} />
            {block.children?.length ? <BlockList blocks={block.children} /> : null}
          </View>
        </View>
      );
    case "callout": {
      const tinted = notionColor(value.color).backgroundColor;
      return (
        <View style={{ paddingVertical: 8 }}>
          <View
            style={{
              flexDirection: "row",
              padding: 12,
              borderRadius: 10,
              borderWidth: tinted ? 0 : 1,
              borderColor: c.border,
              backgroundColor: tinted,
            }}
          >
            <View
              style={{
                width: 24,
                height: 24,
                marginTop: 8,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ fontSize: 21, lineHeight: 24 }}>{value.icon?.type === "emoji" ? value.icon.emoji : "💡"}</Text>
            </View>
            <View style={{ flex: 1, minWidth: 0, paddingLeft: 8 }}>
              <BlockText block={block} style={[styles.body, { paddingVertical: 8 }, tinted ? null : notionColor(value.color)]} />
              {block.children?.length ? <BlockList blocks={block.children} /> : null}
            </View>
          </View>
        </View>
      );
    }
    case "code":
      return <CodeBlock block={block} />;
    case "divider":
      return (
        <View style={{ paddingVertical: 6 }}>
          <View style={{ height: 1, backgroundColor: c.border }} />
        </View>
      );
    case "image": {
      const url = fileUrl(value);
      return url ? <ImageBlock url={url} caption={value.caption} external={value.type === "external"} /> : null;
    }
    case "video":
    case "audio":
    case "file":
    case "pdf": {
      const url = fileUrl(value);
      const icons: Record<string, string> = {
        video: "Film",
        audio: "Music",
        file: "Paperclip",
        pdf: "FileText",
      };
      const name = value.name || plainText(value.caption) || decodeURIComponent(url?.split("?")[0].split("/").pop() ?? block.type);
      return url ? (
        <View style={run}>
          <LinkRow icon={icons[block.type]} label={name} onPress={() => openLink(url)} />
        </View>
      ) : null;
    }
    case "bookmark":
    case "embed":
    case "link_preview":
      return value.url ? <LinkCard url={value.url} caption={value.caption} /> : null;
    case "child_page":
    case "child_database":
      return (
        <View style={run}>
          <LinkRow
            node={ctx.node(block.id)}
            fallbackIcon={block.type === "child_database" ? "Database" : "FileText"}
            label={value.title || t("untitled")}
            onPress={() => ctx.open(block.id)}
          />
        </View>
      );
    case "link_to_page": {
      const target = value.page_id ?? value.database_id ?? value.data_source_id;
      if (!target) return null;
      const node = ctx.node(target);
      return (
        <View style={run}>
          <LinkRow node={node} fallbackIcon="ArrowUpRight" label={node?.title || t("linkedPage")} onPress={() => ctx.open(target)} />
        </View>
      );
    }
    case "table":
      return <TableBlock block={block} />;
    case "column_list":
      return (
        <View
          style={{
            flexDirection: ctx.compact ? "column" : "row",
            gap: ctx.compact ? 0 : 46,
          }}
        >
          {(block.children ?? []).map((column) => (
            <View key={column.id} style={ctx.compact ? null : { flex: column.column?.width_ratio ?? 1, minWidth: 0 }}>
              <BlockList blocks={column.children ?? []} />
            </View>
          ))}
        </View>
      );
    case "column":
    case "synced_block":
    case "template":
      return <BlockList blocks={block.children ?? []} />;
    case "equation":
      return (
        <ScrollView horizontal style={{ paddingVertical: 8 }} contentContainerStyle={{ flexGrow: 1, justifyContent: "center" }}>
          <Text selectable style={[styles.body, { fontFamily: MONO }]}>
            {value.expression}
          </Text>
        </ScrollView>
      );
    case "table_of_contents":
    case "breadcrumb":
      return null;
    default:
      return (
        <Text style={[styles.muted, { paddingVertical: 8 }]}>
          {block.type === "unsupported" ? t("unsupportedBlock") : t("hiddenBlock", { type: block.type })}
        </Text>
      );
  }
}

function RichText({ text, style, onPress }: { text: RichItem[] | undefined; style?: StyleProp<TextStyle>; onPress?(): void }) {
  const ctx = useRender();
  const items = text ?? [];
  // A space keeps empty paragraphs one line tall, as in Notion.
  if (!items.length) {
    return (
      <Text style={style} onPress={onPress}>
        {" "}
      </Text>
    );
  }
  return (
    <Text selectable style={style} onPress={onPress}>
      {items.map((item, i) => {
        const press = linkAction(item, ctx);
        return (
          <Text key={i} style={spanStyle(item, ctx.theme, press !== undefined)} onPress={press}>
            {item.plain_text}
          </Text>
        );
      })}
    </Text>
  );
}

/** A block's text; pressing it opens the text in an input, and links inside still open. */
function BlockText({ block, style }: { block: Block; style: StyleProp<TextStyle> }) {
  const { editor, theme } = useRender();
  const items: RichItem[] | undefined = block[block.type]?.rich_text;
  if (!editor || editor.editing !== block.id) {
    return <RichText text={items} style={style} onPress={editor ? () => hasTextSelection() || editor.start(block.id) : undefined} />;
  }
  return (
    <InlineInput
      // Opens again on the block when it changes type or moves.
      key={`${block.type}:${editor.epoch}`}
      initial={(items ?? []) as RichItem[]}
      style={style}
      colors={theme.colors}
      onSave={(richText) => editor.save(block, richText)}
      onStop={() => editor.stop(block.id)}
      // Enter on an empty list item ends the list, as in Notion.
      onEnter={(empty) =>
        (empty && LIST_TYPES.includes(block.type) && editor.turnInto(block, "paragraph", [])) || editor.insertAfter(block)
      }
      keys={inputKeys(editor, block)}
      // Deleting a block deletes its children, so Backspace removes only childless blocks.
      onEmptyBackspace={block.has_children ? undefined : () => editor.remove(block)}
    />
  );
}

const inputKeys = (editor: BlockEditor, block: Block): InputKeys => ({
  turnInto: (type, richText) => editor.turnInto(block, type, richText),
  act: (action, richText) => editor.act(block, action, richText),
  insert: (type) => editor.insertAfter(block, type),
});

function linkAction(item: RichItem, ctx: RenderContext): (() => void) | undefined {
  const mentioned = item.mention?.page?.id ?? item.mention?.database?.id;
  if (item.type === "mention" && mentioned) return () => ctx.open(mentioned);
  const href = item.href;
  if (!href) return undefined;
  const id = notionIdFromUrl(href);
  return id ? () => ctx.open(id) : () => openLink(href);
}

function spanStyle(item: RichItem, theme: PluginTheme, link: boolean): TextStyle {
  const a = item.annotations;
  const lines = [a?.underline || link ? "underline" : null, a?.strikethrough ? "line-through" : null].filter(Boolean).join(" ");
  return {
    // Spans set the family again; the host's nested Text does not inherit it.
    fontFamily: SANS,
    fontWeight: a?.bold ? "600" : item.type === "mention" ? "500" : undefined,
    fontStyle: a?.italic ? "italic" : undefined,
    textDecorationLine: (lines || undefined) as TextStyle["textDecorationLine"],
    textDecorationColor: link ? theme.colors.foregroundMuted : undefined,
    ...(a?.color ? notionColor(a.color) : {}),
    ...(a?.code
      ? {
          fontFamily: MONO,
          fontSize: 13.6,
          color: theme.colors.statusDanger,
          backgroundColor: theme.colors.surface2,
        }
      : item.type === "equation"
        ? { fontFamily: MONO }
        : null),
  };
}

function Toggle({ header, block, lineHeight = 24, style }: { header: ReactNode; block: Block; lineHeight?: number; style: ViewStyle }) {
  const { theme } = useRender();
  const { t } = useTranslation(messages);
  const [open, setOpen] = useState(false);
  return (
    <View style={style}>
      {/* Only the chevron toggles, as in Notion; pressing the header text edits it. */}
      <View style={{ flexDirection: "row", alignItems: "flex-start" }}>
        {/* As tall as the header's first line, with its 2px padding, so the chevron centers on it. */}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={open ? t("collapse") : t("expand")}
          aria-expanded={open}
          onPress={() => setOpen(!open)}
          style={{
            width: 24,
            height: lineHeight + 4,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name={open ? "ChevronDown" : "ChevronRight"} size={16} color={theme.colors.foregroundMuted} />
        </Pressable>
        <View style={{ flex: 1, minWidth: 0, paddingLeft: 6 }}>{header}</View>
      </View>
      {open && block.children?.length ? (
        <View style={{ paddingLeft: 30 }}>
          <BlockList blocks={block.children} />
        </View>
      ) : null}
    </View>
  );
}

function CodeBlock({ block }: { block: Block }) {
  const { theme, styles, editor } = useRender();
  const toast = useToast();
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const {
    language,
    caption,
    rich_text: items = [],
  } = block.code as {
    language: string;
    caption?: RichItem[];
    rich_text?: RichItem[];
  };
  const code = plainText(items);
  const text = {
    fontFamily: MONO,
    fontSize: 13.6,
    lineHeight: 20.4,
    color: c.foreground,
  };
  return (
    <View style={{ paddingVertical: 8 }}>
      <View style={{ borderRadius: 10, backgroundColor: c.surface1 }}>
        {editor?.editing === block.id ? (
          // Long lines wrap while editing; the input cannot scroll sideways with its sizing copy.
          <View style={{ paddingHorizontal: 22, paddingVertical: 36 }}>
            <InlineInput
              literal
              breakOnEnter
              initial={items}
              style={text}
              onSave={(richText) => editor.save(block, richText)}
              key={editor.epoch}
              onStop={() => editor.stop(block.id)}
              keys={inputKeys(editor, block)}
            />
          </View>
        ) : (
          <ScrollView
            horizontal
            contentContainerStyle={{
              paddingHorizontal: 22,
              paddingVertical: 36,
              flexGrow: 1,
            }}
          >
            <Text selectable style={[text, { flex: 1 }]} onPress={editor ? () => hasTextSelection() || editor.start(block.id) : undefined}>
              {code || " "}
            </Text>
          </ScrollView>
        )}
        {/* After the code so it stays on top; it sits in the code's top padding. */}
        <View
          style={{
            position: "absolute",
            top: 8,
            left: 22,
            right: 12,
            flexDirection: "row",
            alignItems: "center",
          }}
        >
          <Text style={[styles.muted, { flex: 1, fontSize: 12, lineHeight: 16 }]}>{language}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("copyCode")}
            hitSlop={6}
            onPress={() =>
              copyText(code).then(
                () => toast.show(t("codeCopied"), { variant: "success" }),
                () => toast.error(t("copyFailed")),
              )
            }
          >
            <Icon name="Copy" size={13} color={c.foregroundMuted} />
          </Pressable>
        </View>
      </View>
      {caption?.length ? <RichText text={caption} style={[styles.muted, { paddingTop: 6 }]} /> : null}
    </View>
  );
}

function externalHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function ImageBlock({ url, caption, external }: { url: string; caption?: RichItem[]; external: boolean }) {
  const { styles, theme, loadExternalImages } = useRender();
  const { t } = useTranslation(messages);
  const [revealed, setRevealed] = useState(false);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const show = !external || loadExternalImages || revealed;
  // Notion-hosted images get a newly signed URL on every reload; only a different outside image starts over.
  useEffect(() => {
    if (!external) return;
    setRevealed(false);
    setSize(null);
  }, [url, external]);
  return (
    <View style={{ paddingVertical: 8 }}>
      {show ? (
        <Image
          source={{ uri: url }}
          resizeMode="contain"
          accessibilityIgnoresInvertColors
          onLoad={(event) => {
            const source = event.nativeEvent?.source;
            if (source?.width && source?.height) setSize({ width: source.width, height: source.height });
          }}
          style={{
            width: "100%",
            maxWidth: size?.width,
            aspectRatio: size ? size.width / size.height : 16 / 9,
            borderRadius: 2,
            backgroundColor: size ? undefined : theme.colors.surface1,
          }}
        />
      ) : (
        <HoverPressable
          colors={theme.colors}
          onPress={() => setRevealed(true)}
          accessibilityLabel={t("loadExternalImageFrom", { host: externalHost(url) })}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            paddingHorizontal: 14,
            paddingVertical: 12,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <Icon name="Image" size={18} color={theme.colors.foregroundMuted} />
          <View style={{ flex: 1 }}>
            <Text style={{ color: theme.colors.foreground, fontFamily: SANS, fontSize: 14, fontWeight: "500" }}>
              {t("loadExternalImage")}
            </Text>
            <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontFamily: SANS, fontSize: 12 }}>
              {externalHost(url)}
            </Text>
          </View>
        </HoverPressable>
      )}
      {caption?.length ? <RichText text={caption} style={[styles.muted, { paddingTop: 6 }]} /> : null}
    </View>
  );
}

function LinkRow({
  node,
  icon,
  fallbackIcon,
  label,
  onPress,
}: {
  node?: NotionNode;
  icon?: string;
  fallbackIcon?: string;
  label: string;
  onPress(): void;
}) {
  const { theme, styles } = useRender();
  const c = theme.colors;
  return (
    <HoverPressable
      colors={c}
      onPress={onPress}
      accessibilityRole="link"
      accessibilityLabel={label}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingVertical: 2,
        borderRadius: 4,
      }}
    >
      <View
        style={{
          width: 24,
          height: 24,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {node?.icon || !(icon ?? fallbackIcon) ? (
          <NodeIcon node={node} colors={c} size={18} />
        ) : (
          <Icon name={(icon ?? fallbackIcon)!} size={18} color={c.foregroundMuted} />
        )}
      </View>
      <Text
        numberOfLines={1}
        style={[
          styles.body,
          {
            flexShrink: 1,
            lineHeight: 21,
            fontWeight: "500",
            borderBottomWidth: 1,
            borderBottomColor: c.border,
          },
        ]}
      >
        {label}
      </Text>
    </HoverPressable>
  );
}

function LinkCard({ url, caption }: { url: string; caption?: RichItem[] }) {
  const ctx = useRender();
  const c = ctx.theme.colors;
  const id = notionIdFromUrl(url);
  return (
    <HoverPressable
      colors={c}
      onPress={() => (id ? ctx.open(id) : openLink(url))}
      accessibilityRole="link"
      accessibilityLabel={url}
      style={{
        marginVertical: 8,
        padding: 12,
        gap: 4,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: c.border,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name="Link" size={14} color={c.foregroundMuted} />
        <Text numberOfLines={1} style={[ctx.styles.muted, { flex: 1, color: c.foreground }]}>
          {url}
        </Text>
      </View>
      {caption?.length ? <RichText text={caption} style={ctx.styles.muted} /> : null}
    </HoverPressable>
  );
}

function TableBlock({ block }: { block: Block }) {
  const { theme, styles } = useRender();
  const c = theme.colors;
  const rows = block.children ?? [];
  const { has_column_header: columnHeader, has_row_header: rowHeader } = block.table ?? {};
  return (
    // Notion keeps 24px under tables for its scrollbar and add-row button.
    <ScrollView horizontal style={{ paddingTop: 16, paddingBottom: 32 }}>
      <View style={{ borderWidth: 1, borderColor: c.border }}>
        {rows.map((row, r) => (
          <View key={row.id} style={{ flexDirection: "row" }}>
            {(row.table_row?.cells ?? []).map((cell: RichItem[], i: number, cells: unknown[]) => {
              const header = (columnHeader && r === 0) || (rowHeader && i === 0);
              return (
                <View
                  key={i}
                  style={{
                    // Notion's default column width; the API does not return resized widths.
                    width: 120,
                    paddingHorizontal: 9,
                    paddingVertical: 7,
                    borderRightWidth: i < cells.length - 1 ? 1 : 0,
                    borderBottomWidth: r < rows.length - 1 ? 1 : 0,
                    borderColor: c.border,
                    backgroundColor: header ? c.surface1 : undefined,
                  }}
                >
                  <RichText text={cell} style={[styles.body, { fontSize: 14, lineHeight: 20 }, header ? { fontWeight: "500" } : null]} />
                </View>
              );
            })}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}
