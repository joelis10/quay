import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(process.cwd(), "src/styles/ticketActions.css"), "utf8");

describe("composer round 2 responsive and visual CSS", () => {
  it("collapses secondary and primary formatting into More, with the alert on its own wrapping line", () => {
    expect(css).not.toContain(".composer-hint");
    const secondary = css.indexOf("@container (max-width: 760px)");
    const primary = css.indexOf("@container (max-width: 560px)");
    expect(secondary).toBeGreaterThan(-1);
    expect(primary).toBeGreaterThan(secondary);
    const secondaryBlock = css.slice(secondary, primary);
    expect(secondaryBlock).toContain(".composer-fmt-secondary { display: none; }");
    expect(secondaryBlock).toContain(".composer-more-fmt { display: inline-flex; }");
    const primaryBlock = css.slice(primary, primary + 120);
    expect(primaryBlock).toContain(".composer-fmt-primary { display: none; }");
    expect(css).toContain("flex-wrap: nowrap");
    expect(css).toMatch(/\.composer-alert \{[^}]*display: grid;[^}]*grid-template-rows: 0fr;/s);
    expect(css).toContain(".composer-alert.open { grid-template-rows: 1fr; opacity: 1;");
    expect(css).toMatch(
      /\.composer-alert \.tag\.warn \{[^}]*max-width: calc\(100% - 20px\);[^}]*white-space: normal;[^}]*overflow-wrap: anywhere;/s,
    );
    expect(css).not.toContain(".composer-f > .tag.warn");
  });

  it("uses compact 28px ghost buttons, 16px icons, idle/focus colours and width-sized previews", () => {
    expect(css).toMatch(/\.composer-fmt-btn \{[^}]*width: 28px;[^}]*height: 28px;/s);
    expect(css).toMatch(/\.composer-fmt-btn \.ico \{[^}]*width: 16px;[^}]*height: 16px;/s);
    expect(css).toMatch(/\.composer \.composer-fmt-btn \{ color: var\(--text-3\); \}/);
    expect(css).toMatch(/\.composer:focus-within \.composer-fmt-btn \{ color: var\(--text\); \}/);
    expect(css).toMatch(/\.composer-local-image-img \{[^}]*width: 100%;[^}]*max-width: 100%;[^}]*height: auto;/s);
    expect(css).not.toMatch(/\.composer-local-image-img \{[^}]*max-height/s);
    expect(css).not.toContain("object-fit: contain");
    expect(css).not.toContain("max-height: 240px");
    expect(css).toContain(".composer-local-image:hover .composer-image-remove");
  });

  it("uses a contenteditable-free language controls wrapper and vertical image resize handles", () => {
    expect(css).toMatch(/\.composer-code-tools \{[^}]*position: absolute;[^}]*top: 6px;[^}]*right: 8px;/s);
    expect(css).toMatch(/\.composer-image-resize \{[^}]*top: 0;[^}]*bottom: 0;[^}]*min-height: 0;/s);
    expect(css).toMatch(/\.composer-image-resize::after \{[^}]*height: min\(22px, 100%\);/s);
    expect(css).toMatch(/\.composer-input\.adf \{[^}]*max-height: 360px;/s);
    expect(css).toMatch(/\.composer-image-remove \{[^}]*right: 10px;[^}]*z-index: 2;/s);
    expect(css).toContain(".format-menu button[aria-disabled=\"true\"]");
  });

  it("matches the rendered quote rule and keeps internal paragraph spacing", () => {
    const quote = css.slice(css.indexOf(".composer-input.adf .adf-quote {"), css.indexOf(".composer-input.adf .adf-quote >"));
    expect(quote).toContain("margin: 0;");
    expect(quote).toContain("padding-left: 10px;");
    expect(quote).toContain("border-left: 2px solid var(--line-strong);");
    expect(quote).toContain("color: var(--text-3);");
    expect(quote).not.toMatch(/(^|[^-])border:/);
    expect(quote).not.toContain("border-radius");
    expect(quote).not.toContain("background");
    expect(css).toContain(".composer-input.adf .adf-quote > * + * { margin-top: 4px; }");
    expect(css).toContain(".composer-input.adf .adf-quote p { margin: 0; }");
  });

  it("styles composer code blocks and resize and drop states", () => {
    expect(css).toContain(".composer-code-lang {");
    expect(css).toContain(".composer-image-resize::after");
    expect(css).toContain(".composer.is-file-drop");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{[^}]*\.composer-image-resize,\s*\.composer-image-size \{ transition: none; \}/s);
    expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\) \{\s*\.composer-alert \{ transition: grid-template-rows \.16s ease, opacity \.16s ease; \}\s*\}/s);
  });
});
