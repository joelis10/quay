import {
  IMAGES_TOO_LARGE_MESSAGE,
  MAX_IMAGE_COUNT,
  MAX_IMAGE_TOTAL_BYTES,
  TOO_MANY_IMAGES_MESSAGE,
  leftOutMessage,
} from "./imageLimits";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";
import { createPortal } from "react-dom";
import { DOMParser as PMDOMParser, Fragment, Node as PMNode, Slice, type Mark } from "prosemirror-model";
import {
  AllSelection,
  EditorState,
  NodeSelection,
  Selection,
  TextSelection,
  type Command,
} from "prosemirror-state";
import { EditorView, type EditorProps, type NodeView } from "prosemirror-view";
import { keymap } from "prosemirror-keymap";
import { baseKeymap, selectAll } from "prosemirror-commands";
import { closeHistory, history } from "prosemirror-history";
import type { Platform } from "../../bindings";
import { TicketCard } from "../adf/TicketCard";
import { ticketKeyFromUrl } from "../adf/ticketKey";
import { useAdfEnv } from "../adf/context";
import { markTypes, nodeTypes, normaliseLinkInput, safeHref, schema } from "./schema";
import {
  docFromJson,
  docStateFromDoc,
  type EditorDocState,
  type LocalImageInfo,
} from "./convert";
import {
  autoLinkPlugin,
  backspaceWithAutoformat,
  clearFormatting,
  enterParagraph,
  headingCommand,
  indentList,
  insertHardBreak,
  leaveCodeBlockAtEnd,
  canToggleCodeBlock,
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
import {
  attrsFor,
  attrsForVariant,
  loadEmojiCatalog,
  lookupShortcode,
  searchEmoji,
  variantFor,
  type EmojiCatalog,
  type EmojiCatalogEntry,
} from "./emojiCatalog";
import { filesFromTransfer, hasFileTransfer } from "./fileTransfer";
import { CODE_LANGUAGE_OPTIONS } from "./codeLanguages";
import { codeHighlightPlugin } from "./codeHighlightPlugin";
import {
  allowedImageWidths,
  clampToAllowedWidth,
  defaultImageWidthPct,
  formatPercent,
  normaliseImageWidthPct,
  snapImageWidthPx,
  stepImageWidth,
} from "./imageResize";
import type { EmojiSkinTone } from "./skinTone";

export type FormattingState = {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  code: boolean;
  link: boolean;
  bulletList: boolean;
  orderedList: boolean;
  quote: boolean;
  codeBlock: boolean;
  codeBlockDisabled: boolean;
};

export const EMPTY_FORMATTING_STATE: FormattingState = {
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  code: false,
  link: false,
  bulletList: false,
  orderedList: false,
  quote: false,
  codeBlock: false,
  codeBlockDisabled: false,
};

export type LocalImageAdd = LocalImageInfo & { blob: Blob };

export type RichTextEditorHandle = {
  focus: () => void;
  insertEmoji: (entry: EmojiCatalogEntry) => void;
  openLink: () => void;
  toggleBold: () => void;
  toggleItalic: () => void;
  toggleUnderline: () => void;
  toggleStrike: () => void;
  toggleCode: () => void;
  toggleBulletList: () => void;
  toggleOrderedList: () => void;
  toggleBlockquote: () => void;
  toggleCodeBlock: () => void;
  insertFiles: (files: File[]) => boolean;
};

type RichTextEditorProps = {
  /** ProseMirror document JSON. */
  value: string;
  /**
   * The document changed. `byUser` is false for the editor's own upkeep (an
   * image's width re-fitted to the composer), which shouldn't count as an edit.
   */
  onChange: (state: EditorDocState, byUser: boolean) => void;
  onSend: () => void;
  readOnly?: boolean;
  placeholder: string;
  recentEmoji: readonly string[];
  onEmojiUsed: (id: string) => void;
  skinTone: EmojiSkinTone;
  platform: Platform;
  onFormattingChange?: (state: FormattingState) => void;
  onImageAdded?: (image: LocalImageAdd) => void;
  /**
   * Vets a pasted `localImage`: the key and object URL to use if this draft
   * owns the image (a fresh key when `copy` is true), or null if it doesn't.
   */
  resolveLocalImage?: (key: string, copy: boolean) => OwnedImage | null;
  onImageRejected?: (message: string) => void;
};

type CardPortal = { id: number; url: string; dom: HTMLElement };

type CardManager = {
  add: (url: string, dom: HTMLElement) => number;
  update: (id: number, url: string) => void;
  remove: (id: number) => void;
};

type FloatingState = {
  left: number;
  top: number;
  placement: "above" | "below";
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  link: boolean;
};

type LinkDraft = {
  from: number;
  to: number;
  text: string;
  url: string;
  editing: boolean;
  error: string | null;
  left: number;
  top: number;
  placement: "above" | "below";
  focusField: "text" | "url";
};

type TypeaheadState = {
  from: number;
  to: number;
  query: string;
  options: EmojiCatalogEntry[];
  index: number;
};

type TypeaheadView = {
  left: number;
  top: number;
  options: EmojiCatalogEntry[];
  index: number;
};

class InlineCardNodeView implements NodeView {
  readonly dom: HTMLSpanElement;
  private readonly id: number;
  private readonly manager: CardManager;

  constructor(node: PMNode, manager: CardManager) {
    this.dom = document.createElement("span");
    this.dom.className = "composer-inline-card";
    this.dom.contentEditable = "false";
    this.manager = manager;
    this.id = manager.add(urlOf(node), this.dom);
  }

  update(node: PMNode): boolean {
    if (node.type.name !== "inlineCard") return false;
    this.manager.update(this.id, urlOf(node));
    return true;
  }

  destroy(): void {
    this.manager.remove(this.id);
  }

  ignoreMutation(): boolean {
    return true;
  }

  stopEvent(): boolean {
    return true;
  }
}

const IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FILENAME_BYTES = 255;
const IMAGE_REJECT_MESSAGE = "Images only, up to 10 MB";
/** Marks transactions the editor makes on its own, not the user's edits. */
const AUTO_CHANGE = "quayAutoChange";

let nextLocalImageId = 1;

/**
 * Images still being read for each editor, so two batches added close
 * together (an Attach while a drop is decoding) share the limits instead of
 * each counting only what is already in the draft.
 */
const decodingImages = new WeakMap<object, { count: number; bytes: number }>();

function isAcceptedImageFile(file: File): boolean {
  const mime = (file.type || "").trim().toLowerCase();
  return IMAGE_MIME_TYPES.has(mime) && file.size > 0 && file.size <= MAX_IMAGE_BYTES;
}

function readImageDimensions(url: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      image.onload = null;
      image.onerror = null;
      if (ok && image.naturalWidth > 0 && image.naturalHeight > 0) {
        resolve({ width: image.naturalWidth, height: image.naturalHeight });
      } else {
        reject(new Error("image"));
      }
    };
    const timer = window.setTimeout(() => finish(false), 10_000);
    image.onload = () => finish(true);
    image.onerror = () => finish(false);
    image.src = url;
  });
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

/** Cut on code point boundaries so surrogate pairs never split. */
function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let bytes = 0;
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const size = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return out;
}

function limitedFilename(name: string, maxBytes: number, suffix = ""): string {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  const tail = `${suffix}${ext}`;
  const tailBytes = utf8ByteLength(tail);
  if (tailBytes >= maxBytes) return truncateUtf8Bytes(name, maxBytes);
  return `${truncateUtf8Bytes(stem, maxBytes - tailBytes)}${tail}`;
}

/**
 * A safe, unique file name for a pasted image. Comment images are matched to
 * ticket attachments by name, so two screenshots both called "image.png" in
 * one reply become "image.png" and "image-2.png". Quotes, slashes and control
 * characters (which the upload rejects or escapes) become "-". Names are
 * bounded to 255 UTF-8 bytes on code point boundaries, keeping the extension.
 */
