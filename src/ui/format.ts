import type { Platform } from "../bindings";

export function capCount(n: number, cap = 999): string {
  if (n > cap) return `${cap}+`;
  return n.toLocaleString("en-GB");
}

export function capBadge(n: number): string {
  return n > 99 ? "99+" : String(n);
}

export function shortcutLabel(platform: Platform, key: string): string {
  const label = key.length <= 1 ? key.toUpperCase() : key;
  return platform === "macos" ? `⌘${label}` : `Ctrl+${label}`;
}

const nameCollator = new Intl.Collator("en-GB", { sensitivity: "base", numeric: true });

/** Compares names the way people scan a list: case-insensitive, numbers in order. */
export function compareNames(a: string, b: string): number {
  return nameCollator.compare(a, b);
}

/** A copy of `items` in alphabetical order of `name`, for dropdowns and menus. */
export function sortByName<T>(items: readonly T[], name: (item: T) => string): T[] {
  return [...items].sort((a, b) => compareNames(name(a), name(b)));
}
