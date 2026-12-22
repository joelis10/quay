import { describe, expect, it } from "vitest";
import { adfPlainText, docToAdf, docToAdfJson, localImagesInDoc } from "./convert";
import {
  docFromJson,
  docStateFromDoc,
  stripEmptyCodeBlocks,
  docStateFromJson,
  docFromPlainText,
  docFromAdf,
  documentText,
  emptyDoc,
  emptyDocState,
  plainTextFromDoc,
} from "./convert";
import { markTypes, nodeTypes, normaliseLinkInput, safeHref, schema } from "./schema";

describe("composer schema", () => {
  it("uses ADF node and mark names", () => {
    expect(Object.keys(schema.nodes).sort()).toEqual(
      [
        "blockquote",
        "bulletList",
        "codeBlock",
        "doc",
        "emoji",
        "hardBreak",
        "heading",
        "inlineCard",
        "listItem",
        "localImage",
        "orderedList",
        "paragraph",
        "rule",
        "text",
      ].sort(),
    );
    expect(Object.keys(schema.marks).sort()).toEqual(
      ["code", "em", "link", "strike", "strong", "underline"].sort(),
    );
    expect(Object.keys(nodeTypes)).toHaveLength(14);
    expect(Object.keys(markTypes)).toHaveLength(6);
  });

  it("allows only http(s) and mailto hrefs", () => {
    expect(safeHref("https://example.test/a b")).toBeNull();
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("ftp://example.test/file")).toBeNull();
    expect(safeHref("data:text/html,hi")).toBeNull();
    expect(safeHref("/relative")).toBeNull();
    expect(safeHref("http://localhost:4818/x")).toBe("http://localhost:4818/x");
    expect(safeHref("https://example.atlassian.net/browse/HAL-1")).toBe(
      "https://example.atlassian.net/browse/HAL-1",
    );
    expect(safeHref("mailto:alex@example.test")).toBe("mailto:alex@example.test");
    expect(safeHref("mailto:not-an-address")).toBeNull();
    expect(normaliseLinkInput("example.test/docs")).toBe("https://example.test/docs");
    expect(normaliseLinkInput("javascript:alert(1)")).toBeNull();
    expect(normaliseLinkInput("")).toBeNull();
  });
});

