import {
  InputRule,
  inputRules,
  textblockTypeInputRule,
  undoInputRule,
  wrappingInputRule,
} from "prosemirror-inputrules";
import type { MarkType, NodeType } from "prosemirror-model";
import {
  AllSelection,
  Plugin,
  Selection,
  TextSelection,
  type Command,
  type EditorState,
  type Transaction,
} from "prosemirror-state";
import {
  chainCommands,
  createParagraphNear,
  deleteSelection,
  joinBackward,
  lift,
  liftEmptyBlock,
  newlineInCode,
  selectNodeBackward,
  setBlockType,
  splitBlock,
  toggleMark,
  wrapIn,
} from "prosemirror-commands";
import { redo, undo } from "prosemirror-history";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { codeFenceLanguage } from "./codeLanguages";
import { markTypes, nodeTypes, safeHref } from "./schema";

export { codeFenceLanguage } from "./codeLanguages";

const listItem: NodeType = nodeTypes.listItem;
const bulletList: NodeType = nodeTypes.bulletList;
const orderedList: NodeType = nodeTypes.orderedList;
const blockquote: NodeType = nodeTypes.blockquote;
const codeBlock: NodeType = nodeTypes.codeBlock;
const heading: NodeType = nodeTypes.heading;
const paragraph: NodeType = nodeTypes.paragraph;

function ancestorType(state: EditorState, type: NodeType): boolean {
  const selection = state.selection;
  const positions =
    selection instanceof AllSelection
      ? [selection.$from.pos, Math.min(selection.from + 1, state.doc.content.size)]
      : [selection.$from.pos];
  for (const position of positions) {
    const $pos = state.doc.resolve(Math.max(0, Math.min(position, state.doc.content.size)));
    for (let depth = $pos.depth; depth > 0; depth -= 1) {
      if ($pos.node(depth).type === type) return true;
    }
  }
  return false;
}

function unwrapAllOfType(state: EditorState, type: NodeType): Command {
  return (_state, dispatch) => {
    const tr = state.tr;
    const ranges: { from: number; to: number; node: import("prosemirror-model").Node }[] = [];
    state.doc.forEach((node, offset) => {
      if (node.type === type) ranges.push({ from: offset, to: offset + node.nodeSize, node });
    });
    if (ranges.length === 0) return false;
    for (const { from, to, node } of ranges.reverse()) {
      const blocks: import("prosemirror-model").Node[] = [];
      if (type === blockquote) {
        node.forEach((child) => blocks.push(child));
      } else {
        node.forEach((item) => item.forEach((child) => blocks.push(child)));
      }
      tr.replaceWith(from, to, blocks.length > 0 ? blocks : [paragraph.create()]);
    }
    tr.setSelection(Selection.near(tr.doc.resolve(Math.min(1, tr.doc.content.size))));
    dispatch?.(tr);
    return true;
  };
}

function toggleList(type: NodeType): Command {
  return (state, dispatch, view) => {
    if (ancestorType(state, type)) {
      if (state.selection instanceof AllSelection) {
        return unwrapAllOfType(state, type)(state, dispatch, view);
      }
      return liftListItem(listItem)(state, dispatch, view);
    }
    return wrapInList(type)(state, dispatch, view);
  };
}

const toggleQuote: Command = (state, dispatch, view) => {
  if (ancestorType(state, blockquote)) {
    if (state.selection instanceof AllSelection) {
      return unwrapAllOfType(state, blockquote)(state, dispatch, view);
    }
    return lift(state, dispatch);
  }
  return wrapIn(blockquote)(state, dispatch, view);
};

function toggleHeading(level: number): Command {
  return (state, dispatch, view) => {
    const { $from } = state.selection;
    if ($from.parent.type === heading && Number($from.parent.attrs.level) === level) {
      return setBlockType(paragraph)(state, dispatch, view);
    }
    return setBlockType(heading, { level })(state, dispatch, view);
  };
}

export const clearFormatting: Command = (state, dispatch) => {
  const { from, to, empty, $from } = state.selection;
  const tr = state.tr;
  if (empty) {
    tr.setStoredMarks([]);
  } else {
    for (const mark of Object.values(markTypes)) {
      tr.removeMark(from, to, mark);
    }
  }
  if ($from.parent.type === heading || $from.parent.type === blockquote) {
    tr.setBlockType($from.before(), $from.after(), paragraph);
  }
  if (dispatch) dispatch(tr);
  return true;
};

