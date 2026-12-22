// Emoji data is loaded lazily with dynamic imports so it doesn't weigh on
// startup. Symbols, labels, keywords and joypixels/github shortcodes come from
// emojibase-data; component-only entries are left out.

export type EmojiTone = 1 | 2 | 3 | 4 | 5;

export type EmojiVariant = {
  tone: number;
  /** ADF `id`: lowercase hex code points, with a tone suffix when toned. */
  id: string;
  /** ADF `shortName` in Jira's joypixels form, e.g. ":thumbsup_tone1:". */
  shortName: string;
  /** All known shortcode aliases without colons, lowercase. */
  shortcodes: string[];
  /** The character to show and send. */
  text: string;
};

export type EmojiCatalogEntry = {
  /** Base emoji hex code, lowercase; recently used emoji are stored by this. */
  id: string;
  shortcodes: string[];
  label: string;
  tags: string[];
  group: number;
  order: number;
  base: EmojiVariant;
  variants: Partial<Record<EmojiTone, EmojiVariant>>;
};

export type EmojiCatalog = {
  entries: EmojiCatalogEntry[];
  byShortcode: Map<string, { entry: EmojiCatalogEntry; variant: EmojiVariant }>;
  byId: Map<string, EmojiCatalogEntry>;
  groups: { group: number; label: string }[];
};

export type EmojiAttrs = {
  shortName: string;
  id: string;
  text: string;
};

type RawSkin = {
  label?: string;
  hexcode: string;
  emoji: string;
  tone?: number;
};

type RawEmoji = {
  label: string;
  hexcode: string;
  tags?: string[];
  emoji: string;
  group?: number;
  order?: number;
  skins?: RawSkin[];
};

type ShortcodeValue = string | string[];
type ShortcodeMap = Record<string, ShortcodeValue>;

export const GROUP_LABELS: Record<number, string> = {
  0: "Smileys & emotion",
  1: "People & body",
  2: "Components",
  3: "Animals & nature",
  4: "Food & drink",
  5: "Travel & places",
  6: "Activities",
  7: "Objects",
  8: "Symbols",
  9: "Flags",
};

/** Standalone skin tone modifiers and hair components, never inserted alone. */
export const COMPONENT_HEXCODES = new Set([
  "1f3fb",
  "1f3fc",
  "1f3fd",
  "1f3fe",
  "1f3ff",
  "1f9b0",
  "1f9b1",
  "1f9b2",
  "1f9b3",
]);

function shortcodesIn(map: ShortcodeMap, hexcode: string): string[] {
  const value = map[hexcode.toUpperCase()];
  if (!value) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map((name) => name.toLowerCase()).filter((name) => name !== "");
}

