import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function read(name: string): string {
  return readFileSync(fileURLToPath(new URL(name, import.meta.url)), "utf8");
}

describe("jump search styles", () => {
  const app = read("./app.css");
  const jump = read("./jumpSearch.css");

  it("expands to double the sidebar width from the box's left edge", () => {
    expect(app).toMatch(/\.side-search\.open\s*\{\s*width:\s*min\(504px, calc\(100vw - 16px\)\)/);
    expect(app).toMatch(/\.side-search\s*\{[\s\S]*?transition:\s*width \.2s cubic-bezier\(\.4, 0, \.2, 1\)/);
    expect(app).toMatch(/\.sidebar\.collapsed \.side-search:not\(\.open\)\s*\{\s*width:\s*34px/);
    expect(app).toMatch(/@media \(max-width: 980px\)\s*\{\s*\.side-search\s*\{\s*width:\s*199px/);
  });

  it("stays under the header and full-window overlays while closed and rises over them only when open", () => {
    const z = (sel: RegExp) => Number(app.match(sel)?.[1]);
    const closed = z(/\.jump-layer\s*\{[^}]*z-index:\s*(\d+)/);
    const open = z(/\.jump-layer\.open\s*\{[^}]*z-index:\s*(\d+)/);
    const pots = z(/\.pots\s*\{[^}]*z-index:\s*(\d+)/);
    expect(closed).toBeLessThan(pots);
    // The header's menus (Status, Priority, Assignee) drop over the sidebar.
    const header = z(/\.apphead\s*\{[^}]*z-index:\s*(\d+)/);
    expect(header).toBeGreaterThan(0);
    expect(closed).toBeLessThan(header);
    expect(open).toBeGreaterThan(pots);
  });

  it("removes the slide with reduced motion", () => {
    expect(app).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.side-search\.open[^\n]*transition:\s*none/,
    );
  });

  it("uses the shared floating surface tokens with no gradient or side stripe", () => {
    expect(jump).toMatch(/\.jump-panel\s*\{[\s\S]*?background:\s*var\(--surface\)/);
    expect(jump).toMatch(/\.jump-panel\s*\{[\s\S]*?border:\s*1px solid var\(--line\)/);
    expect(jump).toMatch(/\.jump-panel\s*\{[\s\S]*?box-shadow:\s*var\(--shadow-pop\)/);
    expect(jump).not.toMatch(/gradient\(/i);
    expect(jump).not.toMatch(/border-(left|right)\s*:/i);
    expect(jump).not.toMatch(/glow/i);
  });
});
