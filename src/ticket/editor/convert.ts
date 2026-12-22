import { Mark, Node as PMNode, type Mark as PMMark } from "prosemirror-model";
import { normaliseImageWidthPct } from "./imageResize";
import { markTypes, nodeTypes, safeHref, schema } from "./schema";

export type AdfMark = { type: string; attrs?: Record<string, unknown> };

export type AdfNodeJson = {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: AdfMark[];
  content?: AdfNodeJson[];
};

export type AdfDoc = {
  type: "doc";
  version: 1;
  content: AdfNodeJson[];
};

export type EditorDocState = {
  /** ProseMirror document JSON, for drafts and editor state. */
  json: string;
  /** Atlassian Document Format JSON, for sending. */
  adfJson: string;
  /** Plain serialisation for Tidy up: paragraphs split by blank lines, list items as "- " lines. */
  plainText: string;
  /** The document's text, including emoji characters and card URLs, for empty checks. */
  text: string;
};

export type LocalImageResolver = (
  key: string,
) => { mediaId: string; width: number; height: number } | undefined;

export type LocalImageInfo = {
  key: string;
  fileName: string;
  size: number;
  mime: string;
  url: string;
  width: number;
  height: number;
};

export function emptyDoc(): PMNode {
  return schema.node("doc", null, [schema.node("paragraph")]);
}

function inlinesOf(node: PMNode): PMNode[] {
  const out: PMNode[] = [];
  node.forEach((child) => out.push(child));
  return out;
}

function markToAdf(mark: PMMark): AdfMark | null {
  switch (mark.type.name) {
    case "strong":
    case "em":
    case "underline":
    case "strike":
    case "code":
      return { type: mark.type.name };
    case "link": {
      const href = typeof mark.attrs.href === "string" ? safeHref(mark.attrs.href) : null;
      return href ? { type: "link", attrs: { href } } : null;
    }
    default:
      return null;
  }
}

function emojiAttrs(node: PMNode): Record<string, unknown> {
  const attrs: Record<string, unknown> = {};
  if (typeof node.attrs.shortName === "string") attrs.shortName = node.attrs.shortName;
  if (typeof node.attrs.id === "string") attrs.id = node.attrs.id;
  if (typeof node.attrs.text === "string") attrs.text = node.attrs.text;
  return attrs;
}

function localImageToAdf(node: PMNode, resolveImage?: LocalImageResolver): AdfNodeJson {
  const key = typeof node.attrs.key === "string" ? node.attrs.key : "";
  const fileName = typeof node.attrs.fileName === "string" ? node.attrs.fileName : "image";
  const uploaded = resolveImage?.(key);
  const width = uploaded?.width || Math.max(1, Math.round(Number(node.attrs.width) || 1));
  const height = uploaded?.height || Math.max(1, Math.round(Number(node.attrs.height) || 1));
  // ADF mediaSingle width is a percentage (0..100) of the text width by
  // default; widthType "percentage" states it explicitly. wide/full-width
  // ignore width, so align-start keeps the chosen size.
  // https://developer.atlassian.com/cloud/jira/platform/apis/document/nodes/mediaSingle/
  const widthPct = normaliseImageWidthPct(node.attrs.widthPct) ?? 100;
  return {
    type: "mediaSingle",
    attrs: { layout: "align-start", width: widthPct, widthType: "percentage" },
    content: [
      {
        type: "media",
        attrs: {
          type: "file",
          id: uploaded ? uploaded.mediaId : `local-image:${key}`,
          collection: "",
          alt: fileName,
          width,
          height,
        },
      },
    ],
  };
}

function nodeToAdf(node: PMNode, resolveImage?: LocalImageResolver): AdfNodeJson {
  switch (node.type.name) {
    case "paragraph":
      return { type: "paragraph", content: inlinesOf(node).map((child) => nodeToAdf(child, resolveImage)) };
    case "heading":
      return {
        type: "heading",
        attrs: { level: Number(node.attrs.level) || 1 },
        content: inlinesOf(node).map((child) => nodeToAdf(child, resolveImage)),
      };
    case "bulletList":
      return { type: "bulletList", content: inlinesOf(node).map((child) => nodeToAdf(child, resolveImage)) };
    case "orderedList": {
      const order = Number(node.attrs.order);
      const out: AdfNodeJson = {
        type: "orderedList",
        content: inlinesOf(node).map((child) => nodeToAdf(child, resolveImage)),
      };
      if (Number.isFinite(order) && order !== 1) out.attrs = { order };
      return out;
    }
    case "listItem":
      return { type: "listItem", content: inlinesOf(node).map((child) => nodeToAdf(child, resolveImage)) };
    case "blockquote":
      return { type: "blockquote", content: inlinesOf(node).map((child) => nodeToAdf(child, resolveImage)) };
    case "codeBlock": {
      const out: AdfNodeJson = {
        type: "codeBlock",
        content: inlinesOf(node).map((child) => nodeToAdf(child, resolveImage)),
      };
      const language = typeof node.attrs.language === "string" ? node.attrs.language.trim() : "";
      if (language !== "") out.attrs = { language };
      return out;
    }
    case "rule":
      return { type: "rule" };
    case "hardBreak":
      return { type: "hardBreak" };
    case "emoji":
      return { type: "emoji", attrs: emojiAttrs(node) };
    case "inlineCard":
      return {
        type: "inlineCard",
        attrs: { url: typeof node.attrs.url === "string" ? node.attrs.url : "" },
      };
    case "localImage":
      return localImageToAdf(node, resolveImage);
    case "text": {
      const marks = node.marks.map(markToAdf).filter((mark): mark is AdfMark => mark !== null);
      const out: AdfNodeJson = { type: "text", text: node.text ?? "" };
      if (marks.length > 0) out.marks = marks;
      return out;
    }
    default:
      return { type: "paragraph", content: [] };
  }
}

