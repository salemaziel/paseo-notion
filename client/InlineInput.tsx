import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { type ComponentRef, useRef, useState } from "react";
import { Pressable, type StyleProp, StyleSheet, Text, TextInput, type TextStyle, View } from "react-native";
import { blockPrefix, type EditableType, editRichText, fromMarkdown, plainText, type RichItem, slashCommand, toMarkdown } from "../shared/edit";
import { type KeyEvent, resolveKey } from "./blockKeys";
import type { BlockAction } from "./editor";
import { SANS } from "./look";
import { messages } from "./messages";

/** The block shortcuts of an input; the first two return true when the block changed, which ends the input. */
export interface InputKeys {
  turnInto(type: EditableType, richText: RichItem[]): boolean;
  act(action: BlockAction, richText: RichItem[]): boolean;
  /** Adds a block of this type below. */
  insert(type: EditableType): void;
}

// React Native 0.89 removed `blurOnSubmit` from TextInput's props, so it goes in untyped.
const webSubmit = (blurOnSubmit: boolean) => ({ blurOnSubmit }) as object;

/**
 * Edits text where it is shown, as Markdown so its formatting can be seen and changed. A hidden copy
 * of the text sizes the box, so the input grows and shrinks with it. Enter finishes (Shift+Enter
 * breaks the line), Escape or leaving the input saves. `literal` edits the bare text instead, with
 * Enter breaking the line: for code, and for titles where `*` is just a character.
 * Paseo itself takes Cmd+B, Cmd+E, Cmd+K, and Cmd+Shift+Up/Down before any input sees them, so those
 * work with Ctrl in place of Cmd, and moving also with Option+Shift+Up/Down.
 * With `keys` it takes Notion's shortcuts: Cmd+B/I/E/Shift+S/K write the Markdown markers, `# ` and
 * the other prefixes or Cmd+Option+0-8 change the block type, Tab and Shift+Tab indent, Cmd+Shift+Up/Down
 * move the block, Cmd+D duplicates it, Cmd+Enter checks a to-do, and Up/Down at the text's edge change block.
 */
