/**
 * Lazy syntax highlighting for ADF `codeBlock` nodes.
 *
 * Jira's `codeBlock.attrs.language` is a Prism language id (or `text` for
 * plain text):
 * https://developer.atlassian.com/cloud/jira/platform/apis/document/nodes/codeBlock/
 *
 * Tokenisation uses refractor 5.0.0 (MIT), which wraps Prism grammars and
 * returns HAST syntax trees instead of HTML strings:
 * https://github.com/wooorm/refractor (readme "API": `refractor.highlight`,
 * `refractor.register`, and `refractor/core` with no grammars registered).
 * Grammars are loaded with dynamic imports so the initial bundle never pulls
 * in Prism or any language grammar.
 */

export const MAX_HIGHLIGHT_CHARS = 20_000;

export type CodeToken = {
  /** Offsets in UTF-16 code units into the code text (half-open). */
  from: number;
  to: number;
  /** Palette class, for example `tok-keyword`; see src/styles/ticket.css. */
  className: string;
};

type SyntaxModule = { default: import("refractor/core").Syntax };
type GrammarLoader = () => Promise<SyntaxModule>;

const GRAMMAR_LOADERS: Record<string, GrammarLoader> = {
  csharp: () => import("refractor/csharp"),
  cpp: () => import("refractor/cpp"),
  css: () => import("refractor/css"),
  diff: () => import("refractor/diff"),
  go: () => import("refractor/go"),
  markup: () => import("refractor/markup"),
  java: () => import("refractor/java"),
  javascript: () => import("refractor/javascript"),
  json: () => import("refractor/json"),
  kotlin: () => import("refractor/kotlin"),
  markdown: () => import("refractor/markdown"),
  php: () => import("refractor/php"),
  powershell: () => import("refractor/powershell"),
  python: () => import("refractor/python"),
  ruby: () => import("refractor/ruby"),
  rust: () => import("refractor/rust"),
  bash: () => import("refractor/bash"),
  sql: () => import("refractor/sql"),
  typescript: () => import("refractor/typescript"),
  yaml: () => import("refractor/yaml"),
};

/** Common aliases mapped to the refractor grammar that owns them. */
const LANGUAGE_ALIASES: Record<string, string> = {
  js: "javascript",
  ts: "typescript",
  py: "python",
  sh: "bash",
  bash: "bash",
  shell: "bash",
  zsh: "bash",
  html: "markup",
  xml: "markup",
  svg: "markup",
  mathml: "markup",
  md: "markdown",
  yml: "yaml",
  cs: "csharp",
  dotnet: "csharp",
  kt: "kotlin",
  kts: "kotlin",
  rb: "ruby",
};

const PLAIN_LANGUAGES = new Set(["", "text", "plain", "plaintext", "txt"]);

/** Canonical refractor grammar id for a language, or null for plain/unknown. */
export function languageGrammar(language: string | null | undefined): string | null {
  if (typeof language !== "string") return null;
  const raw = language.trim().toLowerCase();
  if (PLAIN_LANGUAGES.has(raw)) return null;
  const mapped = LANGUAGE_ALIASES[raw] ?? raw;
  return Object.hasOwn(GRAMMAR_LOADERS, mapped) ? mapped : null;
}

const grammarPromises = new Map<string, Promise<import("refractor/core").Refractor | null>>();

function loadGrammar(grammar: string): Promise<import("refractor/core").Refractor | null> {
  const existing = grammarPromises.get(grammar);
  if (existing) return existing;
  const loader = GRAMMAR_LOADERS[grammar];
  if (!loader) return Promise.resolve(null);
  const promise = (async () => {
    const [core, syntaxModule] = await Promise.all([import("refractor/core"), loader()]);
    const { refractor } = core;
    const syntax = syntaxModule.default;
    if (!refractor.registered(grammar)) refractor.register(syntax);
    return refractor;
  })().catch(() => {
    // A failed chunk load can be retried next time.
    grammarPromises.delete(grammar);
    return null;
  });
  grammarPromises.set(grammar, promise);
  return promise;
}

type HastNode = {
  type?: unknown;
  value?: unknown;
  properties?: { className?: unknown } | null;
  children?: unknown;
};