/**
 * Drops empty code blocks before sending: Atlassian's codeBlock content must
 * be one or more text nodes, so an empty block is omitted. Empty containers
 * left behind are removed too, and an otherwise empty document keeps a single
 * empty paragraph so it still counts as empty.
 * https://developer.atlassian.com/cloud/jira/platform/apis/document/nodes/codeBlock/
 */
export function stripEmptyCodeBlocks(doc: PMNode): PMNode {
  const containers = new Set(["doc", "bulletList", "orderedList", "listItem", "blockquote"]);
  const strip = (node: PMNode): PMNode[] => {
    if (node.type === nodeTypes.codeBlock) return node.content.size === 0 ? [] : [node];
    if (!containers.has(node.type.name)) return [node];
    const children: PMNode[] = [];
    node.forEach((child) => {
      if (child.isBlock) children.push(...strip(child));
      else children.push(child);
    });
    if (node.type === nodeTypes.doc) {
      return [
        node.type.create(
          node.attrs,
          children.length > 0 ? children : [nodeTypes.paragraph.create()],
          node.marks,
        ),
      ];
    }
    if (children.length === 0) return [];
    return [node.type.create(node.attrs, children, node.marks)];
  };
  return strip(doc)[0] ?? emptyDoc();
}

export function docToAdf(doc: PMNode, resolveImage?: LocalImageResolver): AdfDoc {
  const content: AdfNodeJson[] = [];
  stripEmptyCodeBlocks(doc).forEach((child) => content.push(nodeToAdf(child, resolveImage)));
  return { type: "doc", version: 1, content };
}

export function docToAdfJson(doc: PMNode, resolveImage?: LocalImageResolver): string {
  return JSON.stringify(docToAdf(doc, resolveImage));
}

export function localImagesInDoc(doc: PMNode): LocalImageInfo[] {
  const images: LocalImageInfo[] = [];
  doc.descendants((node) => {
    if (node.type.name !== "localImage") return true;
    images.push({
      key: typeof node.attrs.key === "string" ? node.attrs.key : "",
      fileName: typeof node.attrs.fileName === "string" ? node.attrs.fileName : "",
      size: Number(node.attrs.size) || 0,
      mime: typeof node.attrs.mime === "string" ? node.attrs.mime : "",
      url: typeof node.attrs.url === "string" ? node.attrs.url : "",
      width: Number(node.attrs.width) || 0,
      height: Number(node.attrs.height) || 0,
    });
    return false;
  });
  return images;
}

function markFromAdf(raw: unknown): PMMark | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const mark = raw as { type?: unknown; attrs?: unknown };
  if (typeof mark.type !== "string") return null;
  switch (mark.type) {
    case "strong":
    case "em":
    case "underline":
    case "strike":
    case "code": {
      const type = markTypeNamed(mark.type);
      return type ? type.create() : null;
    }
    case "link": {
      const attrs = mark.attrs && typeof mark.attrs === "object" && !Array.isArray(mark.attrs)
        ? (mark.attrs as Record<string, unknown>)
        : {};
      const href = typeof attrs.href === "string" ? safeHref(attrs.href) : null;
      return href ? markTypes.link.create({ href }) : null;
    }
    default:
      return null;
  }
}

