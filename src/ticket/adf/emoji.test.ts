import { describe, expect, it } from "vitest";
import { emojiFor } from "./emoji";

describe("emojiFor", () => {
  it("uses the character Jira sends", () => {
    expect(emojiFor({ id: "1f642", shortName: ":slightly_smiling_face:", text: "🙂" })).toEqual({
      char: "🙂",
      label: ":slightly_smiling_face:",
    });
  });

  it("decodes hex ids when the text is missing or a shortcode", () => {
    expect(emojiFor({ id: "1f44d", shortName: ":thumbsup:" }).char).toBe("👍");
    expect(emojiFor({ id: "1f44d-1f3fb", shortName: ":thumbsup_tone1:", text: ":thumbsup_tone1:" }).char).toBe("👍🏻");
  });

  it("maps Atlassian's own emoji, as seen on a real site", () => {
    expect(
      emojiFor({ id: "atlassian-grin_squint", shortName: ":grin_squint:", text: ":grin_squint:" }).char,
    ).toBe("😆");
    expect(emojiFor({ id: "atlassian-check_mark", shortName: ":check_mark:" }).char).toBe("✅");
    expect(emojiFor({ id: "atlassian-light_bulb_on", shortName: ":light_bulb_on:" }).char).toBe("💡");
  });

  it("falls back to common shortcodes by name", () => {
    expect(emojiFor({ shortName: ":tada:" }).char).toBe("🎉");
    expect(emojiFor({ text: ":+1:" }).char).toBe("👍");
  });

  it("labels custom site emoji it can't show", () => {
    expect(emojiFor({ id: "3a1b9c2e-uuid", shortName: ":partyparrot:", text: ":partyparrot:" })).toEqual({
      char: null,
      label: "partyparrot",
    });
    expect(emojiFor({})).toEqual({ char: null, label: "emoji" });
  });

  it("ignores ids that aren't valid code points", () => {
    expect(emojiFor({ id: "ffffffff", shortName: ":odd:" }).char).toBeNull();
    expect(emojiFor({ id: "0001", shortName: ":odd:" }).char).toBeNull();
  });
});
