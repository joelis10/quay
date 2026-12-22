import { describe, expect, it } from "vitest";
import { history, redo, undo } from "prosemirror-history";
import { AllSelection, EditorState, Selection, TextSelection, type Command, type EditorState as State, type Plugin } from "prosemirror-state";
import type { MarkType, Node as PMNode } from "prosemirror-model";
import {
  autoLinkPlugin,
  backspaceWithAutoformat,
  canToggleCodeBlock,
  clearFormatting,
  codeFenceLanguage,
  enterParagraph,
  headingCommand,
  indentList,
  insertHardBreak,
  markdownInputRules,
  outdentList,
  redoHistory,
  setNormalText,
  toggleBlockquote,
  toggleBold,
  toggleBulletList,
  toggleCode,
  toggleCodeBlock,
  toggleItalic,
  toggleOrderedList,
  toggleStrike,
  toggleUnderline,
  undoWithAutoformat,
} from "./commands";
import { docToAdf } from "./convert";
import { markTypes, nodeTypes, schema } from "./schema";

function basePlugins(): Plugin[] {
  return [history(), markdownInputRules(), autoLinkPlugin()];
}

function stateWith(plugins = basePlugins()): State {
  return EditorState.create({ schema, plugins });
}

function stateWithDoc(doc: PMNode, plugins = basePlugins()): State {
  const base = EditorState.create({ schema, doc, plugins });
  const start = Selection.atStart(base.doc);
  return base.apply(base.tr.setSelection(start));
}

function stateWithDocAndSelection(
  doc: PMNode,
  pos: number,
  plugins = basePlugins(),
): State {
  const base = EditorState.create({ schema, doc, plugins });
  return base.apply(base.tr.setSelection(TextSelection.create(base.doc, pos)));
}

function run(state: State, command: Command): { state: State; handled: boolean } {
  let next = state;
  const handled = command(
    state,
    (tr) => {
      next = state.apply(tr);
    },
    {} as never,
  );
  return { state: next, handled };
}

function typeText(state: State, text: string): State {
  let current = state;
  const rulesPlugin = current.plugins.find((plugin) => plugin.spec.isInputRules);
  for (const char of text) {
    const { from, to } = current.selection;
    if (rulesPlugin?.props.handleTextInput) {
      const dispatched: { next: State | null } = { next: null };
      const fakeView = {
        state: current,
        composing: false,
        dispatch(tr: Parameters<typeof current.apply>[0]) {
          dispatched.next = current.apply(tr);
        },
      };
      const handled = rulesPlugin.props.handleTextInput.call(
        rulesPlugin,
        fakeView as never,
        from,
        to,
        char,
        () => current.tr,
      );
      if (handled && dispatched.next) {
        current = dispatched.next;
        continue;
      }
    }
    const tr = current.tr.insertText(char, from, to);
    current = current.apply(tr);
  }
  return current;
}

function typeInParagraph(state: State, text: string): State {
  const selection = TextSelection.create(state.doc, 1);
  return typeText(state.apply(state.tr.setSelection(selection)), text);
}

function hasMark(doc: PMNode, markType: MarkType): boolean {
  let found = false;
  doc.descendants((node) => {
    if (node.isText && node.marks.some((mark) => mark.type === markType)) found = true;
  });
  return found;
}

function textOf(doc: PMNode): string {
  return doc.textContent;
}

