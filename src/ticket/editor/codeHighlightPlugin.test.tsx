import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { codeHighlightPlugin } from "./codeHighlightPlugin";
import { highlightCode } from "../codeHighlight";
import { nodeTypes, schema } from "./schema";

vi.mock("../codeHighlight", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../codeHighlight")>();
  return {
    ...actual,
    highlightCode: vi.fn(actual.highlightCode),
  };
});

const views: EditorView[] = [];

function mount(initialDoc: ReturnType<typeof schema.node>): EditorView {
  const element = document.createElement("div");
  document.body.append(element);
  const view = new EditorView(element, {
    state: EditorState.create({
      doc: initialDoc,
      plugins: [codeHighlightPlugin()],
    }),
  });
  views.push(view);
  return view;
}

afterEach(() => {
  for (const view of views) {
    view.dom.parentElement?.remove();
    view.destroy();
  }
  views.length = 0;
  vi.mocked(highlightCode).mockClear();
});

describe("composer code highlighting plugin", () => {
  it("decorates code block text without changing the document or its text", async () => {
    const code = 'def f(x): # c\n    return "s" + str(1)';
    const view = mount(
      schema.node("doc", null, [
        nodeTypes.codeBlock.create({ language: "python" }, [schema.text(code)]),
      ]),
    );
    const pre = view.dom.querySelector("pre.adf-code") as HTMLElement;
    await vi.waitFor(() => expect(pre.querySelector(".tok-keyword")).not.toBeNull());
    expect(pre.textContent).toBe(code);
    expect(pre.querySelector(".tok-comment")?.textContent).toBe("# c");
    expect(pre.querySelector(".tok-string")?.textContent).toBe('"s"');
    expect(pre.querySelector(".tok-number")?.textContent).toBe("1");
    expect(pre.querySelector(".tok-function")?.textContent).toBe("f");
    expect(pre.querySelector(".tok-punctuation")).not.toBeNull();
    expect(view.state.doc.firstChild?.textContent).toBe(code);
  });

  it("keeps plain, missing and unknown languages undecorated", async () => {
    const view = mount(
      schema.node("doc", null, [
        nodeTypes.codeBlock.create({ language: "python" }, [schema.text("print(1)")]),
        nodeTypes.codeBlock.create({ language: "text" }, [schema.text("print(2)")]),
        nodeTypes.codeBlock.create({ language: "nope" }, [schema.text("print(3)")]),
        nodeTypes.codeBlock.create(null, [schema.text("print(4)")]),
      ]),
    );
    const pres = Array.from(view.dom.querySelectorAll("pre.adf-code"));
    await vi.waitFor(() => expect(pres[0]?.querySelector(".tok-keyword")).not.toBeNull());
    expect(pres[0]?.textContent).toBe("print(1)");
    for (let index = 1; index < pres.length; index += 1) {
      expect(pres[index]?.querySelector("span")).toBeNull();
      expect(pres[index]?.textContent).toBe(`print(${index + 1})`);
    }
  });

  it("re-tokenises only the code block whose text or language changed", async () => {
    const view = mount(
      schema.node("doc", null, [
        nodeTypes.codeBlock.create({ language: "python" }, [schema.text("print(1)")]),
        nodeTypes.codeBlock.create({ language: "typescript" }, [schema.text("const x = 1;")]),
        nodeTypes.paragraph.create(null, [schema.text("hello")]),
      ]),
    );
    const mocked = vi.mocked(highlightCode);
    await vi.waitFor(() => expect(mocked).toHaveBeenCalledTimes(2));
    expect(mocked).toHaveBeenCalledWith("print(1)", "python");
    expect(mocked).toHaveBeenCalledWith("const x = 1;", "typescript");

    // Typing in a paragraph outside any code block never tokenises again.
    mocked.mockClear();
    const paragraphPos =
      (view.state.doc.firstChild?.nodeSize ?? 0) + view.state.doc.child(1).nodeSize + 1;
    view.dispatch(view.state.tr.insertText("!", paragraphPos));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(mocked).not.toHaveBeenCalled();

    // Editing the first code block tokenises only that block.
    view.dispatch(view.state.tr.insertText("2", 1));
    await vi.waitFor(() => expect(mocked).toHaveBeenCalledTimes(1));
    expect(mocked).toHaveBeenCalledWith("2print(1)", "python");

    // Changing a language attribute tokenises only the changed block.
    mocked.mockClear();
    const secondPos = view.state.doc.firstChild?.nodeSize ?? 0;
    const changed = view.state.doc.nodeAt(secondPos);
    expect(changed?.type.name).toBe("codeBlock");
    view.dispatch(
      view.state.tr.setNodeMarkup(secondPos, undefined, {
        ...changed?.attrs,
        language: "javascript",
      }),
    );
    await vi.waitFor(() => expect(mocked).toHaveBeenCalledTimes(1));
    expect(mocked).toHaveBeenCalledWith("const x = 1;", "javascript");

    const pres = Array.from(view.dom.querySelectorAll("pre.adf-code"));
    await vi.waitFor(() => expect(pres[1]?.querySelector(".tok-keyword")).not.toBeNull());
    expect(pres[0]?.textContent).toBe("2print(1)");
    expect(pres[1]?.textContent).toBe("const x = 1;");
  });

  it("skips code blocks over 20,000 characters and does not tokenise them", async () => {
    const code = "SELECT " + "x".repeat(20_100);
    const view = mount(
      schema.node("doc", null, [
        nodeTypes.codeBlock.create({ language: "sql" }, [schema.text(code)]),
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(vi.mocked(highlightCode)).not.toHaveBeenCalled();
    const pre = view.dom.querySelector("pre.adf-code") as HTMLElement;
    expect(pre.querySelector("span")).toBeNull();
    expect(pre.textContent).toBe(code);
  });
});
