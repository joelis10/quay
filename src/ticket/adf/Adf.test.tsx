import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { SpaceSummary } from "../../bindings";
import { Adf } from "./Adf";
import { AdfContext, type AdfEnv } from "./context";

const mocks = vi.hoisted(() => ({ openExternal: vi.fn() }));

vi.mock("../../bindings", () => ({
  commands: { openExternal: mocks.openExternal },
}));

const SITE = "https://example.atlassian.net";
const HAL: SpaceSummary = {
  space: { id: "space-hal", key: "HAL", name: "Halden Logistics", avatarUrl: null },
  colour: "#e4572e",
  source: "logo",
  count: 3,
};

function doc(content: unknown[]): string {
  return JSON.stringify({ type: "doc", version: 1, content });
}

function renderDoc(content: unknown[], env?: AdfEnv) {
  const tree = <Adf json={doc(content)} />;
  return render(
    env ? <AdfContext.Provider value={env}>{tree}</AdfContext.Provider> : tree,
  );
}

function ticketEnv(overrides: Partial<AdfEnv> = {}): AdfEnv {
  return {
    siteOrigin: SITE,
    openTicket: vi.fn(),
    spaceFor: (key) => (key === "HAL" ? HAL : undefined),
    ...overrides,
  };
}

beforeEach(() => {
  mocks.openExternal.mockReset();
  mocks.openExternal.mockResolvedValue({ status: "ok", data: null });
});