export const insertHardBreak: Command = (state, dispatch) => {
  const { $from } = state.selection;
  if ($from.parent.type.spec.code) {
    if (dispatch) dispatch(state.tr.insertText("\n"));
    return true;
  }
  if (dispatch) {
    dispatch(state.tr.replaceSelectionWith(nodeTypes.hardBreak.create()).scrollIntoView());
  }
  return true;
};

type FenceUndo = {
  codeFence: true;
  transform: Transaction;
  paragraphStart: number;
  text: string;
};

function codeFenceUndoOf(state: EditorState): FenceUndo | null {
  for (const plugin of state.plugins) {
    if (!plugin.spec.isInputRules) continue;
    const stored = plugin.getState(state) as Partial<FenceUndo> | null;
    if (stored?.codeFence && stored.transform && typeof stored.text === "string") {
      return stored as FenceUndo;
    }
  }
  return null;
}

function undoCodeFence(state: EditorState, payload: FenceUndo): Transaction {
  const tr = state.tr;
  const steps = payload.transform.steps;
  const docs = payload.transform.docs;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    const doc = docs[index];
    if (step && doc) tr.step(step.invert(doc));
  }
  const cursor = Math.min(
    payload.paragraphStart + 1 + payload.text.length,
    tr.doc.content.size,
  );
  tr.setSelection(TextSelection.near(tr.doc.resolve(cursor), -1));
  tr.setStoredMarks([]);
  return tr;
}

