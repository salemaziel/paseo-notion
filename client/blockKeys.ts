import { type EditableType, TURN_INTO } from "../shared/edit";
import type { BlockAction } from "./editor";

// On the web the key event is the DOM one, which also has the modifiers, the physical key, and the caret.
export type KeyEvent = {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  target?: { selectionStart?: number; selectionEnd?: number };
};

export interface KeyState {
  text: string;
  start: number;
  end: number;
  hasKeys: boolean;
  hasEmptyBackspace: boolean;
  literal: boolean;
  breakOnEnter: boolean;
  slashCount: number;
  slashPick: number;
}

export type KeyCommand =
  | { kind: "slashChoose"; index: number; stop: true }
  | { kind: "slashClose"; stop: true }
  | { kind: "slashMove"; index: number; stop: true }
  | { kind: "blur"; stop: false }
  | { kind: "emptyBackspace"; stop: false; preventDefault: true }
  | { kind: "edit"; text: string; start: number; end: number; stop: true }
  | { kind: "act"; action: BlockAction; stop: true }
  | { kind: "turnInto"; type: EditableType; stop: true };

interface NormalizedKey {
  key: string;
  code: string;
  mod: boolean;
  alt: boolean;
  shift: boolean;
}

export interface KeyBinding {
  name: string;
  match(e: NormalizedKey, state: KeyState): boolean;
  run(e: NormalizedKey, state: KeyState): KeyCommand | null;
}

// By physical key, so they work while a Korean input method is on.
const MARK_KEYS: Record<string, string> = { KeyB: "**", KeyI: "*", KeyE: "`" };
const SLASH_KEYS = new Set(["ArrowDown", "ArrowUp", "Enter", "Escape"]);

function toggleMark(text: string, start: number, end: number, sign: string): KeyCommand {
  const picked = text.slice(start, end);
  // An odd run of stars before the selection is italic; an even one is only bold.
  const on =
    sign === "*"
      ? /\**$/.exec(text.slice(0, start))![0].length % 2 === 1 && text[end] === "*"
      : text.slice(start - sign.length, start) === sign && text.slice(end, end + sign.length) === sign;
  const size = sign.length;
  if (on) {
    return {
      kind: "edit",
      text: text.slice(0, start - size) + picked + text.slice(end + size),
      start: start - size,
      end: end - size,
      stop: true,
    };
  }
  return {
    kind: "edit",
    text: text.slice(0, start) + sign + picked + sign + text.slice(end),
    start: start + size,
    end: end + size,
    stop: true,
  };
}

/** Ordered shortcut table for InlineInput. First matching binding wins. */
export const KEY_BINDINGS: readonly KeyBinding[] = [
  {
    name: "slashMenu",
    match: (e, s) => s.slashCount > 0 && SLASH_KEYS.has(e.key),
    run: (e, s) => {
      const at = Math.min(s.slashPick, s.slashCount - 1);
      if (e.key === "Enter") return { kind: "slashChoose", index: at, stop: true };
      if (e.key === "Escape") return { kind: "slashClose", stop: true };
      return {
        kind: "slashMove",
        index: (at + (e.key === "ArrowDown" ? 1 : s.slashCount - 1)) % s.slashCount,
        stop: true,
      };
    },
  },
  {
    name: "escape",
    match: (e) => e.key === "Escape",
    run: () => ({ kind: "blur", stop: false }),
  },
  {
    name: "emptyBackspace",
    match: (e, s) => e.key === "Backspace" && s.text === "" && s.hasEmptyBackspace,
    run: () => ({ kind: "emptyBackspace", stop: false, preventDefault: true }),
  },
  {
    name: "codeTab",
    match: (e, s) => e.key === "Tab" && s.breakOnEnter,
    run: (_e, s) => ({
      kind: "edit",
      text: `${s.text.slice(0, s.start)}\t${s.text.slice(s.end)}`,
      start: s.start + 1,
      end: s.start + 1,
      stop: true,
    }),
  },
  {
    name: "indent",
    match: (e, s) => s.hasKeys && e.key === "Tab",
    run: (e) => ({ kind: "act", action: e.shift ? "outdent" : "indent", stop: true }),
  },
  {
    name: "moveBlock",
    match: (e, s) => s.hasKeys && (e.mod || e.alt) && e.shift && (e.key === "ArrowUp" || e.key === "ArrowDown"),
    run: (e) => ({ kind: "act", action: e.key === "ArrowUp" ? "up" : "down", stop: true }),
  },
  {
    name: "moveFocus",
    match: (e, s) =>
      s.hasKeys &&
      !e.mod &&
      !e.shift &&
      !e.alt &&
      s.start === s.end &&
      (e.key === "ArrowUp" ? s.start === 0 : e.key === "ArrowDown" && s.start === s.text.length),
    run: (e) => ({ kind: "act", action: e.key === "ArrowUp" ? "previous" : "next", stop: true }),
  },
  {
    name: "turnInto",
    match: (e, s) => s.hasKeys && e.mod && e.alt && /^Digit[0-8]$/.test(e.code),
    run: (e) => ({ kind: "turnInto", type: TURN_INTO[Number(e.code[5])], stop: true }),
  },
  {
    name: "checkTodo",
    match: (e, s) => s.hasKeys && e.mod && e.key === "Enter",
    run: () => ({ kind: "act", action: "check", stop: true }),
  },
  {
    name: "duplicate",
    match: (e, s) => s.hasKeys && e.mod && e.code === "KeyD",
    run: () => ({ kind: "act", action: "duplicate", stop: true }),
  },
  {
    name: "markdownMark",
    match: (e, s) => e.mod && !s.literal && !e.alt && (e.shift ? e.code === "KeyS" || e.code === "KeyX" : e.code in MARK_KEYS),
    run: (e, s) => {
      const sign = e.shift ? "~~" : MARK_KEYS[e.code];
      return sign ? toggleMark(s.text, s.start, s.end, sign) : null;
    },
  },
  {
    name: "markdownLink",
    match: (e, s) => e.mod && !s.literal && !e.alt && !e.shift && e.code === "KeyK",
    run: (_e, s) => {
      const picked = s.text.slice(s.start, s.end);
      return {
        kind: "edit",
        text: `${s.text.slice(0, s.start)}[${picked}]()${s.text.slice(s.end)}`,
        start: s.end + 3,
        end: s.end + 3,
        stop: true,
      };
    },
  },
];

export function resolveKey(event: KeyEvent, state: KeyState): KeyCommand | null {
  const normalized: NormalizedKey = {
    key: event.key,
    code: event.code ?? "",
    mod: Boolean(event.metaKey || event.ctrlKey),
    alt: Boolean(event.altKey),
    shift: Boolean(event.shiftKey),
  };
  for (const binding of KEY_BINDINGS) {
    if (binding.match(normalized, state)) return binding.run(normalized, state);
  }
  return null;
}