describe("formatting commands", () => {
  it("keeps applying a shortcut's format to every character typed after it", () => {
    for (const [command, markType] of [
      [toggleBold, markTypes.strong],
      [toggleItalic, markTypes.em],
      [toggleUnderline, markTypes.underline],
      [toggleStrike, markTypes.strike],
      [toggleCode, markTypes.code],
    ] as const) {
      const start = typeInParagraph(stateWith(), "a ");
      const typed = typeText(run(start, command).state, "word");
      let formatted = "";
      typed.doc.descendants((node) => {
        if (node.isText && node.marks.some((mark) => mark.type === markType)) formatted += node.text;
      });
      expect(formatted).toBe("word");
    }
  });

  it("does not stretch a link to text typed after it", () => {
    const linked = run(
      typeInParagraph(stateWith(), "x"),
      (state, dispatch) => {
        dispatch?.(state.tr.addMark(1, 2, markTypes.link.create({ href: "https://example.com" })));
        return true;
      },
    ).state;
    const after = typeText(linked, "yz");
    let inLink = "";
    after.doc.descendants((node) => {
      if (node.isText && node.marks.some((mark) => mark.type === markTypes.link)) inLink += node.text;
    });
    expect(inLink).toBe("x");
  });

  it("toggles inline marks", () => {
    const state = typeInParagraph(stateWith(), "hello");
    const selected = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, 1, 6)),
    );
    const pairs: [Command, MarkType][] = [
      [toggleBold, markTypes.strong],
      [toggleItalic, markTypes.em],
      [toggleUnderline, markTypes.underline],
      [toggleStrike, markTypes.strike],
      [toggleCode, markTypes.code],
    ];
    for (const [command, type] of pairs) {
      const on = run(selected, command);
      expect(on.handled).toBe(true);
      expect(hasMark(on.state.doc, type)).toBe(true);
      const off = run(on.state, command);
      expect(hasMark(off.state.doc, type)).toBe(false);
    }
  });

  it("toggles headings 1 to 6 and back to normal text", () => {
    const state = typeInParagraph(stateWith(), "Title");
    for (let level = 1; level <= 6; level += 1) {
      const on = run(state, headingCommand(level));
      expect(on.handled).toBe(true);
      expect(on.state.doc.firstChild?.type).toBe(nodeTypes.heading);
      expect(on.state.doc.firstChild?.attrs.level).toBe(level);
      const off = run(on.state, headingCommand(level));
      expect(off.state.doc.firstChild?.type).toBe(nodeTypes.paragraph);
    }
    const heading = run(state, headingCommand(2)).state;
    const normal = run(heading, setNormalText);
    expect(normal.state.doc.firstChild?.type).toBe(nodeTypes.paragraph);
  });

  it("toggles lists and quotes, and clears formatting", () => {
    const state = run(typeInParagraph(stateWith(), "item"), toggleBold).state;
    const selected = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1, 5)));
    const ordered = run(selected, toggleOrderedList);
    expect(ordered.state.doc.firstChild?.type).toBe(nodeTypes.orderedList);
    const bullet = run(selected, toggleBulletList);
    expect(bullet.state.doc.firstChild?.type).toBe(nodeTypes.bulletList);
    const quoted = run(selected, toggleBlockquote);
    expect(quoted.state.doc.firstChild?.type).toBe(nodeTypes.blockquote);
    const unwrappedBullet = run(bullet.state, toggleBulletList);
    expect(unwrappedBullet.state.doc.firstChild?.type).toBe(nodeTypes.paragraph);
    const unwrappedOrdered = run(ordered.state, toggleOrderedList);
    expect(unwrappedOrdered.state.doc.firstChild?.type).toBe(nodeTypes.paragraph);
    const unwrappedQuote = run(quoted.state, toggleBlockquote);
    expect(unwrappedQuote.state.doc.firstChild?.type).toBe(nodeTypes.paragraph);
    const allSelected = selected.apply(selected.tr.setSelection(new AllSelection(selected.doc)));
    const allBullet = run(allSelected, toggleBulletList);
    expect(allBullet.state.doc.firstChild?.type).toBe(nodeTypes.bulletList);
    const allBulletOff = run(allBullet.state, toggleBulletList);
    expect(allBulletOff.state.doc.firstChild?.type).toBe(nodeTypes.paragraph);

    const heading = run(selected, headingCommand(1)).state;
    const cleared = run(heading, clearFormatting);
    expect(cleared.state.doc.firstChild?.type).toBe(nodeTypes.paragraph);
    expect(hasMark(cleared.state.doc, markTypes.strong)).toBe(false);
  });
});

