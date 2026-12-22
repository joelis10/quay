import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";
import { clearPlanCache } from "../actions/planCache";
import { forgetPresets } from "../actions/presetMemory";

// jsdom doesn't lay out text, so ranges have no rectangles. ProseMirror
// measures them to scroll the cursor into view (after a paste, for example).
if (typeof Range !== "undefined" && !("getClientRects" in Range.prototype)) {
  const empty = () => new DOMRect(0, 0, 0, 0);
  Object.assign(Range.prototype, {
    getBoundingClientRect: empty,
    getClientRects: () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }),
  });
}

afterEach(() => {
  cleanup();
  // Module-level memory must not leak from one test into the next.
  clearPlanCache();
  forgetPresets();
});