export function InlineInput({
  initial,
  style,
  colors,
  onSave,
  onStop,
  onEnter,
  onEmptyBackspace,
  literal,
  breakOnEnter,
  keys,
}: {
  initial: readonly RichItem[];
  literal?: boolean;
  breakOnEnter?: boolean;
  style: StyleProp<TextStyle>;
  colors?: PluginTheme["colors"];
  onSave(richText: RichItem[]): void;
  onStop(): void;
  onEnter?(empty: boolean): void;
  onEmptyBackspace?(): void;
  keys?: InputKeys;
}) {
  const [text, setText] = useState(() => (literal ? plainText(initial) : toMarkdown(initial)));
  // The caret starts at the end, then follows the user.
  const [caret, setCaret] = useState<{ start: number; end: number } | undefined>({ start: text.length, end: text.length });
  const saved = useRef(text);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  // Set once a shortcut changed this block: a new input opens on it with the text, so this one saves nothing more.
  const gone = useRef(false);
  const current = (value = text) => (literal ? editRichText(initial, value) : fromMarkdown(value, initial));
  const commit = () => {
    if (gone.current || text === saved.current) return;
    saved.current = text;
    onSave(current());
  };
  const act = (action: BlockAction) => {
    commit();
    if (keys?.act(action, current())) gone.current = true;
  };
  const edit = (next: string, start: number, end = start) => {
    setText(next);
    setCaret({ start, end });
  };
  // The `/` menu; Escape closes it for the text as it is now. It needs `colors` to be drawn, and without
  // it there is no menu at all, so its keys are never taken by a menu nobody can see.
  const [closedAt, setClosedAt] = useState<string | null>(null);
  const [pick, setPick] = useState(0);
  const slash = keys && colors && !literal && closedAt !== text ? slashCommand(text) : null;
  const options = slash?.items ?? [];
  const choose = (type: EditableType) => {
    if (!slash || !keys) return;
    const rest = text.slice(0, slash.start);
    // In an empty block the command changes the block; after text it adds a block below.
    if (rest === "" && keys.turnInto(type, [])) return void (gone.current = true);
    setText(rest);
    if (rest === "") return;
    saved.current = rest;
    onSave(current(rest));
    keys.insert(type);
  };
  return (
    <View>
      <View>
        <Text aria-hidden style={[style, { opacity: 0 }]}>
          {text.endsWith("\n") || !text ? `${text} ` : text}
        </Text>
        <TextInput
          ref={input}
          autoFocus
          multiline
          submitBehavior={breakOnEnter ? "newline" : "blurAndSubmit"}
          // React Native reads `submitBehavior`; react-native-web, which the desktop and web apps use, reads
          // only `blurOnSubmit`. Without it, Enter in a multiline input adds a line instead of submitting.
          {...webSubmit(!breakOnEnter)}
          value={text}
          selection={caret}
          onChangeText={(next) => {
            const prefix = keys && !gone.current && !literal && !blockPrefix(text) ? blockPrefix(next) : null;
            const turned = !!prefix && !!keys?.turnInto(prefix.type, current(prefix.rest));
            if (turned) gone.current = true;
            setCaret(undefined);
            setText(turned ? prefix!.rest : next);
          }}
          onSelectionChange={() => setCaret(undefined)}
          onSubmitEditing={
            breakOnEnter
              ? undefined
              : () => {
                  commit();
                  onEnter?.(text === "");
                }
          }
          onKeyPress={(event) => {
            const e = event.nativeEvent as KeyEvent;
            const start = e.target?.selectionStart ?? text.length;
            const end = e.target?.selectionEnd ?? start;
            const command = resolveKey(e, {
              text,
              start,
              end,
              hasKeys: Boolean(keys),
              hasEmptyBackspace: Boolean(onEmptyBackspace),
              literal: Boolean(literal),
              breakOnEnter: Boolean(breakOnEnter),
              slashCount: options.length,
              slashPick: pick,
            });
            if (!command) return;
            if (command.stop) {
              // Also kept from the app's own shortcuts on the same keys.
              event.preventDefault();
              event.stopPropagation();
            } else if (command.kind === "emptyBackspace") {
              // Focus moves to the previous block inside this key press; without this the key would also delete its last character.
              event.preventDefault();
            }
            switch (command.kind) {
              case "slashChoose":
                choose(options[command.index].type);
                break;
              case "slashClose":
                setClosedAt(text);
                break;
              case "slashMove":
                setPick(command.index);
                break;
              case "blur":
                input.current?.blur();
                break;
              case "emptyBackspace":
                saved.current = text;
                onEmptyBackspace?.();
                break;
              case "edit":
                edit(command.text, command.start, command.end);
                break;
              case "act":
                act(command.action);
                break;
              case "turnInto":
                if (keys?.turnInto(command.type, current())) gone.current = true;
                break;
            }
          }}
          onBlur={() => {
            commit();
            // A press on the menu takes the focus first; the input stays for it.
            if (!options.length) onStop();
          }}
          style={[style, StyleSheet.absoluteFill, { overflow: "hidden", outlineWidth: 0 }]}
        />
      </View>
      {options.length && colors ? (
        <SlashMenu colors={colors} options={options} pick={Math.min(pick, options.length - 1)} onChoose={choose} />
      ) : null}
    </View>
  );
}

function SlashMenu({
  colors: c,
  options,
  pick,
  onChoose,
}: {
  colors: PluginTheme["colors"];
  options: readonly { type: EditableType }[];
  pick: number;
  onChoose(type: EditableType): void;
}) {
  const { t } = useTranslation(messages);
  return (
    <View
      accessibilityRole="menu"
      style={{
        alignSelf: "flex-start",
        minWidth: 220,
        marginTop: 4,
        padding: 4,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface0,
      }}
    >
      {options.map((item, i) => (
        <Pressable
          key={item.type}
          accessibilityRole="menuitem"
          onPress={() => onChoose(item.type)}
          style={{
            paddingHorizontal: 8,
            paddingVertical: 5,
            borderRadius: 4,
            backgroundColor: i === pick ? c.surface1 : undefined,
          }}
        >
          <Text
            style={{
              fontFamily: SANS,
              fontSize: 14,
              lineHeight: 20,
              color: c.foreground,
            }}
          >
            {t(`block.${item.type}`)}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}