describe("markdown input rules", () => {
  it.each([
    ["**bold**", "bold", markTypes.strong],
    ["*italic*", "italic", markTypes.em],
    ["_italic_", "italic", markTypes.em],
    ["`code`", "code", markTypes.code],
    ["~~gone~~", "gone", markTypes.strike],
  ])("formats %s", (typed, expected, mark) => {
    const state = typeInParagraph(stateWith(), typed);
    expect(textOf(state.doc)).toBe(expected);
    expect(hasMark(state.doc, mark)).toBe(true);
    expect(state.doc.firstChild?.childCount).toBe(1);
  });

  it("ends the mark after its closing delimiter so following text stays plain", () => {
    const state = typeInParagraph(stateWith(), "~~gone~~ and plain");
    const paragraph = state.doc.firstChild;
    expect(paragraph?.childCount).toBe(2);
    expect(paragraph?.child(0).text).toBe("gone");
    expect(paragraph?.child(0).marks.map((mark) => mark.type.name)).toEqual(["strike"]);
    expect(paragraph?.child(1).text).toBe(" and plain");
    expect(paragraph?.child(1).marks).toEqual([]);
  });

  it("turns heading, list and quote markers into blocks as they are typed", () => {
    const heading = typeInParagraph(stateWith(), "## Heading");
    expect(heading.doc.firstChild?.type.name).toBe("heading");
    expect(heading.doc.firstChild?.attrs.level).toBe(2);
    expect(textOf(heading.doc)).toBe("Heading");

    const bullet = typeInParagraph(stateWith(), "- item");
    expect(bullet.doc.firstChild?.type.name).toBe("bulletList");
    expect(textOf(bullet.doc)).toBe("item");

    const ordered = typeInParagraph(stateWith(), "3. third");
    expect(ordered.doc.firstChild?.type.name).toBe("orderedList");
    expect(ordered.doc.firstChild?.attrs.order).toBe(3);

    const quote = typeInParagraph(stateWith(), "> quoted");
    expect(quote.doc.firstChild?.type.name).toBe("blockquote");
    expect(textOf(quote.doc)).toBe("quoted");
  });

  it("turns three dashes into a horizontal rule", () => {
    const state = typeInParagraph(stateWith(), "---");
    expect(state.doc.firstChild?.type).toBe(nodeTypes.rule);
    expect(state.doc.childCount).toBeGreaterThan(1);
    expect(documentTextFor(state)).toBe("");
  });

  it("reverts an autoformat with undo or Backspace", () => {
    const formatted = typeInParagraph(stateWith(), "**bold**");
    expect(hasMark(formatted.doc, markTypes.strong)).toBe(true);
    const undone = run(formatted, undoWithAutoformat);
    expect(undone.handled).toBe(true);
    expect(textOf(undone.state.doc)).toBe("**bold**");
    expect(hasMark(undone.state.doc, markTypes.strong)).toBe(false);

    const formattedAgain = typeInParagraph(stateWith(), "**bold**");
    const backspaced = run(formattedAgain, backspaceWithAutoformat);
    expect(backspaced.handled).toBe(true);
    expect(textOf(backspaced.state.doc)).toBe("**bold**");
    expect(hasMark(backspaced.state.doc, markTypes.strong)).toBe(false);
  });
});