const TOKEN_CATEGORY: Record<string, string> = {
  // Comments
  comment: "comment",
  prolog: "comment",
  doctype: "comment",
  cdata: "comment",
  // Keywords and keyword-like tags
  keyword: "keyword",
  atrule: "keyword",
  important: "keyword",
  boolean: "keyword",
  rule: "keyword",
  title: "keyword",
  bold: "keyword",
  italic: "keyword",
  blockquote: "keyword",
  hr: "keyword",
  list: "keyword",
  // Strings and string-like values
  string: "string",
  char: "string",
  "attr-value": "string",
  regex: "string",
  url: "string",
  inserted: "string",
  entity: "string",
  scalar: "string",
  key: "string",
  code: "string",
  // Numbers and constants
  number: "number",
  symbol: "number",
  constant: "number",
  color: "number",
  unit: "number",
  hexcode: "number",
  // Functions and types
  function: "function",
  "class-name": "function",
  builtin: "function",
  namespace: "function",
  // Tags, selectors and variables
  tag: "tag",
  selector: "tag",
  deleted: "tag",
  variable: "tag",
  interpolation: "tag",
  expression: "tag",
  script: "tag",
  style: "tag",
  // Attribute and property names
  "attr-name": "attr",
  property: "attr",
  // Punctuation and operators
  punctuation: "punctuation",
  operator: "operator",
  combinator: "operator",
  "attr-equals": "operator",
};

function classNamesOf(node: HastNode): string[] {
  const raw = node.properties?.className;
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === "string");
  if (typeof raw === "string") return raw.split(/\s+/).filter(Boolean);
  return [];
}

function categoryOf(classes: string[]): string | null {
  for (let index = classes.length - 1; index >= 0; index -= 1) {
    const name = classes[index];
    if (!name || name === "token") continue;
    const category = TOKEN_CATEGORY[name];
    if (category) return category;
  }
  return null;
}

/**
 * Flatten refractor's HAST tree into styled ranges over the original string.
 * Nested tokens keep the innermost recognised category so punctuation inside a
 * string interpolation is still punctuation. Returns null if the tree doesn't
 * reproduce the input exactly, so callers never drop, add or reorder text.
 */
function flattenTree(root: HastNode, code: string): CodeToken[] | null {
  const tokens: CodeToken[] = [];
  let offset = 0;
  let rebuilt = "";

  const visit = (node: HastNode, inherited: string[]) => {
    if (typeof node !== "object" || node === null) return;
    if (node.type === "text") {
      if (typeof node.value !== "string") return;
      const value = node.value;
      const category = categoryOf(inherited);
      if (value.length > 0 && category) {
        const from = offset;
        const to = offset + value.length;
        const className = `tok-${category}`;
        const previous = tokens[tokens.length - 1];
        if (previous && previous.to === from && previous.className === className) {
          previous.to = to;
        } else {
          tokens.push({ from, to, className });
        }
      }
      offset += value.length;
      rebuilt += value;
      return;
    }
    const own = classNamesOf(node);
    const classes = own.length > 0 ? inherited.concat(own) : inherited;
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        if (typeof child === "object" && child !== null) visit(child as HastNode, classes);
      }
    }
  };

  visit(root, []);
  if (rebuilt !== code) return null;
  return tokens;
}

const CACHE_LIMIT = 32;
const cache = new Map<string, CodeToken[] | null>();
const pending = new Map<string, Promise<CodeToken[] | null>>();

function cacheGet(key: string): { hit: boolean; value: CodeToken[] | null } {
  if (!cache.has(key)) return { hit: false, value: null };
  const value = cache.get(key) ?? null;
  // Refresh recency.
  cache.delete(key);
  cache.set(key, value);
  return { hit: true, value };
}

function cacheSet(key: string, value: CodeToken[] | null): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/**
 * Highlight code with a Prism-compatible grammar. Resolves to null when the
 * language is plain, missing or unknown, when the block is over the size cap,
 * when the grammar fails to load, or when tokenisation fails. Never throws.
 */
export async function highlightCode(
  code: string,
  language: string | null | undefined,
): Promise<CodeToken[] | null> {
  if (code === "" || code.length > MAX_HIGHLIGHT_CHARS) return null;
  const grammar = languageGrammar(language);
  if (grammar === null) return null;
  const key = `${grammar}\0${code}`;
  const cached = cacheGet(key);
  if (cached.hit) return cached.value;
  const inflight = pending.get(key);
  if (inflight) return inflight;
  const task = (async () => {
    const refractor = await loadGrammar(grammar);
    if (!refractor) return null;
    try {
      const tree = refractor.highlight(code, grammar) as unknown as HastNode;
      const tokens = flattenTree(tree, code);
      cacheSet(key, tokens);
      return tokens;
    } catch {
      cacheSet(key, null);
      return null;
    }
  })().finally(() => {
    pending.delete(key);
  });
  pending.set(key, task);
  return task;
}
