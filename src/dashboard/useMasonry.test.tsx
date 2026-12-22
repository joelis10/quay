import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { useRef } from "react";
import { MASONRY_GAP, masonrySpan, useMasonry } from "./useMasonry";

function Grid({ heights }: { heights: number[] }) {
  const ref = useRef<HTMLDivElement>(null);
  useMasonry(ref, heights.join(","));
  return (
    <div ref={ref}>
      {heights.map((height, index) => (
        <div key={index} data-h={height} />
      ))}
    </div>
  );
}

describe("masonry", () => {
  it("spans a panel's height plus the gap", () => {
    expect(masonrySpan(100)).toBe(100 + MASONRY_GAP);
    expect(masonrySpan(100.4)).toBe(117);
    expect(masonrySpan(0)).toBe(MASONRY_GAP);
  });

  it("sets each child's row span", () => {
    const original = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const height = Number(this.dataset.h ?? 0);
      return { height, width: 0, x: 0, y: 0, top: 0, left: 0, right: 0, bottom: height, toJSON: () => ({}) } as DOMRect;
    };
    try {
      const { container } = render(<Grid heights={[200, 50]} />);
      const items = [...container.querySelectorAll<HTMLElement>("[data-h]")];
      expect(items.map((item) => item.style.gridRowEnd)).toEqual(["span 216", "span 66"]);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = original;
    }
  });
});