export function uniqueImageName(raw: string, doc: PMNode): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.trim().replace(/[\u0000-\u001f\u007f"/\\]/g, "-");
  const base = cleaned === "" || cleaned.startsWith(".") ? `pasted-image${cleaned}` : cleaned;
  const name = limitedFilename(base, MAX_FILENAME_BYTES);
  const taken = new Set<string>();
  doc.descendants((node) => {
    if (node.type === nodeTypes.localImage && typeof node.attrs.fileName === "string") {
      taken.add(node.attrs.fileName.toLowerCase());
    }
    return true;
  });
  if (!taken.has(name.toLowerCase())) return name;
  for (let n = 2; ; n += 1) {
    const candidate = limitedFilename(name, MAX_FILENAME_BYTES, `-${n}`);
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

function imageUsage(doc: PMNode): { count: number; totalBytes: number } {
  let count = 0;
  let totalBytes = 0;
  doc.descendants((node) => {
    if (node.type === nodeTypes.localImage) {
      count += 1;
      totalBytes += Number(node.attrs.size) || 0;
    }
    return true;
  });
  return { count, totalBytes };
}

/** The placeholder shows only when the document is one empty paragraph. */
function isBlankDoc(doc: PMNode): boolean {
  return (
    doc.childCount === 1 &&
    doc.firstChild?.type === nodeTypes.paragraph &&
    doc.firstChild.content.size === 0
  );
}

function formatStateOf(state: EditorState): FormattingState {
  const { from, to, empty, $from } = state.selection;
  const currentMarks = empty
    ? // An empty stored-marks array means "no marks for the next character"
      // (for example after toggling Bold off), not "use the marks here".
      (state.storedMarks ?? $from.marks())
    : null;
  const markActive = (type: (typeof markTypes)["strong"]): boolean => {
    if (empty) return currentMarks?.some((mark) => mark.type === type) ?? false;
    return state.doc.rangeHasMark(from, to, type);
  };
  const blockFrom =
    state.selection instanceof AllSelection
      ? state.doc.resolve(Math.min(from + 1, state.doc.content.size))
      : $from;
  const blockActive = (name: string): boolean => {
    for (let depth = blockFrom.depth; depth > 0; depth -= 1) {
      if (blockFrom.node(depth).type.name === name) return true;
    }
    return false;
  };
  return {
    bold: markActive(markTypes.strong),
    italic: markActive(markTypes.em),
    underline: markActive(markTypes.underline),
    strike: markActive(markTypes.strike),
    code: markActive(markTypes.code),
    link: findLinkRange(state, from, to) !== null,
    bulletList: blockActive("bulletList"),
    orderedList: blockActive("orderedList"),
    quote: blockActive("blockquote"),
    codeBlock: blockActive("codeBlock"),
    codeBlockDisabled: !canToggleCodeBlock(state),
  };
}

class CodeBlockNodeView implements NodeView {
  readonly dom: HTMLDivElement;
  readonly contentDOM: HTMLElement;
  private readonly tools: HTMLDivElement;
  private readonly select: HTMLSelectElement;
  private readonly view: EditorView;
  private readonly getPos: boolean | (() => number | undefined);
  private readonly onSelectChange: () => void;
  private readonly onSelectKeyDown: (event: KeyboardEvent) => void;

  constructor(node: PMNode, view: EditorView, getPos: boolean | (() => number | undefined)) {
    this.view = view;
    this.getPos = getPos;
    this.dom = document.createElement("div");
    this.dom.className = "composer-code-block";
    this.tools = document.createElement("div");
    this.tools.className = "composer-code-tools";
    this.tools.contentEditable = "false";
    this.tools.setAttribute("role", "group");
    this.tools.setAttribute("aria-label", "Code block language");
    this.select = document.createElement("select");
    this.select.className = "composer-code-lang";
    this.select.setAttribute("aria-label", "Code language");
    this.select.contentEditable = "false";
    this.select.tabIndex = 0;
    this.tools.append(this.select);
    this.contentDOM = document.createElement("pre");
    this.contentDOM.className = "adf-code";
    this.dom.append(this.tools, this.contentDOM);
    this.renderLanguage(node);
    this.onSelectChange = () => {
      if (!this.view.editable) return;
      const pos = this.position();
      if (typeof pos !== "number") return;
      const nodeAt = this.view.state.doc.nodeAt(pos);
      if (!nodeAt || nodeAt.type.name !== "codeBlock") return;
      const language = this.select.value === "text" ? "text" : this.select.value;
      const endPos = pos + nodeAt.nodeSize - 1;
      const tr = this.view.state.tr.setNodeMarkup(pos, undefined, {
        ...nodeAt.attrs,
        language,
      });
      tr.setSelection(TextSelection.create(tr.doc, endPos));
      this.view.dispatch(closeHistory(tr));
      this.view.focus();
    };
    this.onSelectKeyDown = (event: KeyboardEvent) => {
      if (!this.view.editable) return;
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key !== "z" && key !== "y") return;
      event.preventDefault();
      event.stopPropagation();
      const command = key === "y" || event.shiftKey ? redoHistory : undoWithAutoformat;
      command(this.view.state, this.view.dispatch, this.view);
    };
    this.select.addEventListener("change", this.onSelectChange);
    this.select.addEventListener("keydown", this.onSelectKeyDown);
  }

  private position(): number | undefined {
    try {
      const pos = typeof this.getPos === "function" ? this.getPos() : undefined;
      return typeof pos === "number" ? pos : undefined;
    } catch {
      return undefined;
    }
  }

  private renderLanguage(node: PMNode): void {
    const raw = typeof node.attrs.language === "string" ? node.attrs.language.trim() : "";
    const current = raw === "" ? "text" : raw;
    const known = CODE_LANGUAGE_OPTIONS.some((option) => option.value === current);
    const wanted = CODE_LANGUAGE_OPTIONS.length + (known ? 0 : 1);
    if (this.select.options.length !== wanted) {
      this.select.replaceChildren();
      for (const option of CODE_LANGUAGE_OPTIONS) {
        const element = document.createElement("option");
        element.value = option.value;
        // The label attribute keeps the option text out of editor.textContent.
        element.label = option.label;
        this.select.append(element);
      }
    }
    if (!known) {
      let dynamic = this.select.options[this.select.options.length - 1];
      if (!dynamic || CODE_LANGUAGE_OPTIONS.some((option) => option.value === dynamic?.value)) {
        dynamic = document.createElement("option");
        this.select.append(dynamic);
      }
      dynamic.value = current;
      dynamic.label = current;
    }
    if (this.select.value !== current) this.select.value = current;
    this.select.disabled = !this.view.editable;
  }

  update(node: PMNode): boolean {
    if (node.type.name !== "codeBlock") return false;
    this.renderLanguage(node);
    return true;
  }

  stopEvent(event: Event): boolean {
    const target = event.target as Node | null;
    return !!(
      target &&
      (target === this.tools || this.tools.contains(target) || target === this.select || this.select.contains(target))
    );
  }

  ignoreMutation(mutation: MutationRecord | { type: "selection"; target: Node }): boolean {
    const target = mutation.target as Node | null;
    return !!(
      target &&
      (target === this.tools || this.tools.contains(target) || target === this.select || this.select.contains(target))
    );
  }

  destroy(): void {
    this.select.removeEventListener("change", this.onSelectChange);
    this.select.removeEventListener("keydown", this.onSelectKeyDown);
  }
}

function editorContentWidth(element: HTMLElement): number {
  const style = window.getComputedStyle(element);
  const padding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  const inner = element.clientWidth - padding;
  if (inner > 0) return inner;
  const rect = element.getBoundingClientRect().width;
  return rect > 0 ? Math.max(0, rect - padding) : 0;
}

type ImageResizeDrag = {
  pointerId: number;
  side: "w" | "e";
  startX: number;
  startPct: number;
  currentPct: number;
  contentWidth: number;
  handle: HTMLButtonElement;
};

class LocalImageNodeView implements NodeView {
  readonly dom: HTMLDivElement;
  private readonly image: HTMLImageElement;
  private readonly remove: HTMLButtonElement;
  private readonly leftHandle: HTMLButtonElement;
  private readonly rightHandle: HTMLButtonElement;
  private readonly sizeLabel: HTMLSpanElement;
  private readonly view: EditorView;
  private readonly getPos: boolean | (() => number | undefined);
  private onRemoveClick: ((event: MouseEvent) => void) | null = null;
  private onRemoveDown: ((event: MouseEvent) => void) | null = null;
  private widthPct = 25;
  private naturalWidth = 0;
  private naturalHeight = 0;
  private contentWidth = 0;
  private allowedWidths: number[] = [...allowedImageWidths(0, 0)];
  private resizing: ImageResizeDrag | null = null;
  private resizeCleanup: (() => void) | null = null;
  private destroyed = false;
  private persistWidthScheduled = false;

  constructor(node: PMNode, view: EditorView, getPos: boolean | (() => number | undefined)) {
    this.view = view;
    this.getPos = getPos;
    this.dom = document.createElement("div");
    this.dom.className = "composer-local-image";
    this.dom.contentEditable = "false";
    this.image = document.createElement("img");
    this.image.className = "composer-local-image-img";
    this.image.draggable = false;
    this.remove = document.createElement("button");
    this.remove.type = "button";
    this.remove.className = "composer-image-remove";
    this.remove.innerHTML =
      '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="m6.5 6.5 11 11M17.5 6.5l-11 11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
    this.leftHandle = this.makeHandle("w");
    this.rightHandle = this.makeHandle("e");
    this.sizeLabel = document.createElement("span");
    this.sizeLabel.className = "composer-image-size";
    this.sizeLabel.setAttribute("aria-hidden", "true");
    this.dom.append(this.image, this.remove, this.sizeLabel, this.leftHandle, this.rightHandle);
    this.apply(node);
    this.onRemoveDown = (event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    this.onRemoveClick = (event: MouseEvent) => {
      eventStop(event);
      // Nothing changes while the composer is read-only (sending).
      if (!view.editable || typeof getPos !== "function") return;
      const pos = getPos();
      if (typeof pos !== "number") return;
      const nodeAt = view.state.doc.nodeAt(pos);
      if (!nodeAt || nodeAt.type.name !== "localImage") return;
      // Its own undo step, so undo brings back just this image.
      view.dispatch(closeHistory(view.state.tr.delete(pos, pos + nodeAt.nodeSize)));
      view.focus();
    };
    this.remove.addEventListener("mousedown", this.onRemoveDown);
    this.remove.addEventListener("click", this.onRemoveClick);
    this.leftHandle.addEventListener("pointerdown", this.onResizePointerDown);
    this.rightHandle.addEventListener("pointerdown", this.onResizePointerDown);
    this.leftHandle.addEventListener("keydown", this.onResizeKeyDown);
    this.rightHandle.addEventListener("keydown", this.onResizeKeyDown);
    this.leftHandle.addEventListener("focus", this.onHandleFocus);
    this.rightHandle.addEventListener("focus", this.onHandleFocus);
  }

  private makeHandle(side: "w" | "e"): HTMLButtonElement {
    const handle = document.createElement("button");
    handle.type = "button";
    handle.className = `composer-image-resize composer-image-resize-${side}`;
    handle.dataset.side = side;
    handle.setAttribute("role", "slider");
    handle.setAttribute("aria-valuemin", "25");
    handle.setAttribute("aria-valuemax", "100");
    handle.title = "Drag to resize";
    return handle;
  }

  private position(): number | undefined {
    try {
      const pos = typeof this.getPos === "function" ? this.getPos() : undefined;
      return typeof pos === "number" ? pos : undefined;
    } catch {
      return undefined;
    }
  }

  private selectImageNode(): void {
    if (!this.view.editable) return;
    const pos = this.position();
    if (typeof pos !== "number") return;
    const nodeAt = this.view.state.doc.nodeAt(pos);
    if (!nodeAt || nodeAt.type.name !== "localImage") return;
    const selection = this.view.state.selection;
    if (selection instanceof NodeSelection && selection.from === pos) return;
    this.view.dispatch(
      this.view.state.tr.setSelection(NodeSelection.create(this.view.state.doc, pos)),
    );
  }

  private readonly onHandleFocus = (): void => {
    this.selectImageNode();
  };

  private apply(node: PMNode): void {
    const url = typeof node.attrs.url === "string" ? node.attrs.url : "";
    const fileName = typeof node.attrs.fileName === "string" ? node.attrs.fileName : "Image";
    if (this.image.getAttribute("src") !== url) this.image.src = url;
    this.image.alt = fileName;
    this.remove.setAttribute("aria-label", `Remove ${fileName}`);
    this.remove.title = `Remove ${fileName}`;
    this.naturalWidth = Number(node.attrs.width) || 0;
    this.naturalHeight = Number(node.attrs.height) || 0;
    this.contentWidth = editorContentWidth(this.view.dom);
    this.allowedWidths = allowedImageWidths(this.naturalWidth, this.contentWidth);
    for (const handle of [this.leftHandle, this.rightHandle]) {
      handle.setAttribute("aria-label", `Resize ${fileName}`);
      handle.disabled = !this.view.editable;
    }
    const stored = normaliseImageWidthPct(node.attrs.widthPct);
    const fallback = defaultImageWidthPct(
      this.naturalWidth,
      this.contentWidth,
      this.naturalHeight,
    );
    const pct = clampToAllowedWidth(stored ?? fallback, this.allowedWidths);
    this.setPreviewWidth(pct);
    if (stored === null || Math.abs(pct - stored) > 0.0001) this.persistWidth(pct);
  }

  private persistWidth(pct: number): void {
    if (this.persistWidthScheduled) return;
    this.persistWidthScheduled = true;
    queueMicrotask(() => {
      if (this.destroyed) return;
      const pos = this.position();
      if (typeof pos !== "number") return;
      const nodeAt = this.view.state.doc.nodeAt(pos);
      if (!nodeAt || nodeAt.type.name !== "localImage") return;
      const current = normaliseImageWidthPct(nodeAt.attrs.widthPct);
      if (current !== null && Math.abs(current - pct) < 0.0001) return;
      this.view.dispatch(
        this.view.state.tr
          .setNodeMarkup(pos, undefined, { ...nodeAt.attrs, widthPct: pct })
          .setMeta(AUTO_CHANGE, true)
          .setMeta("addToHistory", false),
      );
    });
  }

  private setPreviewWidth(pct: number): void {
    this.widthPct = pct;
    // The preview is always drawn at the width that will be sent, so the
    // label, the resize handles and dragging all agree with it.
    this.dom.style.width = `${pct}%`;
    this.sizeLabel.dataset.size = `${formatPercent(pct)}%`;
    const min = this.allowedWidths[0] ?? 25;
    const max = this.allowedWidths[this.allowedWidths.length - 1] ?? 100;
    for (const handle of [this.leftHandle, this.rightHandle]) {
      handle.setAttribute("aria-valuemin", formatPercent(min));
      handle.setAttribute("aria-valuemax", formatPercent(max));
      handle.setAttribute("aria-valuenow", formatPercent(pct));
      handle.setAttribute("aria-valuetext", `${formatPercent(pct)}%`);
    }
  }

  private commitWidth(pct: number): void {
    const pos = this.position();
    if (typeof pos !== "number" || !this.view.editable) return;
    const nodeAt = this.view.state.doc.nodeAt(pos);
    if (!nodeAt || nodeAt.type.name !== "localImage") return;
    const current = normaliseImageWidthPct(nodeAt.attrs.widthPct);
    if (current !== null && Math.abs(current - pct) < 0.0001) return;
    this.view.dispatch(
      closeHistory(
        this.view.state.tr.setNodeMarkup(pos, undefined, { ...nodeAt.attrs, widthPct: pct }),
      ),
    );
  }

  private stopResize(commit: boolean): void {
    const drag = this.resizing;
    if (!drag) return;
    this.resizeCleanup?.();
    this.resizeCleanup = null;
    try {
      if (drag.handle.hasPointerCapture?.(drag.pointerId)) {
        drag.handle.releasePointerCapture(drag.pointerId);
      }
    } catch {
      // The handle may have lost capture already.
    }
    this.resizing = null;
    this.dom.classList.remove("resizing");
    if (commit && Math.abs(drag.currentPct - drag.startPct) > 0.0001) {
      this.commitWidth(drag.currentPct);
    } else {
      this.setPreviewWidth(drag.startPct);
    }
  }

  private moveResize(event: PointerEvent): void {
    const drag = this.resizing;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const startPx = (drag.startPct / 100) * drag.contentWidth;
    const targetPx = drag.side === "e" ? startPx + dx : startPx - dx;
    const pct = snapImageWidthPx(targetPx, drag.contentWidth, this.naturalWidth);
    if (Math.abs(pct - drag.currentPct) < 0.0001) return;
    drag.currentPct = pct;
    this.setPreviewWidth(pct);
  }

  private readonly onResizePointerDown = (event: PointerEvent): void => {
    if (!this.view.editable || event.button !== 0) return;
    const handle = event.currentTarget as HTMLButtonElement;
    const side = handle.dataset.side === "w" ? "w" : "e";
    const contentWidth = editorContentWidth(this.view.dom);
    if (contentWidth <= 0) return;
    event.preventDefault();
    event.stopPropagation();
    try {
      handle.setPointerCapture?.(event.pointerId);
    } catch {
      // Pointer capture isn't available everywhere (such as tests).
    }
    this.selectImageNode();
    handle.focus();
    this.stopResize(false);
    this.resizing = {
      pointerId: event.pointerId,
      side,
      startX: event.clientX,
      startPct: this.widthPct,
      currentPct: this.widthPct,
      contentWidth,
      handle,
    };
    this.dom.classList.add("resizing");
    const onMove = (moveEvent: PointerEvent) => {
      if (this.resizing?.pointerId === moveEvent.pointerId) this.moveResize(moveEvent);
    };
    const onUp = (upEvent: PointerEvent) => {
      if (this.resizing?.pointerId === upEvent.pointerId) this.stopResize(true);
    };
    const onCancel = (cancelEvent: PointerEvent) => {
      if (this.resizing?.pointerId === cancelEvent.pointerId) this.stopResize(false);
    };
    const onKey = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== "Escape" || !this.resizing) return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      keyEvent.stopImmediatePropagation();
      this.stopResize(false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey, true);
    this.resizeCleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey, true);
    };
  };

  private readonly onResizeKeyDown = (event: KeyboardEvent): void => {
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    if (mod && !event.altKey && (key === "z" || key === "y")) {
      event.preventDefault();
      event.stopPropagation();
      if (!this.view.editable) return;
      const command = key === "y" || event.shiftKey ? redoHistory : undoWithAutoformat;
      command(this.view.state, this.view.dispatch, this.view);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (this.resizing) this.stopResize(false);
      return;
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      if (!this.view.editable) return;
      const delta = event.key === "ArrowLeft" ? -1 : 1;
      const next = stepImageWidth(this.widthPct, delta, this.allowedWidths);
      if (next === null) return;
      this.commitWidth(next);
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      if (!this.view.editable) return;
      const next =
        event.key === "Home"
          ? this.allowedWidths[0]
          : this.allowedWidths[this.allowedWidths.length - 1];
      if (next === undefined) return;
      this.commitWidth(next);
      return;
    }
    // Keep every other key away from ProseMirror while the handle has focus.
    event.stopPropagation();
    if (
      event.key === "Enter" ||
      event.key === " " ||
      event.key === "Backspace" ||
      event.key === "Delete"
    ) {
      event.preventDefault();
    }
  };

  update(node: PMNode): boolean {
    if (node.type.name !== "localImage") return false;
    this.apply(node);
    return true;
  }

  stopEvent(event: Event): boolean {
    const target = event.target as Node | null;
    if (!target) return false;
    return (
      this.remove.contains(target) ||
      this.leftHandle.contains(target) ||
      this.rightHandle.contains(target)
    );
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy(): void {
    this.destroyed = true;
    this.stopResize(false);
    if (this.onRemoveDown) this.remove.removeEventListener("mousedown", this.onRemoveDown);
    if (this.onRemoveClick) this.remove.removeEventListener("click", this.onRemoveClick);
    this.leftHandle.removeEventListener("pointerdown", this.onResizePointerDown);
    this.rightHandle.removeEventListener("pointerdown", this.onResizePointerDown);
    this.leftHandle.removeEventListener("keydown", this.onResizeKeyDown);
    this.rightHandle.removeEventListener("keydown", this.onResizeKeyDown);
    this.leftHandle.removeEventListener("focus", this.onHandleFocus);
    this.rightHandle.removeEventListener("focus", this.onHandleFocus);
    this.onRemoveDown = null;
    this.onRemoveClick = null;
  }
}

function eventStop(event: Event): void {
  event.preventDefault();
  event.stopPropagation();
}

function urlOf(node: PMNode): string {
  return typeof node.attrs.url === "string" ? node.attrs.url : "";
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

function selectionPlacement(
  view: EditorView,
  wrapper: HTMLElement,
  from: number,
  to: number,
): { left: number; top: number; placement: "above" | "below" } | null {
  try {
    const rect = wrapper.getBoundingClientRect();
    const start = view.coordsAtPos(from);
    const end = view.coordsAtPos(to);
    if (!Number.isFinite(start.left) || !Number.isFinite(start.top)) {
      return { left: 130, top: 0, placement: "below" };
    }
    const left = clamp((start.left + end.left) / 2 - rect.left, 130, Math.max(130, rect.width - 130));
    const top = Math.min(start.top, end.top) - rect.top;
    const bottom = Math.max(start.bottom, end.bottom) - rect.top;
    if (top > 44) return { left, top, placement: "above" };
    return { left, top: bottom, placement: "below" };
  } catch {
    return { left: 130, top: 0, placement: "below" };
  }
}

function linkPopoverPlacement(
  view: EditorView,
  wrapper: HTMLElement,
  from: number,
  to: number,
): { left: number; top: number; placement: "above" | "below" } {
  try {
    const rect = wrapper.getBoundingClientRect();
    const start = view.coordsAtPos(from);
    const end = view.coordsAtPos(to);
    const left = clamp((start.left + end.left) / 2 - rect.left, 160, Math.max(160, rect.width - 160));
    const top = Math.min(start.top, start.bottom, end.top, end.bottom);
    const bottom = Math.max(start.top, start.bottom, end.top, end.bottom);
    if (top > 190 && Number.isFinite(top)) {
      return { left, top: top - rect.top, placement: "above" };
    }
    return { left, top: bottom - rect.top, placement: "below" };
  } catch {
    return { left: 160, top: 0, placement: "below" };
  }
}

function caretPlacement(
  view: EditorView,
  wrapper: HTMLElement,
  pos: number,
  width: number,
): { left: number; top: number } {
  try {
    const rect = wrapper.getBoundingClientRect();
    const coords = view.coordsAtPos(pos);
    if (!Number.isFinite(coords.left) || !Number.isFinite(coords.top)) {
      return { left: 12, top: 12 };
    }
    const left = clamp(coords.left - rect.left, 10, Math.max(10, rect.width - width));
    return { left, top: coords.bottom - rect.top + 4 };
  } catch {
    return { left: 12, top: 12 };
  }
}

function sameFloating(a: FloatingState | null, b: FloatingState | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.left === b.left &&
    a.top === b.top &&
    a.placement === b.placement &&
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.strike === b.strike &&
    a.code === b.code &&
    a.link === b.link
  );
}

function findLinkRange(state: EditorState, from: number, to: number): { from: number; to: number; href: string } | null {
  const linkType = markTypes.link;
  if (from !== to) {
    let found: string | null = null;
    state.doc.nodesBetween(from, to, (node) => {
      if (found !== null) return false;
      if (node.isText) {
        const mark = node.marks.find((item) => item.type === linkType);
        if (mark) found = String(mark.attrs.href ?? "");
      }
      return true;
    });
    if (found !== null) return { from, to, href: found };
  }
  const pos = from;
  const hrefAt = (position: number): string | null => {
    if (position < 0 || position > state.doc.content.size) return null;
    const marks =
      position === state.selection.from && state.storedMarks
        ? state.storedMarks
        : state.doc.resolve(position).marks();
    const mark = marks.find((item) => item.type === linkType);
    return mark ? String(mark.attrs.href ?? "") : null;
  };
  const href = hrefAt(pos) ?? hrefAt(pos - 1);
  if (href === null) return null;
  const segments: { from: number; to: number; linked: boolean }[] = [];
  state.doc.descendants((node, offset) => {
    if (!node.isText) return;
    const linked = node.marks.some(
      (mark) => mark.type === linkType && String(mark.attrs.href ?? "") === href,
    );
    segments.push({ from: offset, to: offset + node.nodeSize, linked });
  });
  let index = segments.findIndex((segment) => pos >= segment.from && pos <= segment.to);
  if (index < 0) index = segments.findIndex((segment) => pos > segment.from && pos < segment.to);
  if (index < 0) return { from: pos, to: pos, href };
  if (!segments[index]?.linked) {
    const previous = index > 0 ? segments[index - 1] : undefined;
    if (previous?.linked && previous.to === pos) index -= 1;
    else return { from: pos, to: pos, href };
  }
  let first = index;
  while (
    first > 0 &&
    segments[first - 1]?.linked &&
    segments[first - 1]?.to === segments[first]?.from
  ) {
    first -= 1;
  }
  let last = index;
  while (
    last < segments.length - 1 &&
    segments[last + 1]?.linked &&
    segments[last + 1]?.from === segments[last]?.to
  ) {
    last += 1;
  }
  const start = segments[first]?.from ?? pos;
  const end = segments[last]?.to ?? pos;
  return { from: start, to: end, href };
}

function selectionTextRange(state: EditorState): { from: number; to: number } {
  const selection = state.selection;
  if (selection instanceof AllSelection) {
    const doc = state.doc;
    if (doc.childCount === 1 && doc.firstChild?.isTextblock) {
      return { from: 1, to: 1 + doc.firstChild.content.size };
    }
    return { from: 1, to: 1 };
  }
  return { from: selection.from, to: selection.to };
}

function sliceFromPlainText(text: string): Slice | null {
  const normalised = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalised === "") return null;
  const paragraphs: PMNode[] = [];
  let lines: PMNode[] = [];
  const flush = () => {
    if (lines.length === 0) return;
    paragraphs.push(nodeTypes.paragraph.create(null, lines));
    lines = [];
  };
  for (const line of normalised.split("\n")) {
    if (line.trim() === "") {
      flush();
    } else {
      if (lines.length > 0) lines.push(nodeTypes.hardBreak.create());
      lines.push(schema.text(line));
    }
  }
  flush();
  if (paragraphs.length === 0) return null;
  return Slice.maxOpen(Fragment.fromArray(paragraphs));
}

