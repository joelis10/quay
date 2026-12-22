import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(process.cwd(), "src/styles/childTickets.css"), "utf8");
const spaceList = readFileSync(resolve(process.cwd(), "src/styles/spaceList.css"), "utf8");

function block(source: string, selector: string): string {
  const start = source.indexOf(selector);
  if (start < 0) return "";
  const open = source.indexOf("{", start);
  const close = source.indexOf("}", open);
  return source.slice(open + 1, close);
}

function declarations(body: string): string[] {
  return body
    .split(";")
    .map((part) => part.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ").trim())
    .filter((part) => part.length > 0)
    .sort();
}

describe("child tickets CSS", () => {
  it("uses the same status pill look as the Space list", () => {
    const pill = declarations(block(css, ".ct-pill {"));
    const spacePill = declarations(block(spaceList, ".sl-pill {"));
    for (const declaration of spacePill) {
      expect(pill).toContain(declaration);
    }
  });

  it("animates the height and turns the animation off for reduced motion", () => {
    expect(css).toMatch(/\.ct-body \{[^}]*transition: height \.22s ease;/s);
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.ct-body \{ transition: none; \}\s*\}/,
    );
  });

  it("has visible focus, no gradients, no side stripes and no em dashes or arrows", () => {
    expect(css).toContain(".ct-row:focus-visible { outline: 2px solid var(--accent);");
    expect(css).not.toMatch(/gradient/);
    expect(css).not.toMatch(/border-(left|right)\s*:/);
    expect(css).not.toContain("\u2014");
    expect(css).not.toMatch(/[\u2190-\u21ff]/);
  });
});
