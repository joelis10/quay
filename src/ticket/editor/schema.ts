import { normaliseImageWidthPct } from "./imageResize";
import {
  Schema,
  type DOMOutputSpec,
  type MarkSpec,
  type MarkType,
  type NodeSpec,
  type NodeType,
} from "prosemirror-model";

/** Only http(s) and mailto links are allowed in a reply. */
export function safeHref(raw: string): string | null {
  const value = raw.trim();
  if (value === "" || value.length > 2048) return null;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f) return null;
  }
  if (/^mailto:/i.test(value)) {
    try {
      const url = new URL(value);
      if (url.protocol !== "mailto:") return null;
      const address = url.pathname;
      return address.includes("@") && address.length > 1 ? url.href : null;
    } catch {
      return null;
    }
  }
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** Accepts a bare host or full URL typed in the link popover. */
export function normaliseLinkInput(raw: string): string | null {
  const value = raw.trim();
  if (value === "") return null;
  if (/^mailto:/i.test(value)) return safeHref(value);
  if (/^https?:\/\//i.test(value)) return safeHref(value);
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  if (/\s/.test(value)) return null;
  return safeHref(`https://${value}`);
}

const nodes: Record<string, NodeSpec> = {
  doc: {
    content: "block+",
  },
  paragraph: {
    group: "block",
    content: "inline*",
    parseDOM: [{ tag: "p" }, { tag: "div" }],
    toDOM: () => ["p", 0],
  },
  text: {
    group: "inline",
  },
  hardBreak: {
    group: "inline",
    inline: true,
    selectable: false,
    parseDOM: [{ tag: "br" }],
    toDOM: () => ["br"],
  },
  heading: {
    group: "block",
    content: "inline*",
    defining: true,
    attrs: { level: { default: 1 } },
    parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({
      tag: `h${level}`,
      attrs: { level },
    })),
    toDOM: (node) => [`h${levelOf(node.attrs.level)}`, 0] as DOMOutputSpec,
  },
  bulletList: {
    group: "block",
    content: "listItem+",
    parseDOM: [{ tag: "ul" }],
    toDOM: () => ["ul", 0],
  },
  orderedList: {
    group: "block",
    content: "listItem+",
    attrs: { order: { default: 1 } },
    parseDOM: [
      {
        tag: "ol",
        getAttrs: (dom) => {
          const start = dom instanceof HTMLElement ? Number(dom.getAttribute("start")) : 1;
          return { order: Number.isFinite(start) && start > 0 ? Math.trunc(start) : 1 };
        },
      },
    ],
    toDOM: (node) => {
      const order = Number(node.attrs.order) > 1 ? Number(node.attrs.order) : null;
      return order === null ? ["ol", 0] : ["ol", { start: order }, 0];
    },
  },
  listItem: {
    content: "paragraph block*",
    defining: true,
    parseDOM: [{ tag: "li" }],
    toDOM: () => ["li", 0],
  },
  blockquote: {
    group: "block",
    content: "block+",
    defining: true,
    parseDOM: [{ tag: "blockquote" }],
    toDOM: () => ["blockquote", { class: "adf-quote" }, 0],
  },
  codeBlock: {
    group: "block",
    content: "text*",
    marks: "",
    code: true,
    defining: true,
    attrs: { language: { default: null } },
    parseDOM: [{ tag: "pre", preserveWhitespace: "full" }],
    toDOM: () => ["pre", { class: "adf-code" }, ["code", 0]],
  },
  rule: {
    group: "block",
    atom: true,
    parseDOM: [{ tag: "hr" }],
    toDOM: () => ["hr"],
  },
  emoji: {
    group: "inline",
    inline: true,
    atom: true,
    selectable: true,
    attrs: {
      shortName: { default: null },
      id: { default: null },
      text: { default: null },
    },
    parseDOM: [
      {
        tag: "span[data-emoji-short-name]",
        getAttrs: (dom) => {
          if (!(dom instanceof HTMLElement)) return false;
          return {
            shortName: dom.getAttribute("data-emoji-short-name"),
            id: dom.getAttribute("data-emoji-id"),
            text: dom.getAttribute("data-emoji-text"),
          };
        },
      },
    ],
    toDOM: (node) => {
      const shortName = typeof node.attrs.shortName === "string" ? node.attrs.shortName : "emoji";
      const text = typeof node.attrs.text === "string" ? node.attrs.text : shortName;
      return [
        "span",
        {
          class: "adf-emoji",
          role: "img",
          "aria-label": shortName,
          title: shortName,
          "data-emoji-short-name": shortName,
        },
        text,
      ];
    },
  },
  inlineCard: {
    group: "inline",
    inline: true,
    atom: true,
    selectable: true,
    attrs: { url: { default: null } },
    toDOM: (node) => {
      const url = typeof node.attrs.url === "string" ? node.attrs.url : "";
      return ["span", { class: "composer-card-fallback", title: url }, url];
    },
  },
  localImage: {
    group: "block",
    atom: true,
    selectable: true,
    draggable: false,
    attrs: {
      url: { default: null },
      fileName: { default: null },
      size: { default: 0 },
      mime: { default: null },
      key: { default: null },
      width: { default: 0 },
      height: { default: 0 },
      // Chosen display width as a percentage of the composer content width.
      widthPct: { default: null },
    },
    parseDOM: [
      {
        tag: "div[data-local-image]",
        // Ahead of the paragraph's generic `div` rule, so a copied image pastes
        // back as an image (the editor then keeps it only if the draft owns it).
        priority: 60,
        getAttrs: (dom) => {
          if (!(dom instanceof HTMLElement)) return false;
          return {
            key: dom.getAttribute("data-local-image"),
            fileName: dom.getAttribute("data-file-name"),
            url: dom.getAttribute("data-url"),
            mime: dom.getAttribute("data-mime"),
            size: Number(dom.getAttribute("data-size")) || 0,
            width: Number(dom.getAttribute("data-width")) || 0,
            height: Number(dom.getAttribute("data-height")) || 0,
            widthPct: normaliseImageWidthPct(Number(dom.getAttribute("data-width-pct"))),
          };
        },
      },
    ],
    toDOM: (node) => [
      "div",
      {
        class: "composer-local-image",
        "data-local-image": String(node.attrs.key ?? ""),
        "data-file-name": String(node.attrs.fileName ?? ""),
        "data-url": String(node.attrs.url ?? ""),
        "data-mime": String(node.attrs.mime ?? ""),
        "data-size": String(node.attrs.size ?? 0),
        "data-width": String(node.attrs.width ?? 0),
        "data-height": String(node.attrs.height ?? 0),
        "data-width-pct":
          normaliseImageWidthPct(node.attrs.widthPct) === null
            ? ""
            : String(normaliseImageWidthPct(node.attrs.widthPct)),
      },
    ],
  },
};