/** What the composer knows about an image key it owns. */
export type OwnedImage = { key: string; url: string };

/**
 * Pasted content can carry `localImage` nodes (copied within the editor, or
 * HTML from elsewhere that happens to match the parse rule). Keep only images
 * this draft owns, with the draft's own object URL; drop anything else so a
 * pasted `data-url` is never loaded and an unknown key is never sent. A copy
 * of an image already in the document gets its own key (same Blob), because
 * each upload placeholder must appear exactly once.
 */
function keepOwnLocalImages(
  fragment: Fragment,
  own: (key: string, copy: boolean) => OwnedImage | null,
  taken: Set<string>,
): Fragment {
  let changed = false;
  const children: PMNode[] = [];
  fragment.forEach((node) => {
    if (node.type === nodeTypes.localImage) {
      const key = typeof node.attrs.key === "string" ? node.attrs.key : "";
      const owned = key === "" ? null : own(key, taken.has(key));
      changed = true;
      if (owned) {
        taken.add(owned.key);
        children.push(node.type.create({ ...node.attrs, key: owned.key, url: owned.url }, null, node.marks));
      }
      return;
    }
    if (node.isLeaf) {
      children.push(node);
      return;
    }
    const content = keepOwnLocalImages(node.content, own, taken);
    if (content === node.content) {
      children.push(node);
      return;
    }
    changed = true;
    // A container left empty or invalid by a dropped image is dropped too.
    if (content.childCount > 0 && node.type.validContent(content)) children.push(node.copy(content));
  });
  return changed ? Fragment.fromArray(children) : fragment;
}

