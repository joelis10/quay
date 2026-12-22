import { beforeAll, describe, expect, it } from "vitest";
import {
  attrsFor,
  attrsForVariant,
  COMPONENT_HEXCODES,
  loadEmojiCatalog,
  lookupShortcode,
  searchEmoji,
  searchPickerEmoji,
  variantFor,
  type EmojiCatalog,
} from "./emojiCatalog";

let catalog: EmojiCatalog;

beforeAll(async () => {
  catalog = await loadEmojiCatalog();
});

describe("emoji catalog", () => {
  it("finds emoji by shortcode prefix and synonyms", () => {
    const substance = [
      ["thumbs", "1f44d"],
      ["lol", "1f602"],
      ["laugh", "1f602"],
      ["party", "1f389"],
    ] as const;
    for (const [query, expected] of substance) {
      const results = searchEmoji(catalog, query, [], 8);
      expect(results.length, query).toBeGreaterThan(0);
      expect(results.length, query).toBeLessThanOrEqual(8);
      expect(results.map((result) => result.entry.id), query).toContain(expected);
    }
    expect(searchEmoji(catalog, "thumbs", [], 8)[0]?.entry.id).toBe("1f44d");
    const th = searchEmoji(catalog, "th", [], 8);
    expect(th.length).toBe(8);
  });

  it("ranks recently used emoji first and stores them by base id", () => {
    const results = searchEmoji(catalog, "laugh", ["1f602", "1f389"], 8);
    expect(results[0]?.entry.id).toBe("1f602");
    const picker = searchPickerEmoji(catalog, "smile", ["1f604"], 10);
    expect(picker[0]?.id).toBe("1f604");
  });

  it("excludes skin tone and hair component entries from picker data and search", () => {
    for (const entry of catalog.entries) {
      expect(COMPONENT_HEXCODES.has(entry.id), entry.id).toBe(false);
      expect(entry.group).not.toBe(2);
      expect(entry.shortcodes.some((name) => name.includes("skin_tone"))).toBe(false);
    }
    for (const hex of COMPONENT_HEXCODES) {
      expect(catalog.byId.has(hex), hex).toBe(false);
      expect(catalog.byShortcode.has(`skin_tone_${hex}`)).toBe(false);
    }
    const queries = [
      "light skin tone",
      "skin tone",
      "medium-dark skin tone",
      "red hair",
      "curly hair",
      "white hair",
      "bald",
      "hair",
      "component",
    ];
    for (const query of queries) {
      for (const result of searchEmoji(catalog, query, [], 50)) {
        expect(COMPONENT_HEXCODES.has(result.entry.id), `${query} -> ${result.entry.id}`).toBe(false);
      }
      for (const entry of searchPickerEmoji(catalog, query, [], 200)) {
        expect(COMPONENT_HEXCODES.has(entry.id), `${query} -> ${entry.id}`).toBe(false);
      }
    }
    for (const name of ["skin_tone", "skin-tone", "light_skin_tone", "red_hair", "curly_hair", "bald"]) {
      expect(lookupShortcode(catalog, name, 0), name).toBeNull();
    }
  });

  it("applies the default skin tone to supported emoji and leaves others alone", () => {
    const thumbs = lookupShortcode(catalog, "thumbsup", 0);
    expect(thumbs?.variant.id).toBe("1f44d");
    expect(thumbs?.variant.shortName).toBe(":thumbsup:");
    expect(thumbs?.variant.text).toBe("👍");
    const light = lookupShortcode(catalog, ":thumbsup:", 1);
    expect(light?.entry.id).toBe("1f44d");
    if (!light) throw new Error("missing light thumbs up");
    expect(attrsForVariant(light.variant)).toEqual({
      id: "1f44d-1f3fb",
      shortName: ":thumbsup_tone1:",
      text: "👍🏻",
    });
    const dark = lookupShortcode(catalog, "thumbsup", 5);
    if (!dark) throw new Error("missing dark thumbs up");
    expect(attrsFor(dark.entry, 5)).toEqual({
      id: "1f44d-1f3ff",
      shortName: ":thumbsup_tone5:",
      text: "👍🏿",
    });
    const explicit = lookupShortcode(catalog, "thumbsup_tone2", 0);
    expect(explicit?.variant.id).toBe("1f44d-1f3fc");
    expect(explicit?.variant.shortName).toBe(":thumbsup_tone2:");

    const smile = lookupShortcode(catalog, "smile", 3);
    expect(smile?.entry.variants).toEqual({});
    if (!smile) throw new Error("missing smile");
    expect(variantFor(smile.entry, 3).id).toBe(smile.entry.id);
    expect(attrsFor(smile.entry, 3)).toEqual({
      id: "1f604",
      shortName: ":smile:",
      text: "😄",
    });
  });
});