function unique(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function shortNameOf(shortcode: string): string {
  return `:${shortcode}:`;
}

export function buildEmojiCatalog(
  data: readonly RawEmoji[],
  joypixels: ShortcodeMap,
  github: ShortcodeMap,
): EmojiCatalog {
  const entries: EmojiCatalogEntry[] = [];
  for (const raw of data) {
    const hex = raw.hexcode.toLowerCase();
    if (raw.group === 2 || raw.group === undefined || COMPONENT_HEXCODES.has(hex)) continue;
    const joy = shortcodesIn(joypixels, raw.hexcode);
    const gh = shortcodesIn(github, raw.hexcode);
    const shortcodes = unique([...joy, ...gh]);
    if (shortcodes.length === 0) continue;
    const canonical = shortcodes[0] ?? "";
    if (canonical === "") continue;
    const base: EmojiVariant = {
      tone: 0,
      id: hex,
      shortName: shortNameOf(canonical),
      shortcodes,
      text: raw.emoji,
    };
    const variants: Partial<Record<EmojiTone, EmojiVariant>> = {};
    for (const skin of raw.skins ?? []) {
      const tone = Number(skin.tone);
      if (!Number.isInteger(tone) || tone < 1 || tone > 5) continue;
      const skinHex = skin.hexcode.toLowerCase();
      const skinJoy = shortcodesIn(joypixels, skin.hexcode);
      const skinGh = shortcodesIn(github, skin.hexcode);
      const fallback = `${canonical}_tone${tone}`;
      const skinShortcodes = unique([...skinJoy, ...skinGh]);
      if (skinShortcodes.length === 0) skinShortcodes.push(fallback);
      variants[tone as EmojiTone] = {
        tone,
        id: skinHex,
        shortName: shortNameOf(skinShortcodes[0] ?? fallback),
        shortcodes: skinShortcodes,
        text: skin.emoji,
      };
    }
    entries.push({
      id: hex,
      shortcodes,
      label: raw.label,
      tags: (raw.tags ?? []).map((tag) => tag.toLowerCase()),
      group: raw.group,
      order: typeof raw.order === "number" ? raw.order : 0,
      base,
      variants,
    });
  }

  const byShortcode = new Map<string, { entry: EmojiCatalogEntry; variant: EmojiVariant }>();
  const byId = new Map<string, EmojiCatalogEntry>();
  for (const entry of entries) {
    byId.set(entry.id, entry);
    for (const name of entry.base.shortcodes) {
      if (!byShortcode.has(name)) byShortcode.set(name, { entry, variant: entry.base });
    }
    for (const variant of Object.values(entry.variants)) {
      if (!variant) continue;
      for (const name of variant.shortcodes) {
        if (!byShortcode.has(name)) byShortcode.set(name, { entry, variant });
      }
    }
  }

  const groupOrder = Object.keys(GROUP_LABELS)
    .map(Number)
    .filter((group) => group !== 2 && entries.some((entry) => entry.group === group))
    .sort((a, b) => a - b);
  const groups = groupOrder.map((group) => ({ group, label: GROUP_LABELS[group] ?? "Other" }));
  return { entries, byShortcode, byId, groups };
}

let catalogPromise: Promise<EmojiCatalog> | null = null;

export function loadEmojiCatalog(): Promise<EmojiCatalog> {
  catalogPromise ??= Promise.all([
    import("emojibase-data/en/data.json"),
    import("emojibase-data/en/shortcodes/joypixels.json"),
    import("emojibase-data/en/shortcodes/github.json"),
  ]).then(([dataModule, joyModule, githubModule]) => {
    const data = (dataModule.default ?? dataModule) as unknown as RawEmoji[];
    const joy = (joyModule.default ?? joyModule) as unknown as ShortcodeMap;
    const github = (githubModule.default ?? githubModule) as unknown as ShortcodeMap;
    return buildEmojiCatalog(data, joy, github);
  });
  return catalogPromise;
}

export function variantFor(entry: EmojiCatalogEntry, tone: number): EmojiVariant {
  if (tone >= 1 && tone <= 5) {
    const toned = entry.variants[tone as EmojiTone];
    if (toned) return toned;
  }
  return entry.base;
}

export function attrsFor(entry: EmojiCatalogEntry, tone: number): EmojiAttrs {
  const variant = variantFor(entry, tone);
  return { shortName: variant.shortName, id: variant.id, text: variant.text };
}

export function attrsForVariant(variant: EmojiVariant): EmojiAttrs {
  return { shortName: variant.shortName, id: variant.id, text: variant.text };
}

function stripColons(value: string): string {
  return value.trim().replace(/^:+|:+$/g, "").toLowerCase();
}

/** Resolves a typed shortcode, applying the default skin tone to base names. */
export function lookupShortcode(
  catalog: EmojiCatalog,
  rawName: string,
  tone: number,
): { entry: EmojiCatalogEntry; variant: EmojiVariant } | null {
  const name = stripColons(rawName);
  if (name === "") return null;
  const hit = catalog.byShortcode.get(name);
  if (!hit) return null;
  if (hit.variant.tone > 0) return hit;
  return { entry: hit.entry, variant: variantFor(hit.entry, tone) };
}

function labelWords(label: string): string[] {
  return label
    .toLowerCase()
    .split(/[^a-z0-9+]+/)
    .filter((word) => word !== "");
}

function matchRank(entry: EmojiCatalogEntry, query: string): number | null {
  if (entry.base.shortcodes.some((name) => name.startsWith(query))) return 0;
  const words = labelWords(entry.label);
  if (words.some((word) => word.startsWith(query))) return 1;
  if (entry.tags.some((tag) => tag.startsWith(query))) return 2;
  if (entry.base.shortcodes.some((name) => name.includes(query))) return 3;
  if (entry.label.toLowerCase().includes(query)) return 4;
  if (entry.tags.some((tag) => tag.includes(query))) return 5;
  return null;
}

export type EmojiSearchResult = {
  entry: EmojiCatalogEntry;
  rank: number;
};

export function searchEmoji(
  catalog: EmojiCatalog,
  query: string,
  recentIds: readonly string[],
  limit = 8,
): EmojiSearchResult[] {
  const needle = stripColons(query);
  if (needle === "") return [];
  const recent = new Map<string, number>();
  recentIds.forEach((id, index) => {
    const key = id.toLowerCase();
    if (!recent.has(key)) recent.set(key, index);
  });
  const matches: { entry: EmojiCatalogEntry; rank: number; recentIndex: number | null }[] = [];
  for (const entry of catalog.entries) {
    const rank = matchRank(entry, needle);
    if (rank === null) continue;
    matches.push({ entry, rank, recentIndex: recent.get(entry.id) ?? null });
  }
  matches.sort((a, b) => {
    if (a.recentIndex !== null || b.recentIndex !== null) {
      if (a.recentIndex === null) return 1;
      if (b.recentIndex === null) return -1;
      if (a.recentIndex !== b.recentIndex) return a.recentIndex - b.recentIndex;
    }
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.entry.order !== b.entry.order) return a.entry.order - b.entry.order;
    return a.entry.label.localeCompare(b.entry.label);
  });
  return matches.slice(0, limit).map(({ entry, rank }) => ({ entry, rank }));
}

/** Emoji for the picker's grid, grouped by category, with optional search filtering. */
export function searchPickerEmoji(
  catalog: EmojiCatalog,
  query: string,
  recentIds: readonly string[],
  limit = 120,
): EmojiCatalogEntry[] {
  if (stripColons(query) === "") return [];
  return searchEmoji(catalog, query, recentIds, limit).map((result) => result.entry);
}

export function recentEntries(
  catalog: EmojiCatalog,
  recentIds: readonly string[],
): EmojiCatalogEntry[] {
  const out: EmojiCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const rawId of recentIds) {
    const id = rawId.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    const entry = catalog.byId.get(id);
    if (entry) out.push(entry);
  }
  return out;
}

export function entriesByGroup(catalog: EmojiCatalog, group: number): EmojiCatalogEntry[] {
  return catalog.entries.filter((entry) => entry.group === group);
}