function filterPastedSlice(
  slice: Slice,
  doc: PMNode,
  own: (key: string, copy: boolean) => OwnedImage | null,
): Slice {
  const taken = new Set<string>();
  doc.descendants((node) => {
    if (node.type === nodeTypes.localImage && typeof node.attrs.key === "string") taken.add(node.attrs.key);
    return true;
  });
  return new Slice(keepOwnLocalImages(slice.content, own, taken), slice.openStart, slice.openEnd);
}

const RichTextEditor = forwardRef<RichTextEditorHandle, RichTextEditorProps>(
  function RichTextEditor(
    {
      value,
      onChange,
      onSend,
      readOnly = false,
      placeholder,
      recentEmoji,
      onEmojiUsed,
      skinTone,
      platform,
      onFormattingChange,
      onImageAdded,
      resolveLocalImage,
      onImageRejected,
    },
    ref,
  ) {
    const { siteOrigin } = useAdfEnv();
    const wrapperRef = useRef<HTMLDivElement>(null);
    const mountRef = useRef<HTMLDivElement>(null);
    const viewRef = useRef<EditorView | null>(null);
    const linkPopRef = useRef<HTMLFormElement>(null);
    const lastEmittedRef = useRef<string>(value);
    const aliveRef = useRef(true);
    const readOnlyRef = useRef(readOnly);
    readOnlyRef.current = readOnly;
    const platformRef = useRef(platform);
    platformRef.current = platform;
    const skinToneRef = useRef(skinTone);
    skinToneRef.current = skinTone;
    const recentRef = useRef(recentEmoji);
    recentRef.current = recentEmoji;
    const siteOriginRef = useRef(siteOrigin);
    siteOriginRef.current = siteOrigin;
    const onChangeRef = useRef(onChange);
    onChangeRef.current = onChange;
    const onSendRef = useRef(onSend);
    onSendRef.current = onSend;
    const onEmojiUsedRef = useRef(onEmojiUsed);
    onEmojiUsedRef.current = onEmojiUsed;
    const onFormattingChangeRef = useRef(onFormattingChange);
    onFormattingChangeRef.current = onFormattingChange;
    const onImageAddedRef = useRef(onImageAdded);
    onImageAddedRef.current = onImageAdded;
    const resolveLocalImageRef = useRef(resolveLocalImage);
    resolveLocalImageRef.current = resolveLocalImage;
    const resolveOwnImage = (key: string, copy: boolean) => resolveLocalImageRef.current?.(key, copy) ?? null;
    const onImageRejectedRef = useRef(onImageRejected);
    onImageRejectedRef.current = onImageRejected;
    const insertFilesRef = useRef<((files: File[]) => boolean) | null>(null);
    const lastFormattingSigRef = useRef("");
    const localEditPendingRef = useRef(false);
    const applyingExternalRef = useRef(false);

    const [cards, setCards] = useState<CardPortal[]>([]);
    const [empty, setEmpty] = useState(() => isBlankDoc(docFromJson(value)));
    const [floating, setFloating] = useState<FloatingState | null>(null);
    const [linkDraft, setLinkDraft] = useState<LinkDraft | null>(null);
    const [typeaheadView, setTypeaheadView] = useState<TypeaheadView | null>(null);
    const linkDraftRef = useRef<LinkDraft | null>(null);
    linkDraftRef.current = linkDraft;
    const catalogRef = useRef<EmojiCatalog | null>(null);
    const catalogLoadingRef = useRef(false);
    const typeaheadRef = useRef<TypeaheadState | null>(null);
    const refreshRef = useRef<(() => void) | null>(null);
    const textInputRef = useRef<HTMLInputElement>(null);
    const urlInputRef = useRef<HTMLInputElement>(null);

    const closeTypeahead = () => {
      typeaheadRef.current = null;
      setTypeaheadView(null);
    };

    const requestCatalog = (refresh: () => void) => {
      if (catalogRef.current || catalogLoadingRef.current) return;
      catalogLoadingRef.current = true;
      loadEmojiCatalog()
        .then((loaded) => {
          catalogLoadingRef.current = false;
          if (!aliveRef.current) return;
          catalogRef.current = loaded;
          refresh();
        })
        .catch(() => {
          catalogLoadingRef.current = false;
        });
    };

    const pickEmoji = (entry: EmojiCatalogEntry, attrs: { shortName: string; id: string; text: string }) => {
      const view = viewRef.current;
      if (!view || readOnlyRef.current) return;
      const { from, to, $from } = view.state.selection;
      const tr = view.state.tr;
      if ($from.parent.type.spec.code) {
        tr.insertText(attrs.text, from, to);
      } else {
        const node = nodeTypes.emoji.create(attrs);
        tr.replaceWith(from, to, node);
        tr.setSelection(TextSelection.create(tr.doc, from + node.nodeSize));
      }
      view.dispatch(tr);
      onEmojiUsedRef.current(entry.id);
      view.focus();
    };

    const openLinkPopover = () => {
      const view = viewRef.current;
      const wrapper = wrapperRef.current;
      if (!view || !wrapper || readOnlyRef.current) return;
      closeTypeahead();
      const state = view.state;
      const { from, to } = selectionTextRange(state);
      const existing = findLinkRange(state, from, to);
      const linkFrom = existing ? existing.from : from;
      const linkTo = existing ? existing.to : to;
      const text = linkFrom === linkTo ? "" : state.doc.textBetween(linkFrom, linkTo, " ");
      const url = existing?.href ?? "";
      const coords = linkPopoverPlacement(view, wrapper, linkFrom, linkTo);
      setLinkDraft({
        from: linkFrom,
        to: linkTo,
        text,
        url,
        editing: existing !== null,
        error: null,
        left: coords.left,
        top: coords.top,
        placement: coords.placement,
        focusField: existing || text !== "" ? "url" : "text",
      });
    };

    const closeLinkPopover = (refocus = true) => {
      setLinkDraft(null);
      if (refocus) {
        const view = viewRef.current;
        if (view && !readOnlyRef.current) view.focus();
      }
    };

    const applyMarksForRange = (state: EditorState, from: number, to: number): readonly Mark[] => {
      const marks: Mark[] = [];
      state.doc.nodesBetween(from, to, (node) => {
        if (!node.isText) return true;
        for (const mark of node.marks) {
          if (mark.type === markTypes.link || mark.type === markTypes.code) continue;
          if (!marks.some((existing) => existing.type === mark.type && existing.eq(mark))) marks.push(mark);
        }
        return false;
      });
      return marks;
    };

    const applyLink = (event?: FormEvent) => {
      event?.preventDefault();
      const view = viewRef.current;
      const draft = linkDraftRef.current;
      if (!view || !draft) return;
      const url = normaliseLinkInput(draft.url);
      if (!url) {
        setLinkDraft({ ...draft, error: "Enter an http(s) or mailto link" });
        return;
      }
      const state = view.state;
      const linkType = markTypes.link;
      const linkMark = linkType.create({ href: url });
      const max = state.doc.content.size;
      const from = clamp(draft.from, 0, max);
      const to = clamp(draft.to, 0, max);
      const text = draft.text;
      if (draft.editing && text.trim() === "") {
        setLinkDraft({ ...draft, error: "Enter link text, or remove the link" });
        return;
      }
      const tr = state.tr;
      if (draft.editing) {
        const existingText = from < to ? state.doc.textBetween(from, to, " ") : "";
        tr.removeMark(from, to, linkType);
        if (text !== existingText) {
          const marks = applyMarksForRange(state, from, to);
          if (text === "") {
            tr.delete(from, to);
          } else {
            tr.replaceWith(from, to, schema.text(text, [...marks, linkMark]));
          }
          tr.setSelection(TextSelection.near(tr.doc.resolve(from + text.length)));
        } else {
          tr.addMark(from, to, linkMark);
          tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(to, tr.doc.content.size))));
        }
      } else if (from === to) {
        const display = text === "" ? url : text;
        tr.insertText(display, from);
        tr.addMark(from, from + display.length, linkMark);
        tr.setSelection(TextSelection.near(tr.doc.resolve(from + display.length)));
      } else {
        const existingText = state.doc.textBetween(from, to, " ");
        if (text === existingText) {
          tr.removeMark(from, to, linkType);
          tr.addMark(from, to, linkMark);
          tr.setSelection(TextSelection.near(tr.doc.resolve(to), -1));
        } else {
          const display = text === "" ? url : text;
          const marks = applyMarksForRange(state, from, to);
          tr.replaceWith(from, to, schema.text(display, [...marks, linkMark]));
          tr.setSelection(TextSelection.near(tr.doc.resolve(from + display.length)));
        }
      }
      view.dispatch(tr);
      setLinkDraft(null);
      if (!readOnlyRef.current) view.focus();
    };

    const removeLink = () => {
      const view = viewRef.current;
      const draft = linkDraftRef.current;
      if (!view || !draft) return;
      const max = view.state.doc.content.size;
      const from = clamp(draft.from, 0, max);
      const to = clamp(draft.to, 0, max);
      const tr = view.state.tr.removeMark(from, to, markTypes.link);
      view.dispatch(tr);
      setLinkDraft(null);
      if (!readOnlyRef.current) view.focus();
    };

    const pickTypeahead = (index: number) => {
      const view = viewRef.current;
      const state = typeaheadRef.current;
      if (!view || !state) return;
      const option = state.options[index];
      if (!option) return;
      const from = clamp(state.from, 0, view.state.doc.content.size);
      const to = clamp(state.to, 0, view.state.doc.content.size);
      const variant = variantFor(option, skinToneRef.current);
      const node = nodeTypes.emoji.create(attrsForVariant(variant));
      closeTypeahead();
      const tr = view.state.tr.replaceWith(from, to, node);
      tr.setSelection(TextSelection.create(tr.doc, from + node.nodeSize));
      view.dispatch(tr);
      onEmojiUsedRef.current(option.id);
      if (!readOnlyRef.current) view.focus();
    };

    const applyEditorCommand = (command: Command) => {
      const view = viewRef.current;
      if (!view || readOnlyRef.current) return;
      command(view.state, view.dispatch, view);
    };

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          viewRef.current?.focus();
        },
        insertEmoji: (entry: EmojiCatalogEntry) => {
          pickEmoji(entry, attrsFor(entry, skinToneRef.current));
        },
        openLink: () => {
          openLinkPopover();
        },
        toggleBold: () => applyEditorCommand(toggleBold),
        toggleItalic: () => applyEditorCommand(toggleItalic),
        toggleUnderline: () => applyEditorCommand(toggleUnderline),
        toggleStrike: () => applyEditorCommand(toggleStrike),
        toggleCode: () => applyEditorCommand(toggleCode),
        toggleBulletList: () => applyEditorCommand(toggleBulletList),
        toggleOrderedList: () => applyEditorCommand(toggleOrderedList),
        toggleBlockquote: () => applyEditorCommand(toggleBlockquote),
        toggleCodeBlock: () => applyEditorCommand(toggleCodeBlock),
        insertFiles: (files: File[]) => insertFilesRef.current?.(files) ?? false,
      }),
      // Refs and state setters keep the handle stable; the editor view outlives renders.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [],
    );

    // Creating the view once; ticket switches remount through the key prop.
    useEffect(() => {
      const mount = mountRef.current;
      const wrapper = wrapperRef.current;
      if (!mount || !wrapper) return;
      aliveRef.current = true;
      const initialDoc = docFromJson(value);
      const initialJson = JSON.stringify(initialDoc.toJSON());
      lastEmittedRef.current = initialJson;
      let alive = true;
      let nextCardId = 0;

      const cardManager: CardManager = {
        add(url, dom) {
          const id = (nextCardId += 1);
          if (alive) {
            setCards((current) => [...current, { id, url, dom }]);
          }
          return id;
        },
        update(id, url) {
          if (!alive) return;
          setCards((current) => current.map((card) => (card.id === id ? { ...card, url } : card)));
        },
        remove(id) {
          if (!alive) return;
          setCards((current) => current.filter((card) => card.id !== id));
        },
      };

      const insertImageNode = (node: PMNode, at?: number) => {
        const state = view.state;
        const max = state.doc.content.size;
        const pos = clamp(at ?? state.selection.from, 0, max);
        const $pos = state.doc.resolve(pos);
        const tr = state.tr;
        let cursorPos: number;
        if ($pos.depth >= 1) {
          const blockStart = $pos.before(1);
          const blockEnd = $pos.after(1);
          const block = $pos.node(1);
          if (block.type.name === "paragraph" && block.content.size === 0) {
            tr.replaceWith(blockStart, blockEnd, [node, nodeTypes.paragraph.create()]);
            cursorPos = blockStart + node.nodeSize + 1;
          } else if (block.isTextblock) {
            const local = pos - blockStart - 1;
            if (local <= 0) {
              tr.insert(blockStart, node);
              cursorPos = blockStart + node.nodeSize + 1;
            } else if (local >= block.content.size) {
              tr.insert(blockEnd, [node, nodeTypes.paragraph.create()]);
              cursorPos = blockEnd + node.nodeSize + 1;
            } else {
              tr.split(pos, 1);
              const insertAt = pos + 1;
              tr.insert(insertAt, node);
              cursorPos = insertAt + node.nodeSize + 1;
            }
          } else {
            tr.insert(blockEnd, [node, nodeTypes.paragraph.create()]);
            cursorPos = blockEnd + node.nodeSize + 1;
          }
        } else {
          tr.insert(pos, [node, nodeTypes.paragraph.create()]);
          cursorPos = pos + node.nodeSize + 1;
        }
        tr.setSelection(
          TextSelection.create(tr.doc, clamp(cursorPos, 0, tr.doc.content.size)),
        );
        // A pasted image is its own undo step, never merged with typing around it.
        view.dispatch(closeHistory(tr));
      };

      const insertImageFiles = (files: File[], at?: number): boolean => {
        if (files.length === 0) return false;
        // Every accepted file is reserved before any is read, in a count
        // shared with batches still decoding, so the limits hold however
        // quickly images are added.
        let decoding = decodingImages.get(view);
        if (!decoding) {
          decoding = { count: 0, bytes: 0 };
          decodingImages.set(view, decoding);
        }
        const reserved = decoding;
        const usage = imageUsage(view.state.doc);
        let count = usage.count + reserved.count;
        let bytes = usage.totalBytes + reserved.bytes;
        let rejection: string | null = null;
        let limitReason: string | null = null;
        let leftOut = 0;
        const accepted: File[] = [];
        for (const file of files) {
          if (!isAcceptedImageFile(file)) {
            if (rejection === null) rejection = IMAGE_REJECT_MESSAGE;
            continue;
          }
          if (count >= MAX_IMAGE_COUNT) {
            limitReason = TOO_MANY_IMAGES_MESSAGE;
            leftOut += 1;
            continue;
          }
          if (bytes + file.size > MAX_IMAGE_TOTAL_BYTES) {
            limitReason ??= IMAGES_TOO_LARGE_MESSAGE;
            leftOut += 1;
            continue;
          }
          count += 1;
          bytes += file.size;
          accepted.push(file);
        }
        reserved.count += accepted.length;
        reserved.bytes += accepted.reduce((sum, file) => sum + file.size, 0);
        const release = (file: File) => {
          reserved.count = Math.max(0, reserved.count - 1);
          reserved.bytes = Math.max(0, reserved.bytes - file.size);
        };
        void (async () => {
          for (const [index, file] of accepted.entries()) {
            if (!alive || viewRef.current !== view) {
              accepted.slice(index).forEach(release);
              return;
            }
            const url = URL.createObjectURL(file);
            let dimensions: { width: number; height: number };
            try {
              dimensions = await readImageDimensions(url);
            } catch {
              URL.revokeObjectURL(url);
              release(file);
              if (rejection === null) rejection = IMAGE_REJECT_MESSAGE;
              continue;
            }
            if (!alive || viewRef.current !== view) {
              URL.revokeObjectURL(url);
              accepted.slice(index).forEach(release);
              return;
            }
            // The composer became read-only (sending) while this image was
            // decoding: don't change a draft that's already on its way.
            if (readOnlyRef.current) {
              URL.revokeObjectURL(url);
              release(file);
              continue;
            }
            const key = `img-${nextLocalImageId}`;
            nextLocalImageId += 1;
            const fileName = uniqueImageName(file.name, view.state.doc);
            const mime = file.type.trim().toLowerCase();
            const widthPct = defaultImageWidthPct(
              dimensions.width,
              editorContentWidth(view.dom),
              dimensions.height,
            );
            const node = nodeTypes.localImage.create({
              url,
              fileName,
              size: file.size,
              mime,
              key,
              width: dimensions.width,
              height: dimensions.height,
              widthPct,
            });
            // In the draft now, so counted there instead.
            release(file);
            insertImageNode(node, at);
            onImageAddedRef.current?.({
              key,
              url,
              fileName,
              size: file.size,
              mime,
              width: dimensions.width,
              height: dimensions.height,
              blob: file,
            });
          }
          const message = limitReason !== null ? leftOutMessage(limitReason, leftOut) : rejection;
          if (message !== null) onImageRejectedRef.current?.(message);
        })();
        return true;
      };
      insertFilesRef.current = insertImageFiles;

      const refresh = () => {
        const view = viewRef.current;
        if (!view) return;
        const state = view.state;
        const { selection } = state;
        const $from = selection.$from;
        const nextFormatting = formatStateOf(state);
        const formattingSig = JSON.stringify(nextFormatting);
        if (formattingSig !== lastFormattingSigRef.current) {
          lastFormattingSigRef.current = formattingSig;
          onFormattingChangeRef.current?.(nextFormatting);
        }

        // Floating formatting bar for a text or select-all selection.
        if (
          !readOnlyRef.current &&
          (selection instanceof TextSelection || selection instanceof AllSelection) &&
          !selection.empty
        ) {
          const { from, to } = selection;
          const coords = selectionPlacement(view, wrapper, from, to);
          if (coords) {
            const next: FloatingState = {
              ...coords,
              bold: state.doc.rangeHasMark(from, to, markTypes.strong),
              italic: state.doc.rangeHasMark(from, to, markTypes.em),
              strike: state.doc.rangeHasMark(from, to, markTypes.strike),
              code: state.doc.rangeHasMark(from, to, markTypes.code),
              link: state.doc.rangeHasMark(from, to, markTypes.link),
            };
            setFloating((previous) => (sameFloating(previous, next) ? previous : next));
          } else {
            setFloating(null);
          }
        } else {
          setFloating(null);
        }

        // Emoji shortcode completion and typeahead.
        const inCode =
          $from.parent.type.spec.code ||
          $from.marks().some((mark) => mark.type.name === "code") ||
          (state.storedMarks ?? []).some((mark) => mark.type.name === "code");
        if (selection.empty && !inCode && $from.parent.isTextblock && !readOnlyRef.current) {
          const before = $from.parent.textBetween(0, $from.parentOffset, undefined, (leaf) => {
            if (leaf.type.name === "hardBreak") return "\n";
            return " ";
          });
          const complete = /:([a-zA-Z0-9_+-]+):$/.exec(before);
          const partial = /:([a-zA-Z0-9_+-]{2,})$/.exec(before);
          if (complete || partial || /:[a-zA-Z0-9_+-]*$/.test(before)) {
            if (!catalogRef.current) requestCatalog(() => refreshRef.current?.());
          }
          const catalog = catalogRef.current;
          if (complete && catalog) {
            const hit = lookupShortcode(catalog, complete[1] ?? "", skinToneRef.current);
            if (hit) {
              closeTypeahead();
              const from = $from.pos - complete[0].length;
              const node = nodeTypes.emoji.create(attrsForVariant(hit.variant));
              const tr = state.tr.replaceWith(from, $from.pos, node);
              tr.setSelection(TextSelection.create(tr.doc, from + node.nodeSize));
              view.dispatch(tr);
              onEmojiUsedRef.current(hit.entry.id);
              return;
            }
          }
          if (partial && catalog) {
            const recent = recentRef.current;
            const results = searchEmoji(catalog, partial[1] ?? "", recent, 8);
            if (results.length > 0) {
              const options = results.map((result) => result.entry);
              const query = partial[1] ?? "";
              const previous = typeaheadRef.current;
              const sameOptions =
                previous !== null &&
                previous.query === query &&
                previous.options.length === options.length &&
                previous.options.every((entry, index) => entry.id === options[index]?.id);
              const index = sameOptions ? clamp(previous.index, 0, options.length - 1) : 0;
              const from = $from.pos - partial[0].length;
              typeaheadRef.current = { from, to: $from.pos, query, options, index };
              const caret = caretPlacement(view, wrapper, $from.pos, 260);
              setTypeaheadView({ left: caret.left, top: caret.top, options, index });
              return;
            }
          }
          closeTypeahead();
          return;
        }
        closeTypeahead();
      };

      refreshRef.current = refresh;

      const props: EditorProps = {
        attributes: {
          class: "composer-input adf",
          role: "textbox",
          "aria-multiline": "true",
          "aria-label": "Message",
          "aria-placeholder": placeholder,
          "aria-readonly": readOnlyRef.current ? "true" : "false",
          spellcheck: "true",
          autocorrect: "off",
          autocapitalize: "off",
        },
        editable: () => !readOnlyRef.current,
        nodeViews: {
          inlineCard: (node) => new InlineCardNodeView(node, cardManager),
          localImage: (node, nodeView, getPos) =>
            new LocalImageNodeView(node, nodeView, getPos),
          codeBlock: (node, nodeView, getPos) =>
            new CodeBlockNodeView(node, nodeView, getPos),
        },

        handleDOMEvents: {
          click(_view, event) {
            const target = event.target as HTMLElement | null;
            if (target && typeof target.closest === "function" && target.closest("a")) {
              event.preventDefault();
              return true;
            }
            return false;
          },
          dragover(_view, event) {
            const data = (event as DragEvent).dataTransfer;
            if (hasFileTransfer(data)) {
              event.preventDefault();
              if (data) data.dropEffect = "copy";
              return true;
            }
            return false;
          },
          drop(nodeView, event) {
            const data = (event as DragEvent).dataTransfer;
            const files = filesFromTransfer(data);
            if (files.length === 0) return false;
            event.preventDefault();
            if (readOnlyRef.current) return true;
            let pos = nodeView.state.selection.from;
            try {
              const coords = nodeView.posAtCoords({ left: event.clientX, top: event.clientY });
              if (coords) pos = coords.pos;
            } catch {
              // Fall back to the current selection when layout isn't measurable.
            }
            insertImageFiles(files, pos);
            return true;
          },
        },
        handleKeyDown(view, event) {
          if (event.isComposing) return false;
          const key = event.key.toLowerCase();
          const active = typeaheadRef.current;
          if (active) {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const count = active.options.length;
              if (count > 0) {
                const delta = event.key === "ArrowDown" ? 1 : -1;
                active.index = (active.index + delta + count) % count;
                setTypeaheadView((previous) =>
                  previous ? { ...previous, index: active.index } : previous,
                );
              }
              return true;
            }
            if (event.key === "Enter" || event.key === "Tab") {
              event.preventDefault();
              pickTypeahead(active.index);
              return true;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              closeTypeahead();
              return true;
            }
          }
          const mod = platformRef.current === "macos" ? event.metaKey : event.ctrlKey;
          if (key === "enter" && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
            event.preventDefault();
            onSendRef.current();
            return true;
          }
          if (readOnlyRef.current) return false;
          if (
            (event.key === "ArrowDown" || event.key === "ArrowRight") &&
            !mod &&
            !event.altKey &&
            !event.shiftKey
          ) {
            if (runEditorCommand(view, leaveCodeBlockAtEnd)) {
              event.preventDefault();
              return true;
            }
          }
          if (event.key === "Enter") {
            if (mod || event.altKey) return false;
            const command = event.shiftKey ? insertHardBreak : enterParagraph;
            if (runEditorCommand(view, command)) {
              event.preventDefault();
              return true;
            }
            return false;
          }
          if (event.key === "Tab" && !mod && !event.altKey) {
            const command = event.shiftKey ? outdentList : indentList;
            if (runEditorCommand(view, command)) {
              event.preventDefault();
              return true;
            }
            return false;
          }
          if (event.key === "Backspace" && !mod && !event.altKey && !event.shiftKey) {
            if (runEditorCommand(view, backspaceWithAutoformat)) {
              event.preventDefault();
              return true;
            }
            return false;
          }
          if (mod && event.altKey) {
            const digit = codeDigit(event);
            if (digit !== null && digit >= 0 && digit <= 6) {
              const command = digit === 0 ? setNormalText : headingCommand(digit);
              if (runEditorCommand(view, command)) {
                event.preventDefault();
                return true;
              }
            }
            return false;
          }
          if (mod && key === "z") {
            const command = event.shiftKey ? redoHistory : undoWithAutoformat;
            if (runEditorCommand(view, command)) {
              event.preventDefault();
              return true;
            }
            return false;
          }
          if (mod && key === "y") {
            if (runEditorCommand(view, redoHistory)) {
              event.preventDefault();
              return true;
            }
            return false;
          }
          if (mod && event.shiftKey) {
            let command: Command | null = null;
            if (key === "s") command = toggleStrike;
            else if (key === "m") command = toggleCode;
            else if (isShiftDigit(event, 7)) command = toggleOrderedList;
            else if (isShiftDigit(event, 8)) command = toggleBulletList;
            else if (isShiftDigit(event, 9)) command = toggleBlockquote;
            if (command && runEditorCommand(view, command)) {
              event.preventDefault();
              return true;
            }
            return false;
          }
          if (mod && !event.shiftKey) {
            let command: Command | null = null;
            if (key === "a") command = selectAll;
            else if (key === "b") command = toggleBold;
            else if (key === "i") command = toggleItalic;
            else if (key === "u") command = toggleUnderline;
            else if (key === "\\") command = clearFormatting;
            if (command && runEditorCommand(view, command)) {
              event.preventDefault();
              return true;
            }
            if (key === "k") {
              event.preventDefault();
              openLinkPopover();
              return true;
            }
          }
          return false;
        },
        transformPasted(slice, view) {
          return filterPastedSlice(slice, view.state.doc, resolveOwnImage);
        },
        handlePaste(view, event) {
          if (readOnlyRef.current) return true;
          const clipboard = event.clipboardData;
          if (!clipboard) return false;
          const files = filesFromTransfer(clipboard);
          if (files.length > 0) {
            const pos = view.state.selection.from;
            insertImageFiles(files, pos);
            return true;
          }
          const plain = clipboard.getData("text/plain");
          const html = clipboard.getData("text/html");
          const state = view.state;
          const { from, to, empty, $from } = state.selection;
          if ($from.parent.type.spec.code) {
            // A code block holds its lines as text: keep every line, blank
            // lines and indentation, instead of splitting into paragraphs.
            const code = plain.replace(/\r\n?/g, "\n");
            if (code === "") return false;
            view.dispatch(state.tr.insertText(code, from, to).scrollIntoView());
            return true;
          }
          const inCode = $from.marks().some((mark) => mark.type.name === "code");
          if (inCode) {
            const slice = sliceFromPlainText(plain);
            if (!slice) return false;
            view.dispatch(state.tr.replaceSelection(slice).scrollIntoView());
            return true;
          }
          const trimmed = plain.trim();
          const singleUrl = trimmed !== "" && !/\s/.test(trimmed) ? safeHref(trimmed) : null;
          if (singleUrl) {
            const ticketKey = ticketKeyFromUrl(singleUrl, siteOriginRef.current);
            if (ticketKey) {
              const node = nodeTypes.inlineCard.create({ url: singleUrl });
              const tr = state.tr.replaceWith(from, to, node);
              tr.setSelection(TextSelection.create(tr.doc, from + node.nodeSize));
              view.dispatch(tr);
              return true;
            }
            const linkMark = markTypes.link.create({ href: singleUrl });
            if (!empty) {
              const tr = state.tr.removeMark(from, to, markTypes.link).addMark(from, to, linkMark);
              view.dispatch(tr);
              return true;
            }
            const tr = state.tr.insertText(trimmed, from, to);
            tr.addMark(from, from + trimmed.length, linkMark);
            tr.setSelection(TextSelection.near(tr.doc.resolve(from + trimmed.length)));
            view.dispatch(tr);
            return true;
          }
          if (html && html.trim() !== "") {
            try {
              const parsed = new window.DOMParser().parseFromString(html, "text/html");
              for (const selector of ["script", "style", "noscript", "iframe", "object", "embed", "meta", "link", "title"]) {
                parsed.body.querySelectorAll(selector).forEach((element) => element.remove());
              }
              const slice = filterPastedSlice(
                PMDOMParser.fromSchema(schema).parseSlice(parsed.body, {
                  preserveWhitespace: "full",
                }),
                state.doc,
                resolveOwnImage,
              );
              if (slice.content.size > 0) {
                view.dispatch(state.tr.replaceSelection(slice).scrollIntoView());
                return true;
              }
            } catch {
              // Fall through to plain text.
            }
          }
          const slice = sliceFromPlainText(plain);
          if (!slice) return plain === "";
          view.dispatch(state.tr.replaceSelection(slice).scrollIntoView());
          return true;
        },
      };

      const editorState = EditorState.create({
        doc: initialDoc,
        plugins: [
          history(),
          markdownInputRules(),
          autoLinkPlugin(),
          keymap(baseKeymap),
          codeHighlightPlugin(),
        ],
      });
      const view = new EditorView(mount, {
        ...props,
        state: editorState,
        dispatchTransaction(tr) {
          const next = view.state.apply(tr);
          view.updateState(next);
          if (tr.docChanged) {
            if (!applyingExternalRef.current) localEditPendingRef.current = true;
            // Removed images keep their Blob and object URL: undo, or cut then
            // paste, can bring the node back. The composer releases images the
            // draft no longer uses when it unmounts or the draft is sent.
            const stateAfter = view.state;
            lastEmittedRef.current = JSON.stringify(stateAfter.doc.toJSON());
            setEmpty(isBlankDoc(stateAfter.doc));
            onChangeRef.current(docStateFromDoc(stateAfter.doc), tr.getMeta(AUTO_CHANGE) !== true);
          }
          refresh();
        },
      });
      viewRef.current = view;
      refresh();

      return () => {
        alive = false;
        aliveRef.current = false;
        refreshRef.current = null;
        insertFilesRef.current = null;
        viewRef.current = null;
        view.destroy();
      };
      // The view lives for the life of this mounted editor; ticket switches remount it.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Sync external changes such as clearing after a send or replacing via Tidy up.
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      if (value === lastEmittedRef.current) {
        localEditPendingRef.current = false;
        return;
      }
      // A prop from before the latest local transaction can still be committed
      // after it; never let that stale value overwrite the edit.
      if (localEditPendingRef.current) return;
      const current = JSON.stringify(view.state.doc.toJSON());
      if (value === current) return;
      const nextDoc = docFromJson(value);
      const nextJson = JSON.stringify(nextDoc.toJSON());
      if (nextJson === current) {
        lastEmittedRef.current = nextJson;
        return;
      }
      applyingExternalRef.current = true;
      try {
        const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, nextDoc.content);
        tr.setSelection(Selection.atStart(tr.doc));
        view.dispatch(tr);
      } finally {
        applyingExternalRef.current = false;
      }
      lastEmittedRef.current = nextJson;
    }, [value]);

    // Read-only while sending or running a preset, like the old textarea.
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.setProps({ editable: () => !readOnly });
      view.dom.setAttribute("aria-readonly", readOnly ? "true" : "false");
      view.dom.querySelectorAll<HTMLSelectElement>(".composer-code-lang").forEach((select) => {
        select.disabled = readOnly;
      });
      if (readOnly) {
        setFloating(null);
        closeTypeahead();
        setLinkDraft(null);
      }
    }, [readOnly]);

    // Link popover: close on Escape or a click outside it.
    useEffect(() => {
      if (linkDraft === null) return;
      const onKey = (event: KeyboardEvent) => {
        if (event.key === "Escape" && !event.defaultPrevented) {
          event.preventDefault();
          closeLinkPopover();
        }
      };
      const onOutside = (event: MouseEvent) => {
        const target = event.target as Node | null;
        if (!target) return;
        if (linkPopRef.current?.contains(target)) return;
        closeLinkPopover(false);
      };
      document.addEventListener("keydown", onKey);
      document.addEventListener("mousedown", onOutside, true);
      return () => {
        document.removeEventListener("keydown", onKey);
        document.removeEventListener("mousedown", onOutside, true);
      };
      // Only re-arm when opening or closing the popover.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [linkDraft !== null]);

    const runBar = (command: Command) => {
      const view = viewRef.current;
      if (!view || readOnlyRef.current) return;
      command(view.state, view.dispatch, view);
    };

    const ticketCardFor = (url: string) => {
      const key = ticketKeyFromUrl(url, siteOrigin);
      if (!key) return <span className="composer-card-url">{url}</span>;
      return <TicketCard ticketKey={key} href={url} />;
    };

    const liveTypeahead = typeaheadView;
    const barStyle: CSSProperties | undefined = floating
      ? { left: floating.left, top: floating.top }
      : undefined;
    const linkStyle: CSSProperties | undefined = linkDraft
      ? { left: linkDraft.left, top: linkDraft.top }
      : undefined;

    return (
      <div className="composer-editor" ref={wrapperRef}>
        <div ref={mountRef} className="composer-mount" />
        {empty ? (
          <span className="composer-placeholder" aria-hidden="true">
            {placeholder}
          </span>
        ) : null}
        {cards.map((card) =>
          createPortal(ticketCardFor(card.url), card.dom, card.id),
        )}
        {floating && !linkDraft ? (
          <div
            className={`composer-format-bar ${floating.placement}`}
            role="toolbar"
            aria-label="Formatting"
            style={barStyle}
            data-placement={floating.placement}
          >
            <button
              type="button"
              className="fmt-btn"
              aria-label="Bold"
              title="Bold"
              aria-pressed={floating.bold}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => runBar(toggleBold)}
            >
              <b>B</b>
            </button>
            <button
              type="button"
              className="fmt-btn"
              aria-label="Italic"
              title="Italic"
              aria-pressed={floating.italic}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => runBar(toggleItalic)}
            >
              <i>I</i>
            </button>
            <button
              type="button"
              className="fmt-btn"
              aria-label="Strikethrough"
              title="Strikethrough"
              aria-pressed={floating.strike}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => runBar(toggleStrike)}
            >
              <s>S</s>
            </button>
            <button
              type="button"
              className="fmt-btn"
              aria-label="Code"
              title="Code"
              aria-pressed={floating.code}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => runBar(toggleCode)}
            >
              <span className="fmt-code">{"</>"}</span>
            </button>
            <button
              type="button"
              className="fmt-btn"
              aria-label="Link"
              title="Link"
              aria-pressed={floating.link}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => openLinkPopover()}
            >
              <span className="fmt-link">Link</span>
            </button>
          </div>
        ) : null}
        {linkDraft ? (
          <form
            ref={linkPopRef}
            className={`composer-link-pop ${linkDraft.placement}`}
            role="dialog"
            aria-label="Link"
            style={linkStyle}
            onSubmit={applyLink}
          >
            <label>
              <span>Text</span>
              <input
                ref={textInputRef}
                className="inp"
                aria-label="Text"
                value={linkDraft.text}
                autoFocus={linkDraft.focusField === "text"}
                onChange={(event) =>
                  setLinkDraft((current) =>
                    current ? { ...current, text: event.target.value, error: null } : current,
                  )
                }
              />
            </label>
            <label>
              <span>URL</span>
              <input
                ref={urlInputRef}
                className="inp"
                aria-label="URL"
                value={linkDraft.url}
                autoFocus={linkDraft.focusField === "url"}
                onChange={(event) =>
                  setLinkDraft((current) =>
                    current ? { ...current, url: event.target.value, error: null } : current,
                  )
                }
              />
            </label>
            {linkDraft.error ? (
              <span className="composer-link-error" role="alert">
                {linkDraft.error}
              </span>
            ) : null}
            <div className="composer-link-actions">
              <button type="submit" className="btn primary sm">
                Apply
              </button>
              {linkDraft.editing ? (
                <button type="button" className="btn ghost sm" onClick={removeLink}>
                  Remove link
                </button>
              ) : null}
              <button type="button" className="btn ghost sm" onClick={() => closeLinkPopover()}>
                Cancel
              </button>
            </div>
          </form>
        ) : null}
        {liveTypeahead && liveTypeahead.options.length > 0 ? (
          <div
            className="emoji-typeahead"
            role="listbox"
            aria-label="Emoji suggestions"
            style={{ left: liveTypeahead.left, top: liveTypeahead.top }}
          >
            {liveTypeahead.options.map((entry, index) => {
              const variant = variantFor(entry, skinTone);
              return (
                <div
                  key={entry.id}
                  role="option"
                  aria-selected={index === liveTypeahead.index}
                  className="emoji-typeahead-item"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => pickTypeahead(index)}
                >
                  <span className="emoji-typeahead-char" aria-hidden="true">
                    {variant.text}
                  </span>
                  <span className="emoji-typeahead-name">{variant.shortName}</span>
                  <span className="emoji-typeahead-label">{entry.label}</span>
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    );
  },
);

function runEditorCommand(view: EditorView, command: Command): boolean {
  return command(view.state, view.dispatch, view);
}

function codeDigit(event: KeyboardEvent): number | null {
  const match = /^Digit([0-9])$/.exec(event.code);
  if (match) return Number(match[1]);
  if (/^[0-9]$/.test(event.key)) return Number(event.key);
  return null;
}

function isShiftDigit(event: KeyboardEvent, digit: number): boolean {
  if (event.code === `Digit${digit}`) return true;
  if (event.key === String(digit)) return true;
  return event.key === `!@#$%^&*()`.charAt(digit - 1);
}

export { RichTextEditor };
