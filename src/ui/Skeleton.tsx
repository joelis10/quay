import type { CSSProperties } from "react";
import "../styles/skeleton.css";

/** Bar widths (as % of the cell) per row, so the placeholder doesn't look uniform. */
export const SKELETON_WIDTHS = [72, 54, 86, 63, 78, 47, 69, 58, 81, 66, 51, 74];

export function skeletonWidth(index: number): number {
  return SKELETON_WIDTHS[index % SKELETON_WIDTHS.length] ?? 70;
}

/** One placeholder bar in a loading row. `--r` comes from the row element. */
export function SkeletonBar({
  col,
  width,
  className,
}: {
  col: number;
  width?: string | number;
  className?: string;
}) {
  return (
    <span
      className={"skel-bar" + (className ? ` ${className}` : "")}
      style={{ "--col": col, width } as CSSProperties}
    />
  );
}
