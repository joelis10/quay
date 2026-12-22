/** Layout shared by grouped cards: GitHub items and Activity blocks. */
/** A group header, one line per item, and padding. */
export const GROUP_HEAD_PX = 22;
export const GROUP_ROW_PX = 19;
export const GROUP_PAD_PX = 7;
/** Room for the header and two lines, so a group always shows something. */
export const GROUP_MIN_PX = GROUP_HEAD_PX + 2 * GROUP_ROW_PX + GROUP_PAD_PX;
/** Gap kept between a group and the next card below it. */
export const GROUP_GAP_PX = 4;

/** Lines that fit below the header in a group `height` pixels tall. */
export function groupLineCapacity(height: number): number {
  return Math.max(0, Math.floor((height - GROUP_HEAD_PX - GROUP_PAD_PX + 1) / GROUP_ROW_PX));
}

/** The items a collapsed group shows in `capacity` lines, and how many are left over. */
export function visibleGroupItems<T>(
  items: T[],
  capacity: number,
): { shown: T[]; hidden: number } {
  if (items.length <= capacity) return { shown: items, hidden: 0 };
  const shown = items.slice(0, Math.max(0, capacity - 1));
  return { shown, hidden: items.length - shown.length };
}
