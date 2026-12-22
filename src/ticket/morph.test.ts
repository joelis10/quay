import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MORPH_MS, measureOutlines, morphFromOutlines, type MorphParts } from "./morph";

const PARTS: MorphParts = { desc: { from: ".skel-desc", to: ".desc" }, msgs: { from: ".skel-msg", to: ".msgs" } };

function box(el: HTMLElement, top: number, height: () => number) {
  el.getBoundingClientRect = () => ({ top, bottom: top + height(), height: height() }) as DOMRect;
}

function reducedMotion(on: boolean) {
  window.matchMedia = vi.fn().mockReturnValue({ matches: on }) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  vi.useFakeTimers();
  reducedMotion(false);
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("measureOutlines", () => {
  it("measures each part, spanning all of a part's outlines", () => {
    document.body.innerHTML = '<div class="skel-desc"></div><div class="skel-msg"></div><div class="skel-msg"></div>';
    const [desc, first, second] = [...document.body.children] as [HTMLElement, HTMLElement, HTMLElement];
    box(desc, 0, () => 100);
    box(first, 140, () => 80);
    box(second, 230, () => 90);
    const heights = measureOutlines(document.body, PARTS);
    expect(heights.get("desc")).toBe(100);
    expect(heights.get("msgs")).toBe(180);
  });
});

describe("morphFromOutlines", () => {
  // A section whose natural height applies only while no height is set
  // inline; while held, its content's height shows through scrollHeight.
  function section(className: string, natural: () => number) {
    const el = document.createElement("div");
    el.className = className;
    document.body.appendChild(el);
    box(el, 0, () => (el.style.height ? parseFloat(el.style.height) : natural()));
    Object.defineProperty(el, "scrollHeight", {
      get: () => Math.max(natural(), el.style.height ? parseFloat(el.style.height) : 0),
    });
    return el;
  }
  const px = (el: HTMLElement) => parseFloat(el.style.height);
  // Fake timers run animation frames every 16ms.
  const frames = (n: number) => {
    for (let i = 0; i < n; i += 1) vi.advanceTimersToNextFrame();
  };

  it("holds each section at its outline's height, eases it to its own, then lets go", () => {
    const desc = section("desc", () => 400);
    const msgs = section("msgs", () => 80);
    morphFromOutlines(document.body, PARTS, new Map([["desc", 100], ["msgs", 180]]));
    expect(desc.style.height).toBe("100px");
    expect(desc.style.overflow).toBe("hidden");
    expect(msgs.style.height).toBe("180px");

    frames(10);
    expect(px(desc)).toBeGreaterThan(150);
    expect(px(desc)).toBeLessThan(400);
    expect(px(msgs)).toBeLessThan(180);
    expect(px(msgs)).toBeGreaterThan(80);

    frames(Math.ceil(MORPH_MS / 16) + 2);
    expect(desc.style.height).toBe("");
    expect(desc.style.overflow).toBe("");
    expect(msgs.style.height).toBe("");
  });

  it("follows contents that grow during the slide, never stopping short and snapping", () => {
    let natural = 400;
    const desc = section("desc", () => natural);
    morphFromOutlines(document.body, PARTS, new Map([["desc", 100]]));
    frames(8);
    natural = 700;
    const heights: number[] = [];
    while (desc.style.height) {
      heights.push(px(desc));
      vi.advanceTimersToNextFrame();
    }
    const last = heights[heights.length - 1] ?? 0;
    // Each frame is taller than the one before, ending within a frame of 700.
    expect(heights.every((h, i) => i === 0 || h >= (heights[i - 1] ?? 0))).toBe(true);
    expect(last).toBeGreaterThan(680);
  });

  it("cancels back to natural heights, and does nothing with reduced motion", () => {
    const desc = section("desc", () => 400);
    const cancel = morphFromOutlines(document.body, PARTS, new Map([["desc", 100]]));
    frames(3);
    cancel();
    expect(desc.style.height).toBe("");
    frames(3);
    expect(desc.style.height).toBe("");

    reducedMotion(true);
    morphFromOutlines(document.body, PARTS, new Map([["desc", 100]]));
    expect(desc.style.height).toBe("");
  });
});