function nodeFromAdf(raw: unknown): PMNode | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const node = raw as {
    type?: unknown;
    text?: unknown;
    attrs?: unknown;
    marks?: unknown;
    content?: unknown;
  };
  if (typeof node.type !== "string") return null;
  const attrs = node.attrs && typeof node.attrs === "object" && !Array.isArray(node.attrs)
    ? (node.attrs as Record<string, unknown>)
    : {};
  const children = Array.isArray(node.content) ? node.content : [];
  switch (node.type) {
    case "text": {
      if (typeof node.text !== "string" || node.text === "") return null;
      const marks = (Array.isArray(node.marks) ? node.marks : [])
        .map(markFromAdf)
        .filter((mark): mark is PMMark => mark !== null);
      return schema.text(node.text, marks);
    }
    case "hardBreak":
      return nodeTypes.hardBreak.create();
    case "rule":
      return nodeTypes.rule.create();
    case "emoji":
      return nodeTypes.emoji.create({
        shortName: typeof attrs.shortName === "string" ? attrs.shortName : null,
        id: typeof attrs.id === "string" ? attrs.id : null,
        text: typeof attrs.text === "string" ? attrs.text : null,
      });
    case "inlineCard":
      return nodeTypes.inlineCard.create({
        url: typeof attrs.url === "string" ? attrs.url : "",
      });
    case "paragraph":
    case "heading":
    case "bulletList":
    case "orderedList":
    case "listItem":
    case "blockquote":
    case "codeBlock": {
      const mapped = children
        .map(nodeFromAdf)
        .filter((child): child is PMNode => child !== null);
      const nodeAttrs =
        node.type === "heading"
          ? { level: clampLevel(attrs.level) }
          : node.type === "orderedList"
            ? { order: positiveOrder(attrs.order) }
            : node.type === "codeBlock"
              ? { language: typeof attrs.language === "string" && attrs.language !== "" ? attrs.language : null }
              : {};
      const type = nodeTypeNamed(node.type);
      if (!type) return null;
      if (mapped.length === 0 && (node.type === "bulletList" || node.type === "orderedList")) return null;
      if (mapped.length === 0 && node.type === "blockquote") return schema.node("blockquote", null, [schema.node("paragraph")]);
      try {
        return type.create(nodeAttrs, mapped);
      } catch {
        return null;
      }
    }
    case "doc": {
      const blocks = children
        .map(nodeFromAdf)
        .filter((child): child is PMNode => child !== null && child.isBlock);
      return schema.node("doc", null, blocks.length > 0 ? blocks : [schema.node("paragraph")]);
    }
    default:
      return null;
  }
}

function markTypeNamed(name: string) {
  const types: Record<string, typeof markTypes.strong | undefined> = markTypes;
  return types[name];
}

function nodeTypeNamed(name: string) {
  const types: Record<string, typeof nodeTypes.paragraph | undefined> = nodeTypes;
  return types[name];
}

function clampLevel(value: unknown): number {
  const level = Number(value);
  return Number.isFinite(level) ? Math.min(6, Math.max(1, Math.trunc(level))) : 1;
}

function positiveOrder(value: unknown): number {
  const order = Number(value);
  return Number.isFinite(order) && order > 0 ? Math.trunc(order) : 1;
}

/** Restores a ProseMirror document from the JSON kept in a draft. */
export function docFromJson(json: string | null | undefined): PMNode {
  if (!json) return emptyDoc();
  try {
    const parsed = JSON.parse(json) as unknown;
    const doc = schema.nodeFromJSON(parsed);
    return doc.type === nodeTypes.doc ? doc : emptyDoc();
  } catch {
    return emptyDoc();
  }
}

/** Builds a document from ADF JSON, for tests and the browser mock. */
export function docFromAdf(adf: unknown): PMNode {
  const parsed = typeof adf === "string" ? (JSON.parse(adf) as unknown) : adf;
  return nodeFromAdf(parsed) ?? emptyDoc();
}

function emojiText(node: PMNode): string {
  if (typeof node.attrs.text === "string" && node.attrs.text !== "") return node.attrs.text;
  return typeof node.attrs.shortName === "string" ? node.attrs.shortName : "";
}

function inlineTextOf(node: PMNode): string {
  const parts: string[] = [];
  node.forEach((child) => {
    if (child.isText) parts.push(child.text ?? "");
    else if (child.type.name === "hardBreak") parts.push("\n");
    else if (child.type.name === "emoji") parts.push(emojiText(child));
    else if (child.type.name === "inlineCard") {
      parts.push(typeof child.attrs.url === "string" ? child.attrs.url : "");
    } else if (child.content.size > 0) parts.push(inlineTextOf(child));
  });
  return parts.join("");
}

function listText(node: PMNode): string {
  const items: string[] = [];
  node.forEach((item) => {
    const parts: string[] = [];
    item.forEach((child) => {
      const text = blockText(child);
      if (text !== "") parts.push(text);
    });
    const text = parts.length > 0 ? parts.join("\n") : "";
    items.push(text === "" ? "-" : `- ${text}`);
  });
  return items.join("\n");
}

