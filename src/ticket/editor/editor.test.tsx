import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AdfContext } from "../adf/context";
import { RichTextEditor } from "./RichTextEditor";
import type { Node as PMNode } from "prosemirror-model";
import { docStateFromDoc, docStateFromPlainText, type AdfDoc, type EditorDocState } from "./convert";
import { nodeTypes, schema } from "./schema";
import type { EmojiSkinTone } from "./skinTone";

const mocks = vi.hoisted(() => ({ openExternal: vi.fn() }));

vi.mock("../../bindings", () => ({
  commands: { openExternal: mocks.openExternal },
}));

const SITE = "https://example.atlassian.net";

type HarnessProps = {
  initial: string;
  initialDoc?: PMNode;
  onChange: (next: EditorDocState) => void;
  onEmojiUsed: (id: string) => void;
  onSend: () => void;
  readOnly: boolean;
  skinTone: EmojiSkinTone;
  recentEmoji: string[];
};

function Harness({
  initial,
  initialDoc,
  onChange,
  onEmojiUsed,
  onSend,
  readOnly,
  skinTone,
  recentEmoji,
}: HarnessProps) {
  const [docState, setDocState] = useState(() =>
    initialDoc ? docStateFromDoc(initialDoc) : docStateFromPlainText(initial),
  );
  return (
    <AdfContext.Provider
      value={{
        siteOrigin: SITE,
        openTicket: vi.fn(),
        spaceFor: (key) =>
          key === "HAL"
            ? {
                space: { id: "space-hal", key: "HAL", name: "Halden Logistics", avatarUrl: null },
                colour: "#e4572e",
                source: "logo",
                count: 3,
              }
            : undefined,
      }}
    >
      <RichTextEditor
        value={docState.json}
        onChange={(next) => {
          onChange(next);
          setDocState(next);
        }}
        onSend={onSend}
        readOnly={readOnly}
        placeholder="Write a reply"
        recentEmoji={recentEmoji}
        onEmojiUsed={onEmojiUsed}
        skinTone={skinTone}
        platform="macos"
      />
    </AdfContext.Provider>
  );
}

function setup(options: Partial<Omit<HarnessProps, "initial" | "onChange" | "onEmojiUsed" | "onSend">> & { initial?: string; initialDoc?: PMNode } = {}) {
  const latest = {
    current: options.initialDoc
      ? docStateFromDoc(options.initialDoc)
      : docStateFromPlainText(options.initial ?? ""),
  };
  const onEmojiUsed = vi.fn();
  const onSend = vi.fn();
  const props: HarnessProps = {
    initial: options.initial ?? "",
    initialDoc: options.initialDoc,
    onChange: (next) => {
      latest.current = next;
    },
    onEmojiUsed,
    onSend,
    readOnly: options.readOnly ?? false,
    skinTone: options.skinTone ?? 0,
    recentEmoji: options.recentEmoji ?? [],
  };
  const utils = render(<Harness {...props} />);
  const editor = () => screen.getByRole("textbox", { name: "Message" });
  const paste = (text: string, html = "") => {
    fireEvent.paste(editor(), {
      clipboardData: {
        getData: (type: string) => {
          if (type === "text/html") return html;
          if (type === "text/plain") return text;
          return "";
        },
      },
    });
  };
  const adf = () => JSON.parse(latest.current.adfJson) as AdfDoc;
  const text = () => {
    const out: string[] = [];
    const walk = (nodes: AdfDoc["content"] | undefined) => {
      for (const node of nodes ?? []) {
        if (node.type === "text" && node.text) out.push(node.text);
        else if (node.type === "hardBreak") out.push("\n");
        else if (node.type === "emoji" && typeof node.attrs?.text === "string") out.push(node.attrs.text);
        else if (node.type === "inlineCard" && typeof node.attrs?.url === "string") out.push(node.attrs.url);
        walk(node.content);
      }
    };
    walk(adf().content);
    return out.join("");
  };
  return {
    ...utils,
    editor,
    paste,
    adf,
    text,
    latest,
    onEmojiUsed,
    onSend,
    setReadOnly: (readOnly: boolean) => utils.rerender(<Harness {...props} readOnly={readOnly} />),
  };
}

beforeEach(() => {
  mocks.openExternal.mockReset();
  mocks.openExternal.mockResolvedValue({ status: "ok", data: null });
});

