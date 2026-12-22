import { describe, expect, it } from "vitest";
import { highlightCode, languageGrammar, MAX_HIGHLIGHT_CHARS } from "./codeHighlight";
import { CODE_LANGUAGE_OPTIONS } from "./editor/codeLanguages";

const SAMPLES: Record<string, string> = {
  csharp: "public class A { // c\n  int x = 1;\n}",
  cpp: "int main() { // c\n  return 0;\n}",
  css: "body { color: red; /* c */ }",
  diff: "+added line\n-removed line",
  go: "package main // c\nfunc main() { x := 1 }",
  html: '<div class="x">hi</div>',
  java: "class A { // c\n  int x = 1;\n}",
  javascript: 'const x = 1; // c\nfunction f() { return "s"; }',
  json: '{"a": 1, "b": "x"}',
  kotlin: "fun main() { // c\n  val x = 1\n}",
  markdown: "# Title\n\n- item",
  php: "<?php function f() { // c\n  return 1;\n}",
  powershell: "function Get-X { # c\n  Write-Output 1\n}",
  python: 'def f(x): # c\n    return "s" + str(1)',
  ruby: 'def f(x)\n  # c\n  "s"\nend',
  rust: "fn main() { // c\n  let x = 1;\n}",
  shell: 'echo "hi" # c',
  sql: "SELECT 1 FROM t -- c",
  typescript: 'const x: number = 1; // c\nfunction f(): string { return "s"; }',
  xml: '<root attr="1"><child>text</child></root>',
  yaml: 'key: value # c\nlist:\n  - "one"',
};

function reconstructed(code: string, tokens: { from: number; to: number }[]): string {
  let cursor = 0;
  let out = "";
  for (const token of tokens) {
    expect(token.from).toBeGreaterThanOrEqual(cursor);
    expect(token.to).toBeGreaterThan(token.from);
    expect(token.to).toBeLessThanOrEqual(code.length);
    out += code.slice(cursor, token.from) + code.slice(token.from, token.to);
    cursor = token.to;
  }
  return out + code.slice(cursor);
}

describe("code highlighting tokenizer", () => {
  it("resolves Prism language ids and common aliases", () => {
    expect(languageGrammar("text")).toBeNull();
    expect(languageGrammar("plaintext")).toBeNull();
    expect(languageGrammar("")).toBeNull();
    expect(languageGrammar(null)).toBeNull();
    expect(languageGrammar("unknown-language")).toBeNull();
    expect(languageGrammar("PYTHON")).toBe("python");
    expect(languageGrammar("js")).toBe("javascript");
    expect(languageGrammar("ts")).toBe("typescript");
    expect(languageGrammar("py")).toBe("python");
    expect(languageGrammar("sh")).toBe("bash");
    expect(languageGrammar("bash")).toBe("bash");
    expect(languageGrammar("shell")).toBe("bash");
    expect(languageGrammar("html")).toBe("markup");
    expect(languageGrammar("xml")).toBe("markup");
    expect(languageGrammar("md")).toBe("markdown");
    expect(languageGrammar("yml")).toBe("yaml");
    expect(languageGrammar("cs")).toBe("csharp");
    expect(languageGrammar("kt")).toBe("kotlin");
    expect(languageGrammar("rb")).toBe("ruby");
  });

  it("supports every language offered by the composer", async () => {
    for (const option of CODE_LANGUAGE_OPTIONS) {
      if (option.value === "text") {
        expect(await highlightCode("SELECT 1", option.value)).toBeNull();
        continue;
      }
      const sample = SAMPLES[option.value];
      expect(sample, option.value).toBeTruthy();
      const tokens = await highlightCode(sample ?? "", option.value);
      expect(tokens, option.value).not.toBeNull();
      expect(tokens?.length, option.value).toBeGreaterThan(0);
      expect(reconstructed(sample ?? "", tokens ?? []), option.value).toBe(sample);
    }
  });

  it("produces distinct token categories for keywords, strings, numbers, functions, punctuation and comments", async () => {
    const code = 'def f(x): # c\n    return "s" + str(1)';
    const tokens = (await highlightCode(code, "python")) ?? [];
    const classes = new Set(tokens.map((token) => token.className));
    for (const name of [
      "tok-keyword",
      "tok-string",
      "tok-number",
      "tok-function",
      "tok-punctuation",
      "tok-operator",
      "tok-comment",
    ]) {
      expect(classes.has(name), name).toBe(true);
    }
    expect(reconstructed(code, tokens)).toBe(code);
    const comment = tokens.find((token) => token.className === "tok-comment");
    expect(code.slice(comment?.from, comment?.to)).toBe("# c");
  });

  it("keeps token text identical when code contains markup characters and entities", async () => {
    const samples = [
      '<div class="x">&amp; &lt;tag&gt;</div><script>if (a < b && c > d) {}</script>',
      "if (a < b) { s = '&amp;'; } // <tag>",
    ];
    for (const code of samples) {
      for (const language of ["html", "javascript", "python"]) {
        const tokens = await highlightCode(code, language);
        if (tokens) expect(reconstructed(code, tokens)).toBe(code);
      }
    }
  });

  it("renders plain for missing, text, unknown and oversized code", async () => {
    expect(await highlightCode("print(1)", null)).toBeNull();
    expect(await highlightCode("print(1)", undefined)).toBeNull();
    expect(await highlightCode("print(1)", "text")).toBeNull();
    expect(await highlightCode("print(1)", "notalanguage")).toBeNull();
    expect(await highlightCode("x".repeat(MAX_HIGHLIGHT_CHARS), "text")).toBeNull();
    expect(await highlightCode("x".repeat(MAX_HIGHLIGHT_CHARS + 1), "python")).toBeNull();
    const atLimit = "SELECT " + "x".repeat(MAX_HIGHLIGHT_CHARS - "SELECT ".length);
    expect(atLimit.length).toBe(MAX_HIGHLIGHT_CHARS);
    expect(await highlightCode(atLimit, "sql")).not.toBeNull();
  });

  it("reuses cached tokens for unchanged code and language", async () => {
    const code = "const answer = 42; // cache";
    const first = await highlightCode(code, "typescript");
    const second = await highlightCode(code, "ts");
    expect(second).toBe(first);
  });
});