describe("code blocks and block exits", () => {
  it("converts ``` and an optional language only when Enter is pressed", () => {
    const paragraph = typeInParagraph(stateWith(), "```");
    expect(paragraph.doc.firstChild?.type.name).toBe("paragraph");
    expect(textOf(paragraph.doc)).toBe("```");
    const converted = run(paragraph, enterParagraph);
    expect(converted.handled).toBe(true);
    expect(converted.state.doc.firstChild?.type.name).toBe("codeBlock");
    expect(converted.state.doc.firstChild?.attrs.language).toBeNull();

    const cases: [string, string | null][] = [
      ["```js", "javascript"],
      ["```JS", "javascript"],
      ["```ts", "typescript"],
      ["```py", "python"],
      ["```Python", "python"],
      ["```sh", "shell"],
      ["```bash", "shell"],
      ["```kotlin", "kotlin"],
      ["```Kotlin", "kotlin"],
      ["```Elixir", "Elixir"],
      ["```Foobar", "Foobar"],
      ["```js   ", "javascript"],
      ["```ts\t\t", "typescript"],
      ["```js!", null],
    ];
    for (const [typed, language] of cases) {
      const typedState = typeInParagraph(stateWith(), typed);
      expect(typedState.doc.firstChild?.type.name).toBe("paragraph");
      const result = run(typedState, enterParagraph);
      expect(result.state.doc.firstChild?.type.name).toBe("codeBlock");
      expect(result.state.doc.firstChild?.attrs.language).toBe(language);
    }
    expect(codeFenceLanguage(" js ")).toBe("javascript");
    expect(codeFenceLanguage("Python")).toBe("python");
    expect(codeFenceLanguage("rust")).toBe("rust");
    expect(codeFenceLanguage("Foobar")).toBe("Foobar");
    expect(codeFenceLanguage("c++")).toBeNull();

    // Not a single fence line: Enter inserts a normal paragraph break.
    const prose = run(typeInParagraph(stateWith(), "```js then text"), enterParagraph);
    expect(prose.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(prose.state.doc.textContent).toBe("```js then text");
  });

  it("undoes a fence conversion immediately with Backspace or undo and restores the text", () => {
    const converted = run(typeInParagraph(stateWith(), "```js"), enterParagraph).state;
    expect(converted.doc.firstChild?.type.name).toBe("codeBlock");
    expect(converted.doc.firstChild?.attrs.language).toBe("javascript");
    const back = run(converted, backspaceWithAutoformat);
    expect(back.handled).toBe(true);
    expect(back.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(textOf(back.state.doc)).toBe("```js");
    expect(back.state.selection.from).toBe(1 + "```js".length);

    const again = run(typeInParagraph(stateWith(), "```py"), enterParagraph).state;
    expect(again.doc.firstChild?.type.name).toBe("codeBlock");
    const undone = run(again, undoWithAutoformat);
    expect(undone.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(textOf(undone.state.doc)).toBe("```py");
  });

  it("Backspace at the start of a code block turns it into a paragraph", () => {
    const empty = stateWithDoc(schema.node("doc", null, [nodeTypes.codeBlock.create()]));
    const emptyResult = run(empty, backspaceWithAutoformat);
    expect(emptyResult.handled).toBe(true);
    expect(emptyResult.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(textOf(emptyResult.state.doc)).toBe("");

    const withText = stateWithDoc(
      schema.node("doc", null, [nodeTypes.codeBlock.create(null, [schema.text("const x = 1;")])]),
    );
    const result = run(withText, backspaceWithAutoformat);
    expect(result.handled).toBe(true);
    expect(result.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(textOf(result.state.doc)).toBe("const x = 1;");
    expect(result.state.selection.from).toBe(1);
  });

  it("third Enter at the end of a code block trims blank lines and adds a paragraph after", () => {
    const doc = schema.node("doc", null, [
      nodeTypes.codeBlock.create({ language: "javascript" }, [schema.text("abc")]),
    ]);
    let state = stateWithDocAndSelection(doc, 1 + 3);
    state = run(state, enterParagraph).state;
    expect(state.doc.firstChild?.type.name).toBe("codeBlock");
    expect(textOf(state.doc)).toBe("abc\n");
    state = run(state, enterParagraph).state;
    expect(textOf(state.doc)).toBe("abc\n\n");
    const exited = run(state, enterParagraph);
    expect(exited.handled).toBe(true);
    expect(exited.state.doc.childCount).toBe(2);
    expect(exited.state.doc.child(0).type.name).toBe("codeBlock");
    expect(exited.state.doc.child(0).attrs.language).toBe("javascript");
    expect(exited.state.doc.child(0).textContent).toBe("abc");
    expect(exited.state.doc.child(1).type.name).toBe("paragraph");
    expect(exited.state.selection.$from.parent.type.name).toBe("paragraph");
  });

  it("Backspace at the start of the first quote paragraph lifts it out", () => {
    const twoPara = schema.node("doc", null, [
      nodeTypes.blockquote.create(null, [
        nodeTypes.paragraph.create(null, [schema.text("one")]),
        nodeTypes.paragraph.create(null, [schema.text("two")]),
      ]),
    ]);
    const state = stateWithDocAndSelection(twoPara, 2);
    const result = run(state, backspaceWithAutoformat);
    expect(result.handled).toBe(true);
    expect(result.state.doc.child(0).type.name).toBe("paragraph");
    expect(result.state.doc.child(0).textContent).toBe("one");
    expect(result.state.doc.childCount).toBe(2);
    expect(result.state.doc.child(1).type.name).toBe("blockquote");
    expect(result.state.doc.child(1).textContent).toBe("two");

    const single = schema.node("doc", null, [
      nodeTypes.blockquote.create(null, [
        nodeTypes.paragraph.create(null, [schema.text("only")]),
      ]),
    ]);
    const singleState = stateWithDocAndSelection(single, 2);
    const lifted = run(singleState, backspaceWithAutoformat);
    expect(lifted.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(lifted.state.doc.firstChild?.textContent).toBe("only");
  });

  it("Backspace in an empty first list item at the start of the document lifts it out", () => {
    const list = nodeTypes.orderedList.create(null, [
      nodeTypes.listItem.create(null, [nodeTypes.paragraph.create()]),
    ]);
    const state = stateWithDoc(schema.node("doc", null, [list]));
    expect(state.selection.$from.parent.type.name).toBe("paragraph");
    const result = run(state, backspaceWithAutoformat);
    expect(result.handled).toBe(true);
    expect(result.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(result.state.doc.childCount).toBe(1);
  });

  it("Backspace in an empty first list item created by the markdown input rule lifts it out", () => {
    for (const typed of ["1. ", "- "]) {
      const state = typeInParagraph(stateWith(), typed);
      expect(state.doc.firstChild?.type.name).toMatch(/List$/);
      const result = run(state, backspaceWithAutoformat);
      expect(result.handled).toBe(true);
      expect(result.state.doc.childCount).toBe(1);
      expect(result.state.doc.firstChild?.type.name).toBe("paragraph");
      expect(textOf(result.state.doc)).toBe("");
    }
  });

  it("Enter in an empty paragraph inside a quote leaves the quote with a paragraph after", () => {
    const quote = schema.node("doc", null, [
      nodeTypes.blockquote.create(null, [
        nodeTypes.paragraph.create(null, [schema.text("quoted")]),
        nodeTypes.paragraph.create(),
      ]),
    ]);
    const state = stateWithDocAndSelection(quote, 10);
    expect(state.selection.$from.parent.type.name).toBe("paragraph");
    expect(state.selection.$from.parent.content.size).toBe(0);
    const result = run(state, enterParagraph);
    expect(result.handled).toBe(true);
    expect(result.state.doc.childCount).toBe(2);
    expect(result.state.doc.child(0).type.name).toBe("blockquote");
    expect(result.state.doc.child(0).textContent).toBe("quoted");
    expect(result.state.doc.child(1).type.name).toBe("paragraph");
    expect(result.state.selection.$from.parent.type.name).toBe("paragraph");

    const emptyQuote = schema.node("doc", null, [
      nodeTypes.blockquote.create(null, [nodeTypes.paragraph.create()]),
    ]);
    const emptyResult = run(stateWithDoc(emptyQuote), enterParagraph);
    expect(emptyResult.state.doc.childCount).toBe(1);
    expect(emptyResult.state.doc.firstChild?.type.name).toBe("paragraph");
  });

  it("toggles a paragraph to a code block and back", () => {
    const paragraph = typeInParagraph(stateWith(), "let x = 1;");
    const code = run(paragraph, toggleCodeBlock);
    expect(code.handled).toBe(true);
    expect(code.state.doc.firstChild?.type.name).toBe("codeBlock");
    expect(textOf(code.state.doc)).toBe("let x = 1;");
    const back = run(code.state, toggleCodeBlock);
    expect(back.handled).toBe(true);
    expect(back.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(textOf(back.state.doc)).toBe("let x = 1;");
  });

  it("turns a multi-line code block back into one paragraph per line", () => {
    const doc = schema.node("doc", null, [
      nodeTypes.codeBlock.create({ language: "python" }, [schema.text("a\nb\nc")]),
    ]);
    const state = stateWithDoc(doc);
    const toggled = run(state, toggleCodeBlock);
    expect(toggled.handled).toBe(true);
    expect(toggled.state.doc.childCount).toBe(3);
    expect(Array.from({ length: 3 }, (_, i) => toggled.state.doc.child(i).type.name)).toEqual([
      "paragraph",
      "paragraph",
      "paragraph",
    ]);
    expect(Array.from({ length: 3 }, (_, i) => toggled.state.doc.child(i).textContent)).toEqual([
      "a",
      "b",
      "c",
    ]);

    const backspaced = run(state, backspaceWithAutoformat);
    expect(backspaced.handled).toBe(true);
    expect(backspaced.state.doc.childCount).toBe(3);
    expect(Array.from({ length: 3 }, (_, i) => backspaced.state.doc.child(i).textContent)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("reports Code block unavailable on a list item's first paragraph", () => {
    const list = nodeTypes.orderedList.create(null, [
      nodeTypes.listItem.create(null, [nodeTypes.paragraph.create(null, [schema.text("item")])]),
    ]);
    const inList = stateWithDoc(schema.node("doc", null, [list]));
    expect(canToggleCodeBlock(inList)).toBe(false);
    expect(run(inList, toggleCodeBlock).handled).toBe(false);

    const plain = typeInParagraph(stateWith(), "plain");
    expect(canToggleCodeBlock(plain)).toBe(true);
    const code = run(plain, toggleCodeBlock).state;
    expect(canToggleCodeBlock(code)).toBe(true);
  });
});

function documentTextFor(state: State): string {
  return state.doc.textContent;
}

describe("links, lists and history", () => {
  it("links a bare http(s) URL as it is typed", () => {
    const state = typeInParagraph(stateWith(), "See https://example.test/runbook now");
    let href: string | null = null;
    state.doc.descendants((node) => {
      if (!node.isText) return;
      const mark = node.marks.find((item) => item.type === markTypes.link);
      if (mark && node.text?.includes("example.test")) href = String(mark.attrs.href);
    });
    expect(href).toBe("https://example.test/runbook");
    const adf = docToAdf(state.doc);
    const marks = adf.content[0]?.content?.flatMap((node) => node.marks ?? []) ?? [];
    expect(marks).toContainEqual({ type: "link", attrs: { href: "https://example.test/runbook" } });
  });

  it("does not link inside code blocks", () => {
    let state = run(typeInParagraph(stateWith(), "```"), enterParagraph).state;
    expect(state.doc.firstChild?.type.name).toBe("codeBlock");
    state = typeText(state, "https://example.test/runbook");
    expect(hasMark(state.doc, markTypes.link)).toBe(false);
  });

  it("continues a list on Enter and leaves it on an empty item", () => {
    let state = typeInParagraph(stateWith(), "- one");
    const continued = run(state, enterParagraph);
    expect(continued.handled).toBe(true);
    state = typeText(continued.state, "two");
    expect(state.doc.firstChild?.type).toBe(nodeTypes.bulletList);
    expect(state.doc.firstChild?.childCount).toBe(2);
    const split = run(state, enterParagraph);
    expect(split.state.doc.firstChild?.childCount).toBe(3);
    const exited = run(split.state, enterParagraph);
    expect(exited.state.doc.firstChild?.type).toBe(nodeTypes.bulletList);
    expect(exited.state.doc.childCount).toBe(2);
    expect(exited.state.doc.lastChild?.type).toBe(nodeTypes.paragraph);
  });

  it("indents and outdents list items", () => {
    let state = typeInParagraph(stateWith(), "- one");
    state = typeText(state, " two");
    state = run(state, enterParagraph).state;
    state = typeText(state, "three");
    const list = state.doc.firstChild;
    expect(list?.type).toBe(nodeTypes.bulletList);
    const nestedList = (doc: PMNode) => {
      let found = false;
      doc.descendants((node) => {
        if (node.type === nodeTypes.listItem) {
          let nested = false;
          node.forEach((child) => {
            if (child.type === nodeTypes.bulletList) nested = true;
          });
          if (nested) found = true;
        }
      });
      return found;
    };
    const indented = run(state, indentList);
    expect(indented.handled).toBe(true);
    expect(nestedList(indented.state.doc)).toBe(true);
    const outdented = run(indented.state, outdentList);
    expect(outdented.handled).toBe(true);
    expect(nestedList(outdented.state.doc)).toBe(false);
  });

  it("inserts a hard break", () => {
    const state = typeInParagraph(stateWith(), "line");
    const broken = run(state, insertHardBreak);
    expect(broken.handled).toBe(true);
    expect(docToAdf(broken.state.doc).content[0]?.content?.some((node) => node.type === "hardBreak")).toBe(true);
  });

  it("undoes and redoes with history", () => {
    const state = typeInParagraph(stateWith(), "hello");
    const undone = run(state, undoWithAutoformat);
    expect(undone.handled).toBe(true);
    expect(textOf(undone.state.doc)).toBe("");
    const redone = run(undone.state, redoHistory);
    expect(redone.handled).toBe(true);
    expect(textOf(redone.state.doc)).toBe("hello");
    expect(typeof undo).toBe("function");
    expect(typeof redo).toBe("function");
  });
});
