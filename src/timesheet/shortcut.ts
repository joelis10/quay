// Shortcut parsing and display for tracking settings. Mirrors the Rust
// normaliser: modifiers plus one key, displayed with ⌘ on macOS and Ctrl
// elsewhere.

type Mods = { ctrl: boolean; alt: boolean; shift: boolean; meta: boolean };

const KEY = /^(?:[a-z0-9]|f(?:1[0-2]|[1-9]))$/i;

function keyLabel(token: string): string | null {
  const upper = token.toUpperCase();
  return KEY.test(upper) ? upper : null;
}

function takeToken(token: string, mods: Mods, key: { value: string | null }): boolean {
  const trimmed = token.trim();
  if (trimmed === "") return true;
  const lower = trimmed.toLowerCase();
  if (lower === "ctrl" || lower === "control" || trimmed === "⌃") {
    mods.ctrl = true;
    return true;
  }
  if (lower === "alt" || lower === "option" || lower === "opt" || trimmed === "⌥") {
    mods.alt = true;
    return true;
  }
  if (lower === "shift" || trimmed === "⇧") {
    mods.shift = true;
    return true;
  }
  if (
    lower === "cmd" ||
    lower === "command" ||
    lower === "meta" ||
    lower === "super" ||
    lower === "win" ||
    trimmed === "⌘"
  ) {
    mods.meta = true;
    return true;
  }
  if (key.value !== null) return false;
  key.value = keyLabel(trimmed);
  return key.value !== null;
}

export function formatShortcut(
  mods: Mods,
  key: string,
  macos: boolean,
): string {
  if (macos) {
    let out = "";
    if (mods.ctrl) out += "⌃";
    if (mods.alt) out += "⌥";
    if (mods.shift) out += "⇧";
    if (mods.meta) out += "⌘";
    return out + key;
  }
  const parts: string[] = [];
  if (mods.ctrl) parts.push("Ctrl");
  if (mods.alt) parts.push("Alt");
  if (mods.shift) parts.push("Shift");
  if (mods.meta) parts.push("Super");
  parts.push(key);
  return parts.join("+");
}

/** Returns the platform display form, or null when it isn't a valid shortcut. */
export function normaliseShortcutText(text: string, macos: boolean): string | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const mods: Mods = { ctrl: false, alt: false, shift: false, meta: false };
  const key: { value: string | null } = { value: null };
  if (trimmed.includes("+") || /\s/.test(trimmed)) {
    const tokens = trimmed.split(/[+\s]+/).filter((token) => token !== "");
    for (const token of tokens) {
      if (!takeToken(token, mods, key)) return null;
    }
  } else {
    let rest = "";
    for (const ch of trimmed) {
      if (ch === "⌃") mods.ctrl = true;
      else if (ch === "⌥") mods.alt = true;
      else if (ch === "⇧") mods.shift = true;
      else if (ch === "⌘") mods.meta = true;
      else if (ch !== "+" && ch !== " ") rest += ch;
    }
    if (!takeToken(rest, mods, key)) return null;
  }
  if (!key.value) return null;
  if (!mods.ctrl && !mods.alt && !mods.shift && !mods.meta) return null;
  return formatShortcut(mods, key.value, macos);
}

type KeyPress = {
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
};

/** The shortcut a key press makes, in the word form the backend accepts
 * (it replies with the platform display form), or null when the press isn't
 * a usable shortcut: it needs Ctrl, Alt or Cmd/Super plus a letter, digit or
 * F1 to F12. Uses the physical key, so Option doesn't turn T into a symbol. */
export function shortcutFromKeyPress(press: KeyPress): string | null {
  const match = /^(?:Key([A-Z])|Digit([0-9])|(F(?:1[0-2]|[1-9])))$/.exec(press.code);
  if (!match) return null;
  if (!press.ctrlKey && !press.altKey && !press.metaKey) return null;
  const key = match[1] ?? match[2] ?? match[3] ?? "";
  const parts: string[] = [];
  if (press.ctrlKey) parts.push("Ctrl");
  if (press.altKey) parts.push("Alt");
  if (press.shiftKey) parts.push("Shift");
  if (press.metaKey) parts.push("Meta");
  parts.push(key);
  return parts.join("+");
}