function levelOf(value: unknown): number {
  const level = Number(value);
  return Number.isFinite(level) ? Math.min(6, Math.max(1, Math.trunc(level))) : 1;
}

function parseLinkHref(dom: HTMLElement): string | null {
  return safeHref(dom.getAttribute("href") ?? "");
}

// Text formats continue as you type after them (a shortcut with nothing
// selected keeps applying). Links don't stretch to new text.
const marks: Record<string, MarkSpec> = {
  strong: {
    parseDOM: [
      { tag: "strong" },
      { tag: "b" },
      { style: "font-weight=bold" },
      { style: "font-weight=700" },
    ],
    toDOM: () => ["strong", 0],
  },
  em: {
    parseDOM: [{ tag: "em" }, { tag: "i" }, { style: "font-style=italic" }],
    toDOM: () => ["em", 0],
  },
  underline: {
    parseDOM: [
      { tag: "u" },
      { style: "text-decoration=underline" },
    ],
    toDOM: () => ["u", 0],
  },
  strike: {
    parseDOM: [
      { tag: "s" },
      { tag: "strike" },
      { tag: "del" },
      { style: "text-decoration=line-through" },
    ],
    toDOM: () => ["s", 0],
  },
  code: {
    parseDOM: [{ tag: "code" }],
    toDOM: () => ["code", { class: "adf-inline-code" }, 0],
  },
  link: {
    attrs: { href: { default: null } },
    inclusive: false,
    parseDOM: [
      {
        tag: "a[href]",
        getAttrs: (dom) => {
          if (!(dom instanceof HTMLElement)) return false;
          const href = parseLinkHref(dom);
          return href ? { href } : false;
        },
      },
    ],
    toDOM: (mark) => [
      "a",
      {
        href: typeof mark.attrs.href === "string" ? mark.attrs.href : "#",
        title: typeof mark.attrs.href === "string" ? mark.attrs.href : undefined,
      },
      0,
    ],
  },
};

export const schema = new Schema({ nodes, marks });

export const nodeTypes = {
  doc: schema.nodes.doc as NodeType,
  paragraph: schema.nodes.paragraph as NodeType,
  text: schema.nodes.text as NodeType,
  hardBreak: schema.nodes.hardBreak as NodeType,
  heading: schema.nodes.heading as NodeType,
  bulletList: schema.nodes.bulletList as NodeType,
  orderedList: schema.nodes.orderedList as NodeType,
  listItem: schema.nodes.listItem as NodeType,
  blockquote: schema.nodes.blockquote as NodeType,
  codeBlock: schema.nodes.codeBlock as NodeType,
  rule: schema.nodes.rule as NodeType,
  emoji: schema.nodes.emoji as NodeType,
  inlineCard: schema.nodes.inlineCard as NodeType,
  localImage: schema.nodes.localImage as NodeType,
};

export const markTypes = {
  strong: schema.marks.strong as MarkType,
  em: schema.marks.em as MarkType,
  underline: schema.marks.underline as MarkType,
  strike: schema.marks.strike as MarkType,
  code: schema.marks.code as MarkType,
  link: schema.marks.link as MarkType,
};
