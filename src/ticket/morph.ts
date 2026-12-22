/**
 * Loading outlines that slide into the real page: the outlines' heights are
 * measured while they show, then each real section starts at its outline's
 * height and eases to its own, its contents fading in meanwhile.
 */

export const MORPH_MS = 300;

/** Outline selector and real-section selector for each part of the page. */
export type MorphParts = Record<string, { from: string; to: string }>;

export type MorphFrom = { shownAt: number; heights: Map<string, number> };

function reducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Heights of the outlines; a part with several outlines spans all of them. */
export function measureOutlines(root: HTMLElement, parts: MorphParts): Map<string, number> {
  const heights = new Map<string, number>();
  for (const [name, { from }] of Object.entries(parts)) {
    let top = Infinity;
    let bottom = -Infinity;
    root.querySelectorAll<HTMLElement>(from).forEach((el) => {
      const rect = el.getBoundingClientRect();
      top = Math.min(top, rect.top);
      bottom = Math.max(bottom, rect.bottom);
    });
    if (bottom > top) heights.set(name, bottom - top);
  }
  return heights;
}

/** Ease in and out, close to cubic-bezier(.4, 0, .2, 1). */
function easeInOut(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
}

/** Ease out, for carrying on from mid-slide without slowing to a stop first. */
function easeOut(t: number): number {
  return 1 - (1 - t) ** 3;
}

/** A slide restarted because the contents grew takes at least this long. */
const RETARGET_MIN_MS = 180;

/**
 * Holds each real section at its outline's height, then eases it to its own
 * over `MORPH_MS`. The real height is re-read every frame, so contents that
 * grow during the slide (images loading, panels filling in) are followed:
 * the slide carries on from where it is towards the new height, rather than
 * stopping short and snapping at the end. Returns a cancel that puts every
 * section back to its natural height. Does nothing with reduced motion. A
 * very tall section only eases about a screen's worth past its outline,
 * which always ends below the fold; the rest appears there.
 */
export function morphFromOutlines(
  root: HTMLElement,
  parts: MorphParts,
  from: Map<string, number>,
): () => void {
  if (reducedMotion()) return () => {};
  type Plan = {
    el: HTMLElement;
    start: number;
    cap: number;
    shrink: boolean;
    target: number;
    edges: number;
    // The current leg of the slide: from `legFrom` at `legAt`, `legMs` long.
    legFrom: number;
    legAt: number;
    legMs: number;
    retargeted: boolean;
    height: number;
    done: boolean;
  };
  const plans: Plan[] = [];
  for (const [name, { to }] of Object.entries(parts)) {
    const start = from.get(name);
    const el = root.querySelector<HTMLElement>(to);
    if (el && start !== undefined) {
      plans.push({
        el,
        start,
        cap: 0,
        shrink: false,
        target: start,
        edges: 0,
        legFrom: start,
        legAt: 0,
        legMs: MORPH_MS,
        retargeted: false,
        height: start,
        done: false,
      });
    }
  }
  if (plans.length === 0) return () => {};

  // `tk-morphing` stops a flex section's children shrinking to the held
  // height (see ticket.css), so they keep their size and are clipped instead.
  for (const { el, start } of plans) {
    el.style.height = `${start}px`;
    el.style.overflow = "hidden";
    el.classList.add("tk-morphing");
  }
  const release = (plan: Plan) => {
    plan.done = true;
    plan.el.style.removeProperty("height");
    plan.el.style.removeProperty("overflow");
    plan.el.classList.remove("tk-morphing");
  };

  let begun = false;
  let frame = 0;
  const step = (now: number) => {
    if (!begun) {
      // First frame: the sections' contents (the editor, panels) have
      // mounted. Read natural heights once, without a paint in between.
      begun = true;
      plans.forEach((plan) => plan.el.style.removeProperty("height"));
      for (const plan of plans) {
        const style = getComputedStyle(plan.el);
        const max = parseFloat(style.maxHeight);
        plan.cap = Math.min(Number.isFinite(max) ? max : Infinity, plan.start + window.innerHeight);
        plan.edges = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth) || 0;
        const natural = plan.el.getBoundingClientRect().height;
        plan.shrink = natural < plan.start;
        plan.target = Math.min(natural, plan.cap);
        plan.legAt = now;
      }
      plans.forEach((plan) => (plan.el.style.height = `${plan.start}px`));
    }
    for (const plan of plans) {
      if (plan.done) continue;
      if (!plan.shrink) {
        // While held, the content's height shows as scrollHeight (plus the
        // borders) once it is taller than the box.
        const content = Math.min(plan.el.scrollHeight + plan.edges, plan.cap);
        if (content > plan.target + 1) {
          const left = plan.legMs - (now - plan.legAt);
          plan.target = content;
          plan.legFrom = plan.height;
          // Start the new leg a frame back, so the slide doesn't pause a frame.
          plan.legAt = now - 16;
          plan.legMs = Math.max(left, RETARGET_MIN_MS);
          plan.retargeted = true;
        }
      }
      const t = Math.min(1, (now - plan.legAt) / plan.legMs);
      const eased = plan.retargeted ? easeOut(t) : easeInOut(t);
      plan.height = plan.legFrom + (plan.target - plan.legFrom) * eased;
      plan.el.style.height = `${plan.height}px`;
      if (t >= 1) release(plan);
    }
    if (plans.some((plan) => !plan.done)) frame = window.requestAnimationFrame(step);
  };
  frame = window.requestAnimationFrame(step);
  return () => {
    window.cancelAnimationFrame(frame);
    plans.forEach((plan) => {
      if (!plan.done) release(plan);
    });
  };
}