describe("rich text editor", () => {
  it("is an accessible multiline textbox with a placeholder", () => {
    const { editor } = setup();
    const input = editor();
    expect(input.getAttribute("role")).toBe("textbox");
    expect(input.getAttribute("aria-multiline")).toBe("true");
    expect(input.getAttribute("contenteditable")).toBe("true");
    expect(screen.getByText("Write a reply")).toBeTruthy();
  });

  it("pastes plain text keeping paragraphs and line breaks", async () => {
    const { editor, paste, latest, text } = setup();
    paste("First line\nsecond line\n\nNext paragraph");
    await waitFor(() => expect(latest.current.text).not.toBe(""));
    expect(text()).toBe("First line\nsecond lineNext paragraph");
    expect(latest.current.plainText).toBe("First line\nsecond line\n\nNext paragraph");
    expect(screen.queryByText("Write a reply")).toBeNull();
    const first = latest.current.adfJson;
    expect(JSON.parse(first)).toMatchObject({
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "First line" },
            { type: "hardBreak" },
            { type: "text", text: "second line" },
          ],
        },
        { type: "paragraph", content: [{ type: "text", text: "Next paragraph" }] },
      ],
    });
    expect(editor()).toBeTruthy();
  });

  it("keeps every pasted line inside a code block, blank lines and indentation included", async () => {
    const code = "function demo() {\r\n  const a = 1;\r\n\r\n\n  return a;\r\n}\n";
    const { paste, latest, adf, editor } = setup({
      initialDoc: schema.node("doc", null, [nodeTypes.codeBlock.create({ language: "javascript" })]),
    });
    editor().focus();
    // An editor's clipboard carries HTML too; inside a code block only the text counts.
    paste(code, "<div><span>function demo() {</span></div><div><br></div>");
    await waitFor(() => expect(latest.current.text).not.toBe(""));
    const content = adf().content;
    expect(content).toHaveLength(1);
    expect(content[0]).toMatchObject({
      type: "codeBlock",
      attrs: { language: "javascript" },
      content: [{ type: "text", text: "function demo() {\n  const a = 1;\n\n\n  return a;\n}\n" }],
    });
  });

  it("keeps pasted lines inside a quote and a list item", async () => {
    for (const initialDoc of [
      schema.node("doc", null, [nodeTypes.blockquote.create(null, [nodeTypes.paragraph.create()])]),
      schema.node("doc", null, [
        nodeTypes.bulletList.create(null, [nodeTypes.listItem.create(null, [nodeTypes.paragraph.create()])]),
      ]),
    ]) {
      const { paste, latest, adf, editor, unmount } = setup({ initialDoc });
      editor().focus();
      paste("one\ntwo\n\nthree");
      await waitFor(() => expect(latest.current.text).not.toBe(""));
      const content = adf().content;
      expect(content).toHaveLength(1);
      expect(JSON.stringify(content[0])).toContain('"three"');
      unmount();
    }
  });

  it("cleans pasted HTML down to supported nodes and safe links", async () => {
    const { paste, latest, text } = setup();
    paste(
      "",
      '<p>Hello <b>bold</b> <a href="javascript:alert(1)">bad</a> <a href="https://example.test/x">good</a></p>' +
        '<script>alert(1)</script><p><s>gone</s> <u>under</u> <em>soft</em></p>',
    );
    await waitFor(() => expect(latest.current.text).not.toBe(""));
    expect(text()).toContain("Hello bold bad good");
    expect(text()).toContain("gone under soft");
    expect(latest.current.plainText).not.toContain("alert(1)");
    const doc = JSON.parse(latest.current.adfJson) as AdfDoc;
    const marks = JSON.stringify(doc);
    expect(marks).toContain('"type":"strong"');
    expect(marks).toContain('"type":"strike"');
    expect(marks).toContain('"type":"underline"');
    expect(marks).toContain('"type":"em"');
    expect(marks).toContain('"href":"https://example.test/x"');
    expect(marks).not.toContain("javascript:");
    expect(marks).not.toContain("script");
  });

  it("links a pasted URL over the selected text and inserts a URL at the cursor as a link", async () => {
    const { editor, paste, latest } = setup({ initial: "Runbook" });
    fireEvent.keyDown(editor(), { key: "a", metaKey: true });
    paste("https://example.test/runbook");
    await waitFor(() => expect(latest.current.adfJson).toContain("https://example.test/runbook"));
    expect(JSON.parse(latest.current.adfJson)).toMatchObject({
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "Runbook",
              marks: [{ type: "link", attrs: { href: "https://example.test/runbook" } }],
            },
          ],
        },
      ],
    });

    cleanup();
    const second = setup();
    second.paste("https://example.test/help");
    await waitFor(() => expect(second.latest.current.text).not.toBe(""));
    expect(JSON.parse(second.latest.current.adfJson)).toMatchObject({
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "https://example.test/help",
              marks: [{ type: "link", attrs: { href: "https://example.test/help" } }],
            },
          ],
        },
      ],
    });
  });

  it("pastes a same-site ticket URL as an inline card shown with the ticket card", async () => {
    const { paste, latest, adf } = setup();
    paste("https://example.atlassian.net/browse/HAL-1");
    await waitFor(() => expect(adf().content[0]?.content?.[0]?.type).toBe("inlineCard"));
    expect(adf().content[0]?.content?.[0]?.attrs).toEqual({
      url: "https://example.atlassian.net/browse/HAL-1",
    });
    const card = await screen.findByRole("button", { name: "Open HAL-1" });
    expect(card.textContent).toContain("HAL-1");
    expect(latest.current.text).toBe("https://example.atlassian.net/browse/HAL-1");
  });

  it("shows the floating formatting bar over a selection and applies marks", async () => {
    const { editor, paste, latest } = setup({ initial: "hello" });
    expect(screen.queryByRole("toolbar", { name: "Formatting" })).toBeNull();
    fireEvent.keyDown(editor(), { key: "a", metaKey: true });
    const bar = await screen.findByRole("toolbar", { name: "Formatting" });
    expect(within(bar).getByRole("button", { name: "Bold" })).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Italic" })).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Strikethrough" })).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Code" })).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Link" })).toBeTruthy();

    fireEvent.click(within(bar).getByRole("button", { name: "Bold" }));
    await waitFor(() => expect(latest.current.adfJson).toContain('"type":"strong"'));
    expect(within(bar).getByRole("button", { name: "Bold" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.keyDown(editor(), { key: "S", metaKey: true, shiftKey: true });
    await waitFor(() => expect(latest.current.adfJson).toContain('"type":"strike"'));
    fireEvent.keyDown(editor(), { key: "i", metaKey: true });
    await waitFor(() => expect(latest.current.adfJson).toContain('"type":"em"'));

    fireEvent.keyDown(editor(), { key: "1", metaKey: true, altKey: true });
    await waitFor(() => expect(latest.current.adfJson).toContain('"type":"heading"'));
    fireEvent.keyDown(editor(), { key: "0", metaKey: true, altKey: true });
    await waitFor(() => expect(latest.current.adfJson).not.toContain('"type":"heading"'));

    fireEvent.keyDown(editor(), { key: "8", metaKey: true, shiftKey: true });
    await waitFor(() => expect(latest.current.adfJson).toContain('"type":"bulletList"'));
    fireEvent.keyDown(editor(), { key: "\\", metaKey: true });
    await waitFor(() => expect(latest.current.adfJson).not.toContain('"type":"strong"'));
    paste("ignored");
  });

  it("opens the link popover, validates, applies and removes links", async () => {
    const { editor, latest } = setup({ initial: "Docs" });
    fireEvent.keyDown(editor(), { key: "a", metaKey: true });
    fireEvent.keyDown(editor(), { key: "k", metaKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Link" });
    const url = within(dialog).getByLabelText("URL");
    fireEvent.change(url, { target: { value: "javascript:alert(1)" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    expect(within(dialog).getByRole("alert").textContent).toBe("Enter an http(s) or mailto link");
    expect(latest.current.adfJson).not.toContain("javascript");

    fireEvent.change(url, { target: { value: "example.test/docs" } });
    fireEvent.change(within(dialog).getByLabelText("Text"), { target: { value: "Docs" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    expect(screen.queryByRole("dialog", { name: "Link" })).toBeNull();
    await waitFor(() =>
      expect(JSON.parse(latest.current.adfJson)).toMatchObject({
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "Docs",
                marks: [{ type: "link", attrs: { href: "https://example.test/docs" } }],
              },
            ],
          },
        ],
      }),
    );

    fireEvent.keyDown(editor(), { key: "k", metaKey: true });
    const editing = await screen.findByRole("dialog", { name: "Link" });
    expect((within(editing).getByLabelText("URL") as HTMLInputElement).value).toBe(
      "https://example.test/docs",
    );
    fireEvent.click(within(editing).getByRole("button", { name: "Remove link" }));
    await waitFor(() => expect(latest.current.adfJson).not.toContain('"type":"link"'));
    expect(JSON.parse(latest.current.adfJson)).toMatchObject({
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Docs" }] },
      ],
    });
  });

  it("sends with Meta+Enter and Ctrl+Enter, not plain Enter", () => {
    const { editor, onSend } = setup({ initial: "Hello" });
    fireEvent.keyDown(editor(), { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(editor(), { key: "Enter", metaKey: true });
    expect(onSend).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(editor(), { key: "Enter", ctrlKey: true });
    expect(onSend).toHaveBeenCalledTimes(2);
  });

  it("goes read-only while busy", async () => {
    const { editor, paste, latest, setReadOnly } = setup({ initial: "Keep me" });
    setReadOnly(true);
    await waitFor(() => expect(editor().getAttribute("aria-readonly")).toBe("true"));
    const before = latest.current.plainText;
    paste(" more");
    expect(latest.current.plainText).toBe(before);
    setReadOnly(false);
    await waitFor(() => expect(editor().getAttribute("aria-readonly")).toBe("false"));
    paste(" more");
    await waitFor(() => expect(latest.current.plainText).not.toBe(before));
  });

  it("shows emoji typeahead with synonyms, keyboard picking and the default skin tone", async () => {
    const { editor, paste, latest, onEmojiUsed, adf } = setup({ skinTone: 1 });
    paste(":thumbs");
    const listbox = await screen.findByRole("listbox", { name: "Emoji suggestions" }, { timeout: 4000 });
    const options = within(listbox).getAllByRole("option");
    expect(options.length).toBeGreaterThan(0);
    expect(options.length).toBeLessThanOrEqual(8);
    expect(options[0]?.textContent).toContain(":thumbsup_tone1:");
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(editor(), { key: "ArrowDown" });
    expect(options[1]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(editor(), { key: "ArrowUp" });
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(editor(), { key: "Enter" });
    await waitFor(() => expect(adf().content[0]?.content?.[0]?.type).toBe("emoji"));
    expect(adf().content[0]?.content?.[0]?.attrs).toEqual({
      shortName: ":thumbsup_tone1:",
      id: "1f44d-1f3fb",
      text: "👍🏻",
    });
    expect(onEmojiUsed).toHaveBeenCalledWith("1f44d");
    expect(screen.queryByRole("listbox", { name: "Emoji suggestions" })).toBeNull();
    expect(latest.current.text).toBe("👍🏻");
  });

  it("closes the emoji typeahead with Escape and converts a complete shortcode", async () => {
    const closed = setup();
    closed.paste(":lol");
    await screen.findByRole("listbox", { name: "Emoji suggestions" }, { timeout: 4000 });
    fireEvent.keyDown(closed.editor(), { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "Emoji suggestions" })).toBeNull();
    expect(closed.latest.current.plainText).toBe(":lol");

    cleanup();
    const complete = setup({ skinTone: 0 });
    complete.paste(":smile:");
    await waitFor(() => expect(complete.adf().content[0]?.content?.[0]?.type).toBe("emoji"), {
      timeout: 4000,
    });
    expect(complete.adf().content[0]?.content?.[0]?.attrs).toEqual({
      shortName: ":smile:",
      id: "1f604",
      text: "😄",
    });
    expect(complete.onEmojiUsed).toHaveBeenCalledWith("1f604");
  });

  it("shows the placeholder only for exactly one empty paragraph", () => {
    setup();
    expect(screen.getByText("Write a reply")).toBeTruthy();

    cleanup();
    const list = setup({
      initialDoc: schema.node("doc", null, [
        nodeTypes.orderedList.create(null, [
          nodeTypes.listItem.create(null, [nodeTypes.paragraph.create()]),
        ]),
      ]),
    });
    expect(list.editor().querySelector("ol li p")).not.toBeNull();
    expect(screen.queryByText("Write a reply")).toBeNull();

    cleanup();
    const code = setup({
      initialDoc: schema.node("doc", null, [nodeTypes.codeBlock.create()]),
    });
    expect(code.editor().querySelector(".composer-code-block")).not.toBeNull();
    expect(screen.queryByText("Write a reply")).toBeNull();

    cleanup();
    const two = setup({
      initialDoc: schema.node("doc", null, [
        nodeTypes.paragraph.create(),
        nodeTypes.paragraph.create(),
      ]),
    });
    expect(screen.queryByText("Write a reply")).toBeNull();
    expect(two.editor()).toBeTruthy();
  });

  it("gives quotes and code blocks ADF classes and a language selector in the code block NodeView", async () => {
    const { editor, paste, adf } = setup({
      initialDoc: schema.node("doc", null, [
        nodeTypes.blockquote.create(null, [
          nodeTypes.paragraph.create(null, [schema.text("quoted")]),
        ]),
        nodeTypes.codeBlock.create({ language: "javascript" }, [schema.text("const x = 1;")]),
      ]),
    });
    expect(editor().querySelector("blockquote.adf-quote")).not.toBeNull();
    const block = editor().querySelector(".composer-code-block") as HTMLElement;
    const textarea = block.querySelector("pre.adf-code") as HTMLElement;
    const select = block.querySelector("select.composer-code-lang") as HTMLSelectElement;
    expect(textarea).not.toBeNull();
    expect(select).not.toBeNull();
    expect(textarea.contains(select)).toBe(false);
    expect(select.contentEditable).toBe("false");
    expect(select.value).toBe("javascript");
    expect(Array.from(select.options).map((option) => option.value)).toEqual(
      expect.arrayContaining(["text", "javascript", "typescript", "python", "shell", "sql"]),
    );
    expect(Array.from(select.options).find((option) => option.value === "text")?.label).toBe(
      "Plain text",
    );
    expect(select.textContent).toBe("");
    expect(editor().textContent).toBe("quotedconst x = 1;");
    expect(editor().textContent).not.toContain("Plain text");
    expect(
      (editor().querySelector(".composer-code-tools") as HTMLElement | null)?.contentEditable,
    ).toBe("false");
    expect(adf().content[1]?.type).toBe("codeBlock");
    expect(adf().content[1]?.attrs).toEqual({ language: "javascript" });

    select.focus();
    expect(document.activeElement).toBe(select);
    fireEvent.change(select, { target: { value: "python" } });
    await waitFor(() => expect(adf().content[1]?.attrs).toEqual({ language: "python" }));
    // A choice returns focus to the editor at the end of the code block.
    expect(document.activeElement).toBe(editor());
    paste(" more");
    await waitFor(() => expect(adf().content[1]?.content?.[0]?.text).toBe("const x = 1; more"));
    expect(select.value).toBe("python");
    expect(adf().content[1]?.attrs).toEqual({ language: "python" });
    expect(JSON.stringify(adf())).not.toContain("Plain text");
    expect(select.closest("pre")).toBeNull();

    // Undo, redo and Mod-y while the select itself has focus.
    select.focus();
    fireEvent.keyDown(select, { key: "z", metaKey: true });
    await waitFor(() => expect(adf().content[1]?.content?.[0]?.text).toBe("const x = 1;"));
    const plainKey = new KeyboardEvent("keydown", { key: "p", bubbles: true, cancelable: true });
    select.dispatchEvent(plainKey);
    expect(plainKey.defaultPrevented).toBe(false);
    fireEvent.change(select, { target: { value: "javascript" } });
    await waitFor(() => {
      expect(adf().content[1]?.attrs).toEqual({ language: "javascript" });
      expect(document.activeElement).toBe(editor());
    });
    select.focus();
    fireEvent.change(select, { target: { value: "python" } });
    await waitFor(() => expect(adf().content[1]?.attrs).toEqual({ language: "python" }));
    select.focus();
    fireEvent.keyDown(select, { key: "z", metaKey: true });
    await waitFor(() => expect(adf().content[1]?.attrs).toEqual({ language: "javascript" }));
    fireEvent.keyDown(select, { key: "z", metaKey: true, shiftKey: true });
    await waitFor(() => expect(adf().content[1]?.attrs).toEqual({ language: "python" }));
    fireEvent.keyDown(select, { key: "z", metaKey: true });
    await waitFor(() => expect(adf().content[1]?.attrs).toEqual({ language: "javascript" }));
    fireEvent.keyDown(select, { key: "y", ctrlKey: true });
    await waitFor(() => expect(adf().content[1]?.attrs).toEqual({ language: "python" }));
  });

  it("removes an empty first code block with Backspace so typing and the placeholder work again", async () => {
    const { editor, paste, latest } = setup({
      initialDoc: schema.node("doc", null, [nodeTypes.codeBlock.create()]),
    });
    expect(screen.queryByText("Write a reply")).toBeNull();
    editor().focus();
    fireEvent.keyDown(editor(), { key: "Backspace" });
    await waitFor(() => expect(editor().querySelector(".composer-code-block")).toBeNull());
    expect(editor().querySelector("p")).not.toBeNull();
    expect(screen.getByText("Write a reply")).toBeTruthy();
    paste("hello");
    await waitFor(() => expect(latest.current.plainText).toBe("hello"));
  });

  it("ArrowDown and ArrowRight at the end of the last code block add a paragraph via real key events", async () => {
    for (const key of ["ArrowDown", "ArrowRight"] as const) {
      cleanup();
      const view = setup({
        initialDoc: schema.node("doc", null, [nodeTypes.codeBlock.create()]),
      });
      view.paste("xy");
      await waitFor(() => expect(view.latest.current.plainText).toBe("xy"));
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      view.editor().dispatchEvent(event);
      await waitFor(() => {
        const content = view.adf().content;
        expect(content.map((node) => node.type)).toEqual(["codeBlock", "paragraph"]);
      });
      expect(event.defaultPrevented).toBe(true);
      view.paste("after");
      await waitFor(() => {
        const content = view.adf().content;
        expect(content[0]?.type).toBe("codeBlock");
        expect(content[0]?.content?.[0]?.text).toBe("xy");
        expect(content[1]?.type).toBe("paragraph");
        expect(content[1]?.content?.[0]?.text).toBe("after");
      });
    }

    // Not the last block: no new paragraph is added.
    for (const key of ["ArrowDown", "ArrowRight"] as const) {
      cleanup();
      const view = setup({
        initialDoc: schema.node("doc", null, [
          nodeTypes.codeBlock.create(),
          nodeTypes.paragraph.create(null, [schema.text("after")]),
        ]),
      });
      view.paste("xy");
      await waitFor(() => expect(view.adf().content[0]?.content?.[0]?.text).toBe("xy"));
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      view.editor().dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(view.adf().content.map((node) => node.type)).toEqual(["codeBlock", "paragraph"]);
    }

    // Cursor not at the end: no new paragraph is added.
    for (const key of ["ArrowDown", "ArrowRight"] as const) {
      cleanup();
      const view = setup({
        initialDoc: schema.node("doc", null, [
          nodeTypes.codeBlock.create(null, [schema.text("xy")]),
        ]),
      });
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      view.editor().dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(view.adf().content.map((node) => node.type)).toEqual(["codeBlock"]);
    }
  });

});

describe("editor upkeep changes", () => {
  it("reports an image width re-fitted by the editor as not the user's edit", async () => {
    const image = nodeTypes.localImage.create({
      url: "blob:mock-refit",
      fileName: "tiny.png",
      size: 10,
      mime: "image/png",
      key: "img-refit",
      width: 1,
      height: 1,
      // Wider than a 1px image may be shown, so the editor re-fits it.
      widthPct: 60,
    });
    const doc = schema.node("doc", null, [image, schema.node("paragraph")]);
    const changes: [EditorDocState, boolean][] = [];
    render(
      <RichTextEditor
        value={docStateFromDoc(doc).json}
        onChange={(next, byUser) => {
          changes.push([next, byUser]);
        }}
        onSend={vi.fn()}
        placeholder="Write a reply"
        recentEmoji={[]}
        onEmojiUsed={vi.fn()}
        skinTone={0}
        platform="macos"
      />,
    );
    await waitFor(() => expect(changes.length).toBeGreaterThan(0));
    expect(changes.every(([, byUser]) => byUser === false)).toBe(true);
    expect(changes.at(-1)?.[0].json).not.toContain('"widthPct":60');
  });
});