describe("ADF conversion", () => {
  it("converts every supported node and mark to ADF with version 1", () => {
    const doc = schema.node("doc", null, [
      schema.node("heading", { level: 2 }, [
        schema.text("Title", [markTypes.strong.create(), markTypes.link.create({ href: "https://example.test/x" })]),
      ]),
      schema.node("paragraph", null, [
        schema.text("plain ", [markTypes.em.create()]),
        schema.text("u", [markTypes.underline.create()]),
        schema.text("s", [markTypes.strike.create()]),
        schema.text("c", [markTypes.code.create()]),
        schema.node("hardBreak"),
        schema.node("emoji", { shortName: ":smile:", id: "1f604", text: "😄" }),
        schema.node("inlineCard", { url: "https://example.atlassian.net/browse/HAL-1" }),
      ]),
      schema.node("bulletList", null, [
        schema.node("listItem", null, [schema.node("paragraph", null, [schema.text("one")])]),
      ]),
      schema.node("orderedList", { order: 3 }, [
        schema.node("listItem", null, [schema.node("paragraph", null, [schema.text("three")])]),
      ]),
      schema.node("blockquote", null, [schema.node("paragraph", null, [schema.text("quoted")])]),
      schema.node("codeBlock", null, [schema.text("fn main() {}")]),
      schema.node("rule"),
    ]);
    const adf = docToAdf(doc);
    expect(adf.type).toBe("doc");
    expect(adf.version).toBe(1);
    expect(adf.content.map((node) => node.type)).toEqual([
      "heading",
      "paragraph",
      "bulletList",
      "orderedList",
      "blockquote",
      "codeBlock",
      "rule",
    ]);
    expect(adf.content[0]).toEqual({
      type: "heading",
      attrs: { level: 2 },
      content: [
        {
          type: "text",
          text: "Title",
          marks: [
            { type: "strong" },
            { type: "link", attrs: { href: "https://example.test/x" } },
          ],
        },
      ],
    });
    expect(adf.content[1]?.content).toEqual([
      { type: "text", text: "plain ", marks: [{ type: "em" }] },
      { type: "text", text: "u", marks: [{ type: "underline" }] },
      { type: "text", text: "s", marks: [{ type: "strike" }] },
      { type: "text", text: "c", marks: [{ type: "code" }] },
      { type: "hardBreak" },
      { type: "emoji", attrs: { shortName: ":smile:", id: "1f604", text: "😄" } },
      { type: "inlineCard", attrs: { url: "https://example.atlassian.net/browse/HAL-1" } },
    ]);
    expect(adf.content[3]?.attrs).toEqual({ order: 3 });
    expect(adf.content[5]).toEqual({ type: "codeBlock", content: [{ type: "text", text: "fn main() {}" }] });
    expect(adf.content[6]).toEqual({ type: "rule" });
    expect(JSON.parse(docToAdfJson(doc))).toEqual(adf);
  });

  it("keeps codeBlock language in ADF and restores it from ADF", () => {
    const doc = schema.node("doc", null, [
      schema.node("codeBlock", { language: "javascript" }, [schema.text("const x = 1;")]),
      schema.node("codeBlock", { language: null }, [schema.text("plain")]),
    ]);
    const adf = docToAdf(doc);
    expect(adf.content[0]).toEqual({
      type: "codeBlock",
      attrs: { language: "javascript" },
      content: [{ type: "text", text: "const x = 1;" }],
    });
    expect(adf.content[1]).toEqual({
      type: "codeBlock",
      content: [{ type: "text", text: "plain" }],
    });
    const restored = docFromAdf(adf);
    expect(restored.child(0).attrs.language).toBe("javascript");
    expect(restored.child(1).attrs.language).toBeNull();
  });

  it("drops empty code blocks from sends and keeps an otherwise empty document empty", () => {
    const withEmpty = schema.node("doc", null, [
      schema.node("paragraph", null, [schema.text("Hello")]),
      schema.node("codeBlock"),
      schema.node("blockquote", null, [schema.node("codeBlock")]),
      schema.node("codeBlock", { language: "python" }, [schema.text("print(1)")]),
    ]);
    const adf = docToAdf(withEmpty);
    expect(adf.content.map((node) => node.type)).toEqual(["paragraph", "codeBlock"]);
    expect(adf.content[1]).toEqual({
      type: "codeBlock",
      attrs: { language: "python" },
      content: [{ type: "text", text: "print(1)" }],
    });
    const onlyEmpty = schema.node("doc", null, [schema.node("codeBlock")]);
    const stripped = stripEmptyCodeBlocks(onlyEmpty);
    expect(stripped.childCount).toBe(1);
    expect(stripped.firstChild?.type.name).toBe("paragraph");
    expect(stripped.firstChild?.content.size).toBe(0);
    expect(documentText(stripped)).toBe("");
    expect(docToAdf(onlyEmpty).content).toEqual([{ type: "paragraph", content: [] }]);
  });

  it("gives quotes and code blocks the rendered ADF classes", () => {
    const quote = schema.node("blockquote", null, [
      schema.node("paragraph", null, [schema.text("quoted")]),
    ]);
    const code = schema.node("codeBlock", { language: "python" }, [schema.text("print(1)")]);
    const quoteDom = nodeTypes.blockquote.spec.toDOM?.(quote) as unknown as unknown[];
    expect(quoteDom[1]).toMatchObject({ class: "adf-quote" });
    const codeDom = nodeTypes.codeBlock.spec.toDOM?.(code) as unknown as unknown[];
    expect(codeDom[1]).toMatchObject({ class: "adf-code" });
  });

  it("keeps localImage attrs in the draft and emits placeholder or resolved mediaSingle ADF", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [schema.text("Before")]),
      nodeTypes.localImage.create({
        url: "blob:local-1",
        fileName: "shot.png",
        size: 1234,
        mime: "image/png",
        key: "img-1",
        width: 640,
        height: 480,
        widthPct: 50,
      }),
      schema.node("paragraph", null, [schema.text("After")]),
    ]);
    expect(localImagesInDoc(doc)).toEqual([
      {
        key: "img-1",
        fileName: "shot.png",
        size: 1234,
        mime: "image/png",
        url: "blob:local-1",
        width: 640,
        height: 480,
      },
    ]);
    const placeholder = docToAdf(doc);
    expect(placeholder.content[1]).toEqual({
      type: "mediaSingle",
      attrs: { layout: "align-start", width: 50, widthType: "percentage" },
      content: [
        {
          type: "media",
          attrs: {
            type: "file",
            id: "local-image:img-1",
            collection: "",
            alt: "shot.png",
            width: 640,
            height: 480,
          },
        },
      ],
    });
    const resolved = docToAdf(doc, () => ({ mediaId: "media-uuid", width: 300, height: 200 }));
    expect(resolved.content[1]).toEqual({
      type: "mediaSingle",
      attrs: { layout: "align-start", width: 50, widthType: "percentage" },
      content: [
        {
          type: "media",
          attrs: {
            type: "file",
            id: "media-uuid",
            collection: "",
            alt: "shot.png",
            width: 300,
            height: 200,
          },
        },
      ],
    });
  });

  it("drops unsafe links when serialising", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text("bad", [markTypes.link.create({ href: "javascript:alert(1)" })]),
      ]),
    ]);
    expect(docToAdf(doc).content[0]?.content).toEqual([{ type: "text", text: "bad" }]);
  });

  it("round-trips draft JSON and ADF documents", () => {
    const doc = docFromPlainText("Hello\nworld\n\nSecond");
    const state = docStateFromDoc(doc);
    expect(state.text).toBe("Hello\nworld\nSecond");
    expect(state.plainText).toBe("Hello\nworld\n\nSecond");
    expect(docStateFromJson(state.json).adfJson).toBe(state.adfJson);
    expect(docFromJson("not json").toJSON()).toEqual(emptyDoc().toJSON());
    expect(docFromJson(null).toJSON()).toEqual(emptyDoc().toJSON());
    const restored = docFromAdf(JSON.parse(state.adfJson));
    expect(docToAdf(restored)).toEqual(JSON.parse(state.adfJson));
    expect(emptyDocState().text).toBe("");
  });

  it("serialises drafts for Tidy with blank lines and dash list items", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text("First "),
        schema.text("bold", [markTypes.strong.create()]),
        schema.node("hardBreak"),
        schema.text("next line"),
      ]),
      schema.node("paragraph"),
      schema.node("bulletList", null, [
        schema.node("listItem", null, [
          schema.node("paragraph", null, [schema.text("one")]),
          schema.node("bulletList", null, [
            schema.node("listItem", null, [schema.node("paragraph", null, [schema.text("nested")])]),
          ]),
        ]),
        schema.node("listItem", null, [schema.node("paragraph", null, [schema.text("two")])]),
      ]),
      schema.node("paragraph", null, [
        schema.node("emoji", { shortName: ":smile:", id: "1f604", text: "😄" }),
        schema.text(" "),
        schema.node("inlineCard", { url: "https://example.atlassian.net/browse/HAL-1" }),
      ]),
    ]);
    expect(plainTextFromDoc(doc)).toBe(
      "First bold\nnext line\n\n- one\n- nested\n- two\n\n😄 https://example.atlassian.net/browse/HAL-1",
    );
    expect(documentText(doc)).toContain("😄");
    expect(documentText(doc)).toContain("https://example.atlassian.net/browse/HAL-1");
  });

  it("builds paragraphs from plain text for Tidy replacements", () => {
    const doc = docFromPlainText("First line\nsecond line\n\nNext paragraph\n\n\nLast");
    expect(doc.childCount).toBe(3);
    expect(doc.child(0).type).toBe(schema.nodes.paragraph);
    expect(docToAdf(doc).content[0]?.content?.map((node) => node.type)).toEqual([
      "text",
      "hardBreak",
      "text",
    ]);
    expect(docFromPlainText(" \n\n ").textContent).toBe("");
  });

  it("reads ADF plain text with depth and node limits instead of recursing forever", () => {
    expect(
      adfPlainText({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "Hello" }] }],
      }),
    ).toBe("Hello");
    let deep: Record<string, unknown> = { type: "text", text: "too deep" };
    for (let i = 0; i < 5000; i += 1) {
      deep = { type: "paragraph", content: [deep] };
    }
    expect(() => adfPlainText({ type: "doc", content: [deep] })).not.toThrow();
    expect(adfPlainText({ type: "doc", content: [deep] })).not.toContain("too deep");

    const wide = Array.from({ length: 20_001 }, () => ({ type: "text", text: "a" }));
    const text = adfPlainText({ type: "doc", content: [{ type: "paragraph", content: wide }] });
    expect(text.length).toBeGreaterThan(0);
    expect(text.length).toBeLessThan(10_001);
  });
});