/** ``` optionally followed by a plain-word language, then Enter. */
export const convertCodeFenceParagraph: Command = (state, dispatch) => {
  const selection = state.selection;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  const { $from } = selection;
  if ($from.parent.type !== paragraph) return false;
  if ($from.parentOffset !== $from.parent.content.size) return false;
  const text = $from.parent.textContent;
  const match = /^```[ \t]*(\S*)[ \t]*$/.exec(text);
  if (!match) return false;
  const paragraphStart = $from.before($from.depth);
  const paragraphEnd = $from.after($from.depth);
  const parent = $from.node($from.depth - 1);
  if (!parent.canReplaceWith($from.index($from.depth - 1), $from.index($from.depth - 1) + 1, codeBlock)) {
    return false;
  }
  const language = codeFenceLanguage(match[1] ?? "");
  const tr = state.tr.replaceWith(
    paragraphStart,
    paragraphEnd,
    codeBlock.create({ language }),
  );
  tr.setSelection(TextSelection.create(tr.doc, paragraphStart + 1));
  const rules = state.plugins.find((plugin) => plugin.spec.isInputRules);
  if (rules) {
    const payload: FenceUndo = { codeFence: true, transform: tr, paragraphStart, text };
    tr.setMeta(rules, payload);
  }
  if (dispatch) dispatch(tr);
  return true;
};

/** Each line of a code block becomes its own paragraph when turned back into prose. */
function paragraphsFromCodeBlock(state: EditorState, node: import("prosemirror-model").Node): import("prosemirror-model").Node[] {
  const lines = node.textContent.split("\n");
  return lines.map((line) =>
    paragraph.create(null, line === "" ? [] : [state.schema.text(line)]),
  );
}

function cursorInSplitParagraphs(
  before: number,
  paragraphs: readonly import("prosemirror-model").Node[],
  offset: number,
): number {
  let remaining = Math.max(0, offset);
  let cursor = before;
  for (const line of paragraphs) {
    const lineLength = line.content.size;
    if (remaining <= lineLength) return cursor + 1 + remaining;
    remaining -= lineLength + 1;
    cursor += line.nodeSize;
  }
  return cursor + 1;
}

function replaceCodeBlockWithParagraphs(
  state: EditorState,
  before: number,
  node: import("prosemirror-model").Node,
  offset: number,
): Transaction {
  const paragraphs = paragraphsFromCodeBlock(state, node);
  const tr = state.tr.replaceWith(before, before + node.nodeSize, paragraphs);
  const cursor = cursorInSplitParagraphs(before, paragraphs, offset);
  tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(cursor, tr.doc.content.size)), -1));
  return tr;
}

function convertCodeBlockSelection(state: EditorState): Transaction | null {
  const selection = state.selection;
  const $from = selection.$from;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const node = $from.node(depth);
    if (node.type === codeBlock) {
      const before = $from.before(depth);
      const offset = Math.max(0, Math.min(selection.from - (before + 1), node.content.size));
      return replaceCodeBlockWithParagraphs(state, before, node, offset);
    }
  }
  if (!(selection instanceof AllSelection)) return null;
  const ranges: { before: number; node: import("prosemirror-model").Node }[] = [];
  state.doc.descendants((node, offset) => {
    if (node.type === codeBlock) ranges.push({ before: offset, node });
    return true;
  });
  if (ranges.length === 0) return null;
  const tr = state.tr;
  for (const { before, node } of ranges.reverse()) {
    tr.replaceWith(before, before + node.nodeSize, paragraphsFromCodeBlock(state, node));
  }
  tr.setSelection(Selection.near(tr.doc.resolve(Math.min(1, tr.doc.content.size))));
  return tr;
}

/** Backspace at offset 0 of a code block turns it back into paragraphs, one per line. */
export const backspaceInCodeBlock: Command = (state, dispatch) => {
  const selection = state.selection;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  const { $from } = selection;
  if ($from.parent.type !== codeBlock || $from.parentOffset !== 0) return false;
  const before = $from.before($from.depth);
  const tr = replaceCodeBlockWithParagraphs(state, before, $from.parent, 0);
  if (dispatch) dispatch(tr);
  return true;
};

/**
 * Enter at the end of a code block that already ends with two newlines (the
 * third Enter) trims the blank lines and puts a paragraph after the block.
 */
export const exitCodeBlockOnEnter: Command = (state, dispatch) => {
  const selection = state.selection;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  const { $from } = selection;
  if ($from.parent.type !== codeBlock) return false;
  if ($from.parentOffset !== $from.parent.content.size) return false;
  const text = $from.parent.textContent;
  if (!text.endsWith("\n\n")) return false;
  const trimmed = text.replace(/\n+$/, "");
  const before = $from.before($from.depth);
  const after = $from.after($from.depth);
  const nextCode = codeBlock.create(
    $from.parent.attrs,
    trimmed === "" ? [] : [state.schema.text(trimmed)],
  );
  const nextParagraph = paragraph.create();
  const tr = state.tr.replaceWith(before, after, [nextCode, nextParagraph]);
  tr.setSelection(TextSelection.create(tr.doc, before + nextCode.nodeSize + 1));
  if (dispatch) dispatch(tr);
  return true;
};

/** ArrowDown or ArrowRight at the very end of a last code block. */
export const leaveCodeBlockAtEnd: Command = (state, dispatch) => {
  const selection = state.selection;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  const { $from } = selection;
  if ($from.parent.type !== codeBlock || $from.parentOffset !== $from.parent.content.size) {
    return false;
  }
  if ($from.depth !== 1) return false;
  if ($from.index(0) !== state.doc.childCount - 1) return false;
  if ($from.after(1) !== state.doc.content.size) return false;
  const paragraphPos = state.doc.content.size;
  const tr = state.tr.insert(paragraphPos, paragraph.create());
  tr.setSelection(TextSelection.create(tr.doc, paragraphPos + 1));
  if (dispatch) dispatch(tr);
  return true;
};

/** Backspace at the start of the first paragraph in a quote lifts it out. */
export const backspaceQuoteStart: Command = (state, dispatch, view) => {
  const selection = state.selection;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  const { $from } = selection;
  if ($from.parent.type !== paragraph || $from.parentOffset !== 0) return false;
  if ($from.depth < 2 || $from.node(-1).type !== blockquote) return false;
  if ($from.index($from.depth - 1) !== 0) return false;
  return lift(state, dispatch, view);
};

/** Backspace in an empty first list item at the start of the document. */
export const backspaceEmptyListStart: Command = (state, dispatch, view) => {
  const selection = state.selection;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  const { $from } = selection;
  if ($from.parent.type !== paragraph || $from.parentOffset !== 0) return false;
  if ($from.parent.content.size !== 0) return false;
  if ($from.depth !== 3 || $from.node(-1).type !== listItem) return false;
  const list = $from.node(-2);
  if (list.type !== bulletList && list.type !== orderedList) return false;
  if ($from.index(0) !== 0 || $from.index(1) !== 0) return false;
  if ($from.node(-1).childCount !== 1) return false;
  return liftListItem(listItem)(state, dispatch, view);
};

/** Enter in an empty quote paragraph leaves the quote with a paragraph after. */
export const exitQuoteOnEnter: Command = (state, dispatch) => {
  const selection = state.selection;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  const { $from } = selection;
  if ($from.parent.type !== paragraph || $from.parent.content.size !== 0) return false;
  if ($from.depth < 2 || $from.node(-1).type !== blockquote) return false;

  let quoteDepth = -1;
  for (let depth = $from.depth - 1; depth > 0; depth -= 1) {
    if ($from.node(depth).type === blockquote) {
      quoteDepth = depth;
      break;
    }
  }
  if (quoteDepth < 0) return false;
  const paragraphFrom = $from.before($from.depth);
  const paragraphTo = $from.after($from.depth);
  const quoteFrom = $from.before(quoteDepth);
  const quoteTo = $from.after(quoteDepth);
  const quote = $from.node(quoteDepth);
  const tr = state.tr;
  if (quote.childCount === 1) {
    tr.replaceWith(quoteFrom, quoteTo, paragraph.create());
    tr.setSelection(TextSelection.create(tr.doc, quoteFrom + 1));
  } else {
    tr.delete(paragraphFrom, paragraphTo);
    const insertAt = quoteTo - (paragraphTo - paragraphFrom);
    tr.insert(insertAt, paragraph.create());
    tr.setSelection(TextSelection.create(tr.doc, insertAt + 1));
  }
  if (dispatch) dispatch(tr);
  return true;
};

export const enterInList: Command = (state, dispatch, view) => {
  const { $from } = state.selection;
  let inItem = false;
  let empty = false;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const node = $from.node(depth);
    if (node.type === listItem) {
      inItem = true;
      const first = node.firstChild;
      empty =
        node.textContent.trim() === "" &&
        node.childCount === 1 &&
        first !== null &&
        first.type === paragraph &&
        first.content.size === 0;
      break;
    }
  }
  if (!inItem) return false;
  if (empty) return liftListItem(listItem)(state, dispatch, view);
  return splitListItem(listItem)(state, dispatch, view);
};

export const enterParagraph: Command = chainCommands(
  enterInList,
  exitQuoteOnEnter,
  exitCodeBlockOnEnter,
  convertCodeFenceParagraph,
  newlineInCode,
  createParagraphNear,
  liftEmptyBlock,
  splitBlock,
);

export const undoWithAutoformat: Command = (state, dispatch, view) => {
  const fence = codeFenceUndoOf(state);
  if (fence) {
    if (dispatch) dispatch(undoCodeFence(state, fence));
    return true;
  }
  if (undoInputRule(state, dispatch)) return true;
  return undo(state, dispatch, view);
};

export const redoHistory = redo;

export const backspaceWithAutoformat: Command = (state, dispatch, view) => {
  const fence = codeFenceUndoOf(state);
  if (fence) {
    if (dispatch) dispatch(undoCodeFence(state, fence));
    return true;
  }
  // Lift an empty first list item before undoing its markdown input rule, so
  // `1. ` or `- ` followed by Backspace leaves an empty paragraph rather than
  // restoring the literal marker text.
  if (backspaceEmptyListStart(state, dispatch, view)) return true;
  if (undoInputRule(state, dispatch)) return true;
  return chainCommands(
    backspaceInCodeBlock,
    backspaceQuoteStart,
    deleteSelection,
    joinBackward,
    selectNodeBackward,
  )(state, dispatch, view);
};

export const toggleBold = toggleMark(markTypes.strong);
export const toggleItalic = toggleMark(markTypes.em);
export const toggleUnderline = toggleMark(markTypes.underline);
export const toggleStrike = toggleMark(markTypes.strike);
export const toggleCode = toggleMark(markTypes.code);
export const toggleOrderedList = toggleList(orderedList);
export const toggleBulletList = toggleList(bulletList);
export const toggleBlockquote = toggleQuote;
export const setNormalText: Command = (state, dispatch, view) => {
  if (ancestorType(state, codeBlock)) {
    const tr = convertCodeBlockSelection(state);
    if (!tr) return false;
    if (dispatch) dispatch(tr);
    return true;
  }
  return setBlockType(paragraph)(state, dispatch, view);
};
export function canToggleCodeBlock(state: EditorState): boolean {
  if (ancestorType(state, codeBlock)) return true;
  return setBlockType(codeBlock)(state);
}
export const toggleCodeBlock: Command = (state, dispatch, view) => {
  if (ancestorType(state, codeBlock)) {
    const tr = convertCodeBlockSelection(state);
    if (!tr) return false;
    if (dispatch) dispatch(tr);
    return true;
  }
  return setBlockType(codeBlock)(state, dispatch, view);
};
export const indentList = sinkListItem(listItem);
export const outdentList = liftListItem(listItem);
export const headingCommand = toggleHeading;

function markRule(regex: RegExp, markType: MarkType, delimiterLength: number): InputRule {
  return new InputRule(
    regex,
    (state, match, _start, end, text) => {
      const inner = match[1] ?? "";
      if (inner === "") return null;
      const removeLength = delimiterLength * 2 + inner.length - text.length;
      const from = end - removeLength;
      if (from < 0) return null;
      const innerStart = Math.min(from + delimiterLength, state.doc.content.size);
      const existing = state.doc
        .resolve(innerStart)
        .marks()
        .filter((mark) => mark.type !== markType);
      const tr = state.tr.delete(from, end);
      tr.insert(from, state.schema.text(inner, [...existing, markType.create()]));
      // The closing delimiter ends the formatting, so typing continues plain.
      tr.setStoredMarks([]);
      return tr;
    },
    { inCode: false, inCodeMark: false },
  );
}

export function markdownInputRules(): Plugin {
  const rules = [
    markRule(/(?:^|[^*])\*\*([^*\s](?:[^*]*[^*\s])?)\*\*$/, markTypes.strong, 2),
    markRule(/(?:^|[^~])~~([^~\s](?:[^~]*[^~\s])?)~~$/, markTypes.strike, 2),
    markRule(/(?:^|[^`])`([^`\s](?:[^`]*[^`\s])?)`$/, markTypes.code, 1),
    markRule(/(?:^|[^*])\*([^*\s](?:[^*]*[^*\s])?)\*$/, markTypes.em, 1),
    markRule(/(?:^|[^\w_])_([^_\s](?:[^_]*[^_\s])?)_$/, markTypes.em, 1),
    new InputRule(
      /^---$/,
      (state, match, start, end, text) => {
        const $start = state.doc.resolve(start);
        const parent = $start.parent;
        const existingLength = match[0].length - text.length;
        if (
          parent.content.size !== existingLength ||
          start !== $start.start() ||
          end !== $start.end()
        ) {
          return null;
        }
        const from = $start.before();
        const to = $start.after();
        const ruleNode = nodeTypes.rule.create();
        const tr = state.tr.replaceWith(from, to, [ruleNode, paragraph.create()]);
        const inside = from + ruleNode.nodeSize + 1;
        tr.setSelection(Selection.near(tr.doc.resolve(Math.min(inside, tr.doc.content.size))));
        return tr;
      },
      { inCode: false, inCodeMark: false },
    ),
    textblockTypeInputRule(/^(#{1,6})\s$/, heading, (match) => ({ level: match[1]?.length ?? 1 })),
    wrappingInputRule(/^\s*([-+*])\s$/, bulletList, undefined, () => true),
    wrappingInputRule(
      /^(\d+)\.\s$/,
      orderedList,
      (match) => ({ order: Number(match[1]) || 1 }),
      (match, node) => node.childCount + Number(node.attrs.order) === Number(match[1]),
    ),
    wrappingInputRule(/^\s*>\s$/, blockquote, undefined, () => true),
  ];
  return inputRules({ rules });
}

/** Turns a bare http(s) URL at the cursor into a link, as it is typed. */
export function autoLinkPlugin(): Plugin {
  return new Plugin({
    appendTransaction(transactions, _oldState, newState) {
      if (!transactions.some((tr) => tr.docChanged)) return null;
      const { selection } = newState;
      if (!selection.empty) return null;
      const { $from } = selection;
      if ($from.parent.type.spec.code) return null;
      const linkType = markTypes.link;
      if (!linkType) return null;
      const before = $from.parent.textBetween(0, $from.parentOffset, undefined, (leaf) => {
        if (leaf.type.name === "hardBreak") return "\n";
        return " ";
      });
      // Link only once the URL is finished, usually when a space is typed.
      const match = /(https?:\/\/[^\s<>"']+)(\s+)$/.exec(before);
      if (!match) return null;
      const raw = match[1] ?? "";
      let url = raw;
      while (/[.,;:!?)\]}]+$/.test(url)) url = url.slice(0, -1);
      if (url.length <= "https://".length) return null;
      const href = safeHref(url);
      if (!href) return null;
      const urlStart = $from.start() + match.index;
      const urlEnd = urlStart + url.length;
      if (urlEnd > $from.pos) return null;
      if (newState.doc.rangeHasMark(urlStart, urlEnd, linkType)) return null;
      if (newState.doc.rangeHasMark(urlStart, urlEnd, markTypes.code)) return null;
      if ($from.marks().some((mark) => mark.type.name === "code")) return null;
      const tr = newState.tr.addMark(urlStart, urlEnd, linkType.create({ href }));
      return tr.docChanged ? tr : null;
    },
  });
}
