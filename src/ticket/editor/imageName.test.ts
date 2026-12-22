import { describe, expect, it } from "vitest";
import { uniqueImageName } from "./RichTextEditor";
import { nodeTypes } from "./schema";

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function docWith(...names: string[]) {
  return nodeTypes.doc.create(
    null,
    names.length === 0
      ? [nodeTypes.paragraph.create()]
      : names.map((fileName, index) => nodeTypes.localImage.create({ fileName, key: `img-${index}` })),
  );
}

describe("uniqueImageName", () => {
  it("keeps a new name, and numbers repeats in the same draft", () => {
    expect(uniqueImageName("image.png", docWith())).toBe("image.png");
    expect(uniqueImageName("image.png", docWith("image.png"))).toBe("image-2.png");
    expect(uniqueImageName("Image.PNG", docWith("image.png", "image-2.png"))).toBe("Image-3.PNG");
  });

  it("replaces quotes, slashes and control characters, and names blank files", () => {
    expect(uniqueImageName('my "best"/shot\n.png', docWith())).toBe("my -best--shot-.png");
    expect(uniqueImageName("  ", docWith())).toBe("pasted-image");
    expect(uniqueImageName(".png", docWith())).toBe("pasted-image.png");
    expect(uniqueImageName("café 日本 ü.png", docWith())).toBe("café 日本 ü.png");
  });

  it("bounds long CJK names to 255 UTF-8 bytes on code point boundaries, keeping .png", () => {
    const raw = `${"日".repeat(90)}.png`;
    const result = uniqueImageName(raw, docWith());
    expect(byteLength(result)).toBeLessThanOrEqual(255);
    expect(result.endsWith(".png")).toBe(true);
    expect(result).toBe(`${"日".repeat(83)}.png`);
    expect(result).not.toContain("\ufffd");
    expect(hasLoneSurrogate(result)).toBe(false);
  });

  it("bounds emoji-heavy names without splitting surrogate pairs and keeps the extension on copies", () => {
    const raw = `${"😀".repeat(100)}.png`;
    const result = uniqueImageName(raw, docWith());
    expect(byteLength(result)).toBeLessThanOrEqual(255);
    expect(result.endsWith(".png")).toBe(true);
    expect(result).toBe(`${"😀".repeat(62)}.png`);
    expect(hasLoneSurrogate(result)).toBe(false);

    const duplicate = uniqueImageName(raw, docWith(result));
    expect(byteLength(duplicate)).toBeLessThanOrEqual(255);
    expect(duplicate.endsWith("-2.png")).toBe(true);
    expect(hasLoneSurrogate(duplicate)).toBe(false);
  });
});