describe("Adf renderer", () => {
  it("renders paragraphs and text marks, ignoring textColor", () => {
    const { container } = renderDoc([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "bold", marks: [{ type: "strong" }] },
          { type: "text", text: " " },
          { type: "text", text: "em", marks: [{ type: "em" }] },
          { type: "text", text: " " },
          { type: "text", text: "under", marks: [{ type: "underline" }] },
          { type: "text", text: " " },
          { type: "text", text: "gone", marks: [{ type: "strike" }] },
          { type: "text", text: " " },
          { type: "text", text: "code", marks: [{ type: "code" }] },
          { type: "text", text: " " },
          {
            type: "text",
            text: "colour",
            marks: [{ type: "textColor", attrs: { color: "#ff0000" } }],
          },
          { type: "text", text: " H" },
          { type: "text", text: "2", marks: [{ type: "subsup", attrs: { type: "sub" } }] },
          { type: "text", text: "O" },
          { type: "text", text: "2", marks: [{ type: "subsup", attrs: { type: "sup" } }] },
        ],
      },
    ]);
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(container.querySelector("em")?.textContent).toBe("em");
    expect(container.querySelector("u")?.textContent).toBe("under");
    expect(container.querySelector("s")?.textContent).toBe("gone");
    expect(container.querySelector("code")?.textContent).toBe("code");
    expect(container.querySelector("sub")?.textContent).toBe("2");
    expect(container.querySelector("sup")?.textContent).toBe("2");
    expect(container.textContent).toContain("colour H2O2");
  });

  it("opens links externally and prevents webview navigation", () => {
    const { container } = renderDoc([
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
    ]);
    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://example.test/runbook");
    const notCancelled = fireEvent.click(link as HTMLAnchorElement);
    expect(notCancelled).toBe(false);
    expect(mocks.openExternal).toHaveBeenCalledWith("https://example.test/runbook");
  });

  it("renders hard breaks and headings as bold paragraphs at most one size up", () => {
    const content: unknown[] = [
      { type: "paragraph", content: [{ type: "text", text: "one" }, { type: "hardBreak" }, { type: "text", text: "two" }] },
    ];
    for (let level = 1; level <= 6; level += 1) {
      content.push({
        type: "heading",
        attrs: { level },
        content: [{ type: "text", text: `Heading ${level}` }],
      });
    }
    const { container } = renderDoc(content);
    expect(container.querySelector("br")).not.toBeNull();
    expect(container.querySelector("h1")).toBeNull();
    for (let level = 1; level <= 6; level += 1) {
      const heading = container.querySelector(`.adf-h${level}`);
      expect(heading?.tagName).toBe("P");
      expect(heading?.textContent).toBe(`Heading ${level}`);
    }
  });

  it("renders bullet and ordered lists with nested items", () => {
    const { container } = renderDoc([
      {
        type: "bulletList",
        content: [
          {
            type: "listItem",
            content: [
              { type: "paragraph", content: [{ type: "text", text: "Parent" }] },
              {
                type: "orderedList",
                content: [
                  {
                    type: "listItem",
                    content: [{ type: "paragraph", content: [{ type: "text", text: "Child" }] }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ]);
    expect(container.querySelector("ul.adf-list > li")?.textContent).toContain("Parent");
    expect(container.querySelector("ol.adf-list > li")?.textContent).toContain("Child");
  });

  it("renders code blocks in a horizontal scroll container", () => {
    const line = "SELECT " + "x".repeat(1994);
    const { container } = renderDoc([
      { type: "codeBlock", attrs: { language: "sql" }, content: [{ type: "text", text: line }] },
    ]);
    const pre = container.querySelector("pre");
    expect(pre?.classList.contains("adf-scroll")).toBe(true);
    expect(pre?.classList.contains("adf-code")).toBe(true);
    expect(pre?.querySelector("code")?.textContent).toBe(line);
  });

  it("highlights code blocks by Prism language and keeps plain languages unchanged", async () => {
    const code = 'def f(x): # c\n    return "s" + str(1)';
    const { container } = renderDoc([
      { type: "codeBlock", attrs: { language: "python" }, content: [{ type: "text", text: code }] },
      { type: "codeBlock", attrs: { language: "text" }, content: [{ type: "text", text: "print(1)" }] },
      { type: "codeBlock", attrs: { language: "notalanguage" }, content: [{ type: "text", text: "print(2)" }] },
      { type: "codeBlock", content: [{ type: "text", text: "print(3)" }] },
    ]);
    const pres = container.querySelectorAll("pre.adf-code");
    await waitFor(() => expect(pres[0]?.querySelector(".tok-keyword")).not.toBeNull());
    expect(pres[0]?.textContent).toBe(code);
    expect(pres[0]?.querySelector(".tok-comment")?.textContent).toBe("# c");
    expect(pres[0]?.querySelector(".tok-string")?.textContent).toBe('"s"');
    expect(pres[0]?.querySelector(".tok-number")?.textContent).toBe("1");
    expect(pres[0]?.querySelector(".tok-function")?.textContent).toBe("f");
    expect(pres[1]?.textContent).toBe("print(1)");
    expect(pres[1]?.querySelector("span")).toBeNull();
    expect(pres[2]?.textContent).toBe("print(2)");
    expect(pres[2]?.querySelector("span")).toBeNull();
    expect(pres[3]?.textContent).toBe("print(3)");
    expect(pres[3]?.querySelector("span")).toBeNull();
  });

  it("keeps code blocks over 20,000 characters plain", async () => {
    const code = "SELECT " + "x".repeat(20_100);
    const { container } = renderDoc([
      { type: "codeBlock", attrs: { language: "sql" }, content: [{ type: "text", text: code }] },
    ]);
    const pre = container.querySelector("pre.adf-code");
    await waitFor(() => expect(pre?.textContent).toBe(code));
    expect(pre?.querySelector("span")).toBeNull();
  });

  it("renders blockquotes, rules and panels with their type label", () => {
    const { container } = renderDoc([
      { type: "blockquote", content: [{ type: "paragraph", content: [{ type: "text", text: "Quoted" }] }] },
      { type: "rule" },
      {
        type: "panel",
        attrs: { panelType: "warning" },
        content: [{ type: "paragraph", content: [{ type: "text", text: "Careful" }] }],
      },
    ]);
    expect(container.querySelector("blockquote")?.textContent).toBe("Quoted");
    expect(container.querySelector("hr")).not.toBeNull();
    expect(container.querySelector(".adf-panel .adf-panel-type")?.textContent).toBe("warning");
    expect(container.querySelector(".adf-panel")?.textContent).toContain("Careful");
  });

  it("renders tables inside their own horizontal scroll box", () => {
    const headers = Array.from({ length: 60 }, (_, index) => ({
      type: "tableHeader",
      content: [{ type: "paragraph", content: [{ type: "text", text: `H${index + 1}` }] }],
    }));
    const cells = Array.from({ length: 60 }, (_, index) => ({
      type: "tableCell",
      content: [{ type: "paragraph", content: [{ type: "text", text: `C${index + 1}` }] }],
    }));
    const { container } = renderDoc([
      {
        type: "table",
        content: [
          { type: "tableRow", content: headers },
          { type: "tableRow", content: cells },
        ],
      },
    ]);
    const wrap = container.querySelector(".adf-table-wrap");
    expect(wrap?.classList.contains("adf-scroll")).toBe(true);
    expect(wrap?.querySelectorAll("th")).toHaveLength(60);
    expect(wrap?.querySelectorAll("td")).toHaveLength(60);
    expect(wrap?.querySelector("table")).not.toBeNull();
  });

  it("renders mentions, emoji, dates and statuses", () => {
    const { container } = renderDoc([
      {
        type: "paragraph",
        content: [
          { type: "mention", attrs: { text: "@Sam Okafor", id: "a" } },
          { type: "text", text: " " },
          { type: "mention", attrs: { id: "Priya Nair" } },
          { type: "text", text: " " },
          { type: "emoji", attrs: { text: "🙂", shortName: ":slightly_smiling_face:" } },
          { type: "text", text: " " },
          { type: "emoji", attrs: { shortName: ":rocket:" } },
          { type: "text", text: " " },
          { type: "date", attrs: { timestamp: Date.UTC(2025, 10, 12) } },
          { type: "text", text: " " },
          { type: "status", attrs: { text: "Blocked", colour: "red" } },
        ],
      },
    ]);
    const text = container.textContent ?? "";
    expect(text).toContain("@Sam Okafor");
    expect(text).toContain("@Priya Nair");
    expect(text).toContain("🙂");
    expect(text).toContain("🚀");
    expect(text).toContain("12 Nov 2025");
    const status = container.querySelector(".adf-status");
    expect(status?.textContent).toBe("Blocked");
    expect(status?.getAttribute("data-colour")).toBe("red");
  });

  it("renders cards and media as links and attachment chips", () => {
    const { container } = renderDoc([
      {
        type: "paragraph",
        content: [
          { type: "inlineCard", attrs: { url: "https://example.test/issue/1" } },
          { type: "blockCard", attrs: { url: "https://example.test/issue/2" } },
          { type: "mediaSingle", content: [{ type: "media", attrs: { fileName: "scaner-log.txt" } }] },
          { type: "mediaGroup", content: [{ type: "media", attrs: { id: "m-2" } }] },
        ],
      },
    ]);
    const links = container.querySelectorAll("a");
    expect(links).toHaveLength(2);
    expect(links[0]?.textContent).toBe("https://example.test/issue/1");
    fireEvent.click(links[1] as HTMLAnchorElement);
    expect(mocks.openExternal).toHaveBeenCalledWith("https://example.test/issue/2");
    const chips = container.querySelectorAll(".adf-attachment");
    expect(chips).toHaveLength(2);
    expect(chips[0]?.textContent).toContain("scaner-log.txt");
    expect(chips[1]?.textContent).toContain("Attachment");
  });

  it("renders ticket links as cards with the Space colour and opens them in Quay", () => {
    const env = ticketEnv();
    const url = `${SITE}/browse/HAL-100?focusedCommentId=12`;
    const { container } = renderDoc(
      [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "See " },
            { type: "inlineCard", attrs: { url } },
            { type: "text", text: " next" },
          ],
        },
        { type: "blockCard", attrs: { url: `${SITE}/browse/HAL-101` } },
      ],
      env,
    );
    const cards = container.querySelectorAll<HTMLButtonElement>("button.adf-ticket");
    expect(cards).toHaveLength(2);
    expect(cards[0]?.getAttribute("aria-label")).toBe("Open HAL-100");
    expect(cards[0]?.getAttribute("title")).toBe("Halden Logistics · HAL-100");
    const tile = cards[0]?.querySelector<HTMLElement>(".adf-ticket-tile");
    expect(tile?.textContent).toBe("H");
    // The card carries the Space colour: its outline and tile both use it.
    expect(cards[0]?.classList.contains("known")).toBe(true);
    expect(cards[0]?.style.getPropertyValue("--c")).toBe("#e4572e");
    expect(cards[0]?.querySelector("svg.ico")).not.toBeNull();
    expect(cards[0]?.querySelector(".adf-ticket-key")?.textContent).toBe("HAL-100");
    expect(container.querySelector(".adf-blockcard button.adf-ticket")).not.toBeNull();
    expect(container.querySelectorAll("a")).toHaveLength(0);
    fireEvent.click(cards[0] as HTMLButtonElement);
    expect(env.openTicket).toHaveBeenCalledWith("HAL-100");
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it("uses a neutral tile with the Space key initial for an unknown Space", () => {
    const env = ticketEnv();
    const { container } = renderDoc(
      [{ type: "inlineCard", attrs: { url: `${SITE}/browse/ZZZ-9` } }],
      env,
    );
    const card = container.querySelector<HTMLButtonElement>("button.adf-ticket");
    const tile = card?.querySelector<HTMLElement>(".adf-ticket-tile.neutral");
    expect(tile?.textContent).toBe("Z");
    expect(tile?.style.getPropertyValue("--c")).toBe("");
    expect(card?.getAttribute("title")).toContain("ZZZ-9");
    fireEvent.click(card as HTMLButtonElement);
    expect(env.openTicket).toHaveBeenCalledWith("ZZZ-9");
  });

  it("opens ticket cards in Jira on modifier and middle click", () => {
    const env = ticketEnv();
    const url = `${SITE}/browse/HAL-100`;
    const { container } = renderDoc([{ type: "inlineCard", attrs: { url } }], env);
    const card = container.querySelector<HTMLButtonElement>("button.adf-ticket") as HTMLButtonElement;
    fireEvent.click(card, { metaKey: true });
    expect(mocks.openExternal).toHaveBeenCalledWith(url);
    expect(env.openTicket).not.toHaveBeenCalled();
    fireEvent(card, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    expect(mocks.openExternal).toHaveBeenCalledTimes(2);
    expect(env.openTicket).not.toHaveBeenCalled();
  });

  it("opens ticket cards in the browser when openTicket is unavailable", () => {
    const env = ticketEnv({ openTicket: undefined });
    const url = `${SITE}/browse/HAL-100`;
    const { container } = renderDoc([{ type: "inlineCard", attrs: { url } }], env);
    fireEvent.click(container.querySelector("button.adf-ticket") as HTMLButtonElement);
    expect(mocks.openExternal).toHaveBeenCalledWith(url);
  });

  it("turns link-marked URLs, bare keys and selectedIssue links into cards", () => {
    const env = ticketEnv();
    const url = `${SITE}/browse/HAL-100`;
    const { container } = renderDoc(
      [
        {
          type: "paragraph",
          content: [
            { type: "text", text: ` ${url} `, marks: [{ type: "link", attrs: { href: url } }] },
            { type: "text", text: " " },
            { type: "text", text: "HAL-101", marks: [{ type: "link", attrs: { href: `${SITE}/browse/HAL-101` } }] },
            {
              type: "inlineCard",
              attrs: { url: `${SITE}/jira/software/projects/HAL/boards/1?selectedIssue=HAL-102` },
            },
          ],
        },
      ],
      env,
    );
    const cards = container.querySelectorAll<HTMLButtonElement>("button.adf-ticket");
    expect(Array.from(cards, (card) => card.getAttribute("aria-label"))).toEqual([
      "Open HAL-100",
      "Open HAL-101",
      "Open HAL-102",
    ]);
    expect(container.querySelector("a")).toBeNull();
  });

  it("keeps custom-text ticket links as links that open in Quay", () => {
    const env = ticketEnv();
    const url = `${SITE}/browse/HAL-100`;
    const { container } = renderDoc(
      [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "see this ticket", marks: [{ type: "link", attrs: { href: url } }] },
            { type: "text", text: " " },
            {
              type: "text",
              text: "another site",
              marks: [
                {
                  type: "link",
                  attrs: { href: "https://other.atlassian.net/browse/HAL-100" },
                },
              ],
            },
          ],
        },
      ],
      env,
    );
    const links = container.querySelectorAll("a");
    expect(links).toHaveLength(2);
    expect(links[0]?.textContent).toBe("see this ticket");
    expect(links[0]?.getAttribute("title")).toBe("Open HAL-100");
    expect(links[1]?.getAttribute("title")).toBeNull();
    fireEvent.click(links[0] as HTMLAnchorElement);
    expect(env.openTicket).toHaveBeenCalledWith("HAL-100");
    fireEvent.click(links[1] as HTMLAnchorElement);
    expect(mocks.openExternal).toHaveBeenCalledWith("https://other.atlassian.net/browse/HAL-100");
  });

  it("renders ticket cards inside headings, lists, tables, panels and quotes", () => {
    const env = ticketEnv();
    const card = (key: string) => ({ type: "inlineCard", attrs: { url: `${SITE}/browse/${key}` } });
    const { container } = renderDoc(
      [
        { type: "heading", attrs: { level: 2 }, content: [card("HAL-1")] },
        {
          type: "bulletList",
          content: [{ type: "listItem", content: [{ type: "paragraph", content: [card("HAL-2")] }] }],
        },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [{ type: "paragraph", content: [card("HAL-3")] }],
                },
              ],
            },
          ],
        },
        {
          type: "panel",
          attrs: { panelType: "info" },
          content: [{ type: "paragraph", content: [card("HAL-4")] }],
        },
        {
          type: "blockquote",
          content: [{ type: "paragraph", content: [card("HAL-5")] }],
        },
      ],
      env,
    );
    expect(container.querySelectorAll("button.adf-ticket")).toHaveLength(5);
    expect(container.querySelector(".adf-h2 button.adf-ticket")).not.toBeNull();
    expect(container.querySelector("li button.adf-ticket")).not.toBeNull();
    expect(container.querySelector("td button.adf-ticket")).not.toBeNull();
    expect(container.querySelector(".adf-panel button.adf-ticket")).not.toBeNull();
    expect(container.querySelector("blockquote button.adf-ticket")).not.toBeNull();
  });

  it("renders expand with native details and summary", () => {
    const { container } = renderDoc([
      {
        type: "expand",
        attrs: { title: "More detail" },
        content: [{ type: "paragraph", content: [{ type: "text", text: "Inside" }] }],
      },
    ]);
    const details = container.querySelector("details.adf-expand");
    expect(details).not.toBeNull();
    expect(details?.querySelector("summary")?.textContent).toBe("More detail");
    expect(details?.textContent).toContain("Inside");
  });

  it("falls back to text children for unknown nodes", () => {
    const { container } = renderDoc([
      { type: "somethingNew", content: [{ type: "text", text: "Fallback text" }] },
      { type: "bareUnknown", text: "Bare text" },
    ]);
    expect(container.textContent).toContain("Fallback text");
    expect(container.textContent).toContain("Bare text");
  });

  it("shows invalid JSON as plain text", () => {
    const { container } = render(<Adf json={'{"type":"doc", broken'} />);
    expect(container.querySelector(".adf-raw")?.textContent).toBe('{"type":"doc", broken');
  });

  it("shows non-object JSON as plain text", () => {
    const { container } = render(<Adf json={"42"} />);
    expect(container.querySelector(".adf-raw")?.textContent).toBe("42");
  });

  it("returns nothing for empty input", () => {
    const { container } = render(<Adf json={null} />);
    expect(container.textContent).toBe("");
    expect(container.querySelector(".adf")).toBeNull();
  });

  it("caps nesting depth and shows Content truncated", () => {
    let node: Record<string, unknown> = {
      type: "paragraph",
      content: [{ type: "text", text: "deep" }],
    };
    for (let index = 0; index < 80; index += 1) {
      node = { type: "blockquote", content: [node] };
    }
    const { container } = renderDoc([node]);
    expect(screen.getByText("Content truncated")).toBeTruthy();
    expect(container.querySelectorAll("blockquote").length).toBeLessThanOrEqual(65);
  });

  it("caps total nodes and shows Content truncated once", () => {
    const children = Array.from({ length: 25_000 }, () => ({ type: "text", text: "x" }));
    const { container } = renderDoc([{ type: "paragraph", content: children }]);
    expect(screen.getAllByText("Content truncated")).toHaveLength(1);
    const text = container.textContent ?? "";
    expect(text.endsWith("Content truncated")).toBe(true);
    expect(text.length).toBeLessThan(25_000);
  });
});

describe("safeHref", () => {
  it("keeps http and https only", async () => {
    const { safeHref } = await import("./Adf");
    expect(safeHref("https://example.com/a")).toBe("https://example.com/a");
    expect(safeHref("http://example.com")).toBe("http://example.com/");
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("file:///etc/passwd")).toBeNull();
    expect(safeHref("not a url")).toBeNull();
  });
});