function blockText(node: PMNode): string {
  switch (node.type.name) {
    case "paragraph":
    case "heading":
    case "codeBlock":
      return inlineTextOf(node);
    case "bulletList":
    case "orderedList":
      return listText(node);
    case "blockquote": {
      const parts: string[] = [];
      node.forEach((child) => {
        const text = blockText(child);
        if (text !== "") parts.push(text);
      });
      return parts.join("\n\n");
    }
    case "rule":
      return "---";
    default:
      return inlineTextOf(node);
  }
}

/** Plain text for Tidy up: paragraphs split by blank lines, list items as "- " lines. */
export function plainTextFromDoc(doc: PMNode): string {
  const blocks: string[] = [];
  doc.forEach((child) => {
    const text = blockText(child);
    if (text !== "") blocks.push(text);
  });
  return blocks.join("\n\n").replace(/\n+$/, "");
}

/** The document's text, including emoji characters and card URLs. */
export function documentText(doc: PMNode): string {
  return doc.textBetween(0, doc.content.size, "\n", (leaf) => {
    if (leaf.type.name === "emoji") return emojiText(leaf);
    if (leaf.type.name === "inlineCard") {
      return typeof leaf.attrs.url === "string" ? leaf.attrs.url : "";
    }
    if (leaf.type.name === "hardBreak") return "\n";
    return "";
  });
}

/** Builds paragraphs from plain text, as Tidy up returns it. */
export function docFromPlainText(text: string): PMNode {
  const normalised = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const paragraphs: PMNode[] = [];
  let lines: PMNode[] = [];
  const flush = () => {
    if (lines.length === 0) return;
    paragraphs.push(schema.node("paragraph", null, lines));
    lines = [];
  };
  for (const line of normalised.split("\n")) {
    if (line.trim() === "") {
      flush();
    } else {
      if (lines.length > 0) lines.push(schema.node("hardBreak"));
      lines.push(schema.text(line));
    }
  }
  flush();
  if (paragraphs.length === 0) paragraphs.push(schema.node("paragraph"));
  return schema.node("doc", null, paragraphs);
}

export function docStateFromDoc(doc: PMNode): EditorDocState {
  return {
    json: JSON.stringify(doc.toJSON()),
    adfJson: docToAdfJson(doc),
    plainText: plainTextFromDoc(doc),
    text: documentText(doc),
  };
}

export function docStateFromJson(json: string | null | undefined): EditorDocState {
  return docStateFromDoc(docFromJson(json));
}

export function docStateFromPlainText(text: string): EditorDocState {
  return docStateFromDoc(docFromPlainText(text));
}

export function emptyDocState(): EditorDocState {
  return docStateFromDoc(emptyDoc());
}

const ADF_TEXT_MAX_DEPTH = 64;
const ADF_TEXT_MAX_NODES = 10_000;

/** Plain text from an ADF value, matching the Rust reader for cached comments.
 * Bounded in depth and node count so hostile or very large documents stop
 * cleanly, and accumulates into one string instead of repeated joins. */
export function adfPlainText(adf: unknown): string {
  let out = "";
  let nodes = 0;
  let stopped = false;
  const append = (text: string) => {
    if (text !== "") out += text;
  };
  const newline = () => {
    if (out.length > 0 && out[out.length - 1] !== "\n") out += "\n";
  };
  const walk = (raw: unknown, depth: number) => {
    if (stopped) return;
    if (depth > ADF_TEXT_MAX_DEPTH || nodes >= ADF_TEXT_MAX_NODES) {
      stopped = true;
      return;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    nodes += 1;
    const node = raw as { type?: unknown; text?: unknown; attrs?: unknown; content?: unknown };
    const type = typeof node.type === "string" ? node.type : "";
    const attrs = node.attrs && typeof node.attrs === "object" && !Array.isArray(node.attrs)
      ? (node.attrs as Record<string, unknown>)
      : {};
    if (type === "text" && typeof node.text === "string") append(node.text);
    else if (type === "hardBreak") append("\n");
    else if (type === "emoji") {
      append(typeof attrs.text === "string" ? attrs.text : typeof attrs.shortName === "string" ? attrs.shortName : "");
    } else if (type === "inlineCard" || type === "blockCard" || type === "embedCard") {
      if (typeof attrs.url === "string") append(attrs.url);
    }
    const children = Array.isArray(node.content) ? node.content : [];
    const list = type === "bulletList" || type === "orderedList";
    for (const child of children) {
      if (stopped) break;
      if (list) {
        newline();
        append("- ");
      }
      walk(child, depth + 1);
    }
    if (stopped) return;
    if (
      type === "paragraph" ||
      type === "heading" ||
      type === "codeBlock" ||
      type === "blockquote" ||
      type === "rule"
    ) {
      newline();
    }
  };
  walk(adf, 0);
  return out.trimEnd();
}

/** Convenience for tests and components that need a Mark instance. */
export function linkMark(href: string): Mark | null {
  const safe = safeHref(href);
  return safe ? markTypes.link.create({ href: safe }) : null;
}
