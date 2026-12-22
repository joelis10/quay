import { Plugin, PluginKey } from "prosemirror-state";
import type { Node as PMNode } from "prosemirror-model";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";
import {
  highlightCode,
  languageGrammar,
  MAX_HIGHLIGHT_CHARS,
  type CodeToken,
} from "../codeHighlight";

type HighlightPluginState = { decos: DecorationSet };
type HighlightMeta = { decos: DecorationSet };

type Block = {
  pos: number;
  text: string;
  language: string;
  signature: string;
};

const HIGHLIGHT_DELAY_MS = 30;

function blocksIn(doc: PMNode): Block[] {
  const blocks: Block[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== "codeBlock") return true;
    const text = node.textContent;
    const raw = typeof node.attrs.language === "string" ? node.attrs.language : "";
    const language = raw.trim();
    const grammar = languageGrammar(language) ?? "";
    blocks.push({ pos, text, language, signature: `${grammar}\0${text}` });
    return false;
  });
  return blocks;
}

function buildDecorations(
  doc: PMNode,
  blocks: Block[],
  results: Map<string, CodeToken[] | null>,
): { set: DecorationSet; key: string } {
  const decorations: Decoration[] = [];
  const parts: string[] = [];
  for (const block of blocks) {
    const tokens = results.get(block.signature);
    const start = block.pos + 1;
    const end = start + block.text.length;
    if (!tokens || tokens.length === 0) {
      parts.push(`${block.pos}:${block.text.length}:`);
      continue;
    }
    const ranges: string[] = [];
    for (const token of tokens) {
      const from = Math.max(start, Math.min(end, start + token.from));
      const to = Math.max(from, Math.min(end, start + token.to));
      if (from >= to) continue;
      decorations.push(Decoration.inline(from, to, { class: token.className }));
      ranges.push(`${from}-${to}:${token.className}`);
    }
    parts.push(`${block.pos}:${block.text.length}:${ranges.join(",")}`);
  }
  return {
    set: DecorationSet.create(doc, decorations),
    key: parts.join("|"),
  };
}

/**
 * ProseMirror plugin that adds inline decorations over ADF `codeBlock` text.
 * Blocks are tokenised lazily by language and cached by (grammar, text), so
 * typing in a paragraph or one code block never re-tokenises the other blocks
 * and never changes the document or DOM text ProseMirror owns. Scroll,
 * selection and copy/paste keep seeing exactly the original text.
 */
export function codeHighlightPlugin(): Plugin<HighlightPluginState> {
  const key = new PluginKey<HighlightPluginState>("composerCodeHighlight");
  return new Plugin<HighlightPluginState>({
    key,
    state: {
      init: () => ({ decos: DecorationSet.empty }),
      apply(tr, value) {
        const meta = tr.getMeta(key) as HighlightMeta | undefined;
        if (meta) return { decos: meta.decos };
        if (tr.docChanged) return { decos: value.decos.map(tr.mapping, tr.doc) };
        return value;
      },
    },
    props: {
      decorations(state) {
        return key.getState(state)?.decos ?? DecorationSet.empty;
      },
    },
    view(editorView: EditorView) {
      let destroyed = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const results = new Map<string, CodeToken[] | null>();
      const pending = new Set<string>();
      let lastKey: string | null = null;

      const apply = () => {
        if (destroyed) return;
        // Changing decorations mid-composition (IME, dead keys) can break the
        // composed text in WebKit; wait until it ends.
        if (editorView.composing) {
          schedule(HIGHLIGHT_DELAY_MS);
          return;
        }
        const blocks = blocksIn(editorView.state.doc);
        const active = new Set(blocks.map((block) => block.signature));
        for (const signature of Array.from(results.keys())) {
          if (!active.has(signature)) results.delete(signature);
        }
        for (const block of blocks) {
          if (results.has(block.signature) || pending.has(block.signature)) continue;
          const grammar = languageGrammar(block.language);
          if (grammar === null || block.text === "" || block.text.length > MAX_HIGHLIGHT_CHARS) {
            results.set(block.signature, null);
            continue;
          }
          pending.add(block.signature);
          void highlightCode(block.text, block.language).then(
            (tokens) => {
              pending.delete(block.signature);
              if (destroyed) return;
              results.set(block.signature, tokens);
              schedule(0);
            },
            () => {
              pending.delete(block.signature);
              if (destroyed) return;
              results.set(block.signature, null);
              schedule(0);
            },
          );
        }
        const next = buildDecorations(editorView.state.doc, blocks, results);
        if (next.key === lastKey) return;
        lastKey = next.key;
        editorView.dispatch(
          editorView.state.tr
            .setMeta(key, { decos: next.set } satisfies HighlightMeta)
            .setMeta("addToHistory", false),
        );
      };

      const schedule = (delay: number) => {
        if (destroyed) return;
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          apply();
        }, delay);
      };

      schedule(0);
      return {
        update(_view, prevState) {
          if (destroyed) return;
          if (!prevState.doc.eq(editorView.state.doc)) schedule(HIGHLIGHT_DELAY_MS);
        },
        destroy() {
          destroyed = true;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          pending.clear();
          results.clear();
        },
      };
    },
  });
}
