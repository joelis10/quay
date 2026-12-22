import type { ExternalItem, ExternalKind } from "../bindings";
import { localDate } from "../tempo/format";
import {
  GROUP_GAP_PX,
  GROUP_HEAD_PX,
  GROUP_MIN_PX,
  GROUP_PAD_PX,
  GROUP_ROW_PX,
  groupLineCapacity,
} from "./group";
import { HOUR_PX, MIN_CARD_PX } from "./layout";

export {
  GROUP_GAP_PX,
  GROUP_HEAD_PX,
  GROUP_MIN_PX,
  GROUP_PAD_PX,
  GROUP_ROW_PX,
  groupLineCapacity,
  visibleGroupItems,
} from "./group";

const JIRA_KEY = /\b([A-Z][A-Z0-9_]{1,9})-(\d+)\b/;
const GITHUB_MARKER_PX = 38;

export type GroupLine =
  | { kind: "repo"; repo: string; count: number }
  | { kind: "item"; item: ExternalItem };

/** Repository names as shown in a group: without the owner when every repo shares one. */
export function repoLabels(items: ExternalItem[]): Map<string, string> {
  const repos = [...new Set(items.map((item) => item.repo ?? "GitHub"))];
  const owners = new Set(repos.map((repo) => repo.split("/")[0]));
  const strip = owners.size === 1 && repos.every((repo) => repo.includes("/"));
  return new Map(repos.map((repo) => [repo, strip ? repo.slice(repo.indexOf("/") + 1) : repo]));
}

/**
 * The lines of a group: one per item, and when it spans several repositories,
 * a repository line before each one's items (ordered by first activity).
 */
export function groupLines(items: ExternalItem[]): GroupLine[] {
  const order: string[] = [];
  const byRepo = new Map<string, ExternalItem[]>();
  for (const item of items) {
    const repo = item.repo ?? "GitHub";
    if (!byRepo.has(repo)) {
      byRepo.set(repo, []);
      order.push(repo);
    }
    byRepo.get(repo)?.push(item);
  }
  if (order.length < 2) return items.map((item) => ({ kind: "item", item }));
  return order.flatMap((repo) => {
    const own = byRepo.get(repo) ?? [];
    return [
      { kind: "repo" as const, repo, count: own.length },
      ...own.map((item) => ({ kind: "item" as const, item })),
    ];
  });
}

/**
 * The lines a collapsed group shows in `capacity` lines, and how many items
 * are left for "N more". Keeps a line for "N more" when they don't all fit,
 * and never ends on a repository line with nothing under it.
 */
export function visibleGroupLines(
  lines: GroupLine[],
  capacity: number,
): { shown: GroupLine[]; hidden: number } {
  if (lines.length <= capacity) return { shown: lines, hidden: 0 };
  const shown = lines.slice(0, Math.max(0, capacity - 1));
  while (shown.length > 0 && shown[shown.length - 1]?.kind === "repo") shown.pop();
  const total = lines.filter((line) => line.kind === "item").length;
  const visible = shown.filter((line) => line.kind === "item").length;
  return { shown, hidden: total - visible };
}

/** Finds the first Jira key mentioned in an item's title or detail (branch, body). */
export function jiraKeyInItem(item: ExternalItem): string | null {
  const text = `${item.title}\n${item.detail ?? ""}`;
  const match = JIRA_KEY.exec(text);
  return match ? `${match[1] ?? ""}-${match[2] ?? ""}` : null;
}

export function externalDate(item: ExternalItem): string {
  return localDate(new Date(item.at));
}

export function itemsForDay(items: ExternalItem[], date: string): ExternalItem[] {
  return items
    .filter((item) => {
      if (!item.allDay) return externalDate(item) === date;
      const start = externalDate(item);
      const end = item.end != null ? localDate(new Date(item.end - 1)) : start;
      return date >= start && date <= end;
    })
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

/** The title without a leading Jira key (shown separately), e.g. "HAL-1: Fix" -> "Fix". */
export function titleWithoutKey(title: string, key: string | null): string {
  if (!key || !title.startsWith(key)) return title;
  const rest = title.slice(key.length).replace(/^[\s:-]+/, "");
  return rest === "" ? title : rest;
}

/** Local clock minutes for an external item. */
export function externalStartMinutes(item: ExternalItem): number {
  const date = new Date(item.at);
  if (Number.isNaN(date.getTime())) return 0;
  return date.getHours() * 60 + date.getMinutes();
}

/** End minutes within the same local day; a point marker ends where it starts. */
export function externalEndMinutes(item: ExternalItem): number {
  const start = externalStartMinutes(item);
  if (item.end == null || item.end <= item.at) return start;
  const minutes = start + (item.end - item.at) / 60_000;
  return Math.min(24 * 60, Math.max(start, minutes));
}

/** Duration for prefilling Log time, or null for point markers and all-day items. */
export function externalDurationSeconds(item: ExternalItem): number | null {
  if (item.allDay || item.end == null || item.end <= item.at) return null;
  const seconds = Math.round((item.end - item.at) / 1000);
  if (seconds < 60) return 60;
  return Math.min(86_400, seconds);
}

export function externalKindLabel(kind: ExternalKind): string {
  switch (kind) {
    case "commit":
      return "Commit";
    case "pullRequestOpened":
      return "PR opened";
    case "pullRequestMerged":
      return "PR merged";
    case "pullRequestReviewed":
      return "PR reviewed";
    case "event":
      return "Event";
  }
}

export type PositionedExternal = {
  item: ExternalItem;
  /** Close GitHub items shown together, oldest first; just `item` for a single card. */
  items: ExternalItem[];
  /** Lines that fit below a group's header (repository lines included). */
  rows: number;
  startMinutes: number;
  endMinutes: number;
  top: number;
  height: number;
  column: number;
  columns: number;
  tiny: boolean;
  point: boolean;
};

type Working = {
  item: ExternalItem;
  items: ExternalItem[];
  startMinutes: number;
  endMinutes: number;
  visualEnd: number;
  point: boolean;
  height: number;
  tiny: boolean;
  column: number;
  columns: number;
};

function finishCluster(cluster: Working[]): Working[] {
  const columnEnds: number[] = [];
  for (const item of cluster) {
    let column = columnEnds.findIndex((end) => end <= item.startMinutes);
    if (column === -1) {
      column = columnEnds.length;
      columnEnds.push(item.visualEnd);
    } else {
      columnEnds[column] = item.visualEnd;
    }
    item.column = column;
  }
  const columns = Math.max(1, columnEnds.length);
  for (const item of cluster) item.columns = columns;
  return cluster;
}

/** Places timed calendar events and GitHub markers in side-by-side columns. */
export function layoutExternalItems(items: ExternalItem[], startHour: number): PositionedExternal[] {
  const sorted: Working[] = items
    .filter((item) => !item.allDay)
    .map((item) => {
      const startMinutes = externalStartMinutes(item);
      const endMinutes = externalEndMinutes(item);
      const durationMinutes = Math.max(0, endMinutes - startMinutes);
      const point = item.end == null || item.end <= item.at;
      const actualHeight = (durationMinutes / 60) * HOUR_PX;
      const minHeight = item.source === "github" ? GITHUB_MARKER_PX : MIN_CARD_PX;
      const height = Math.max(minHeight, actualHeight);
      const visualEnd = Math.max(
        startMinutes + durationMinutes,
        startMinutes + (height / HOUR_PX) * 60,
      );
      return {
        item,
        items: [item],
        startMinutes,
        endMinutes,
        visualEnd,
        point,
        height,
        tiny: point || durationMinutes < 20 || actualHeight < 32,
        column: 0,
        columns: 1,
      };
    })
    .sort(
      (a, b) =>
        a.startMinutes - b.startMinutes ||
        a.visualEnd - b.visualEnd ||
        a.item.id.localeCompare(b.item.id),
    );

  // GitHub markers that would overlap (a run of commits) become one card
  // listing them, instead of columns too narrow to read.
  const merged: Working[] = [];
  let lastGitHub: Working | null = null;
  let lastGitHubStart = -Infinity;
  const markerMinutes = (GITHUB_MARKER_PX / HOUR_PX) * 60;
  for (const entry of sorted) {
    const isMarker = entry.item.source === "github" && entry.point;
    if (isMarker && lastGitHub && entry.startMinutes < lastGitHubStart + markerMinutes) {
      lastGitHub.items.push(entry.item);
      lastGitHub.endMinutes = entry.startMinutes;
      lastGitHubStart = entry.startMinutes;
      continue;
    }
    merged.push(entry);
    if (isMarker) {
      lastGitHub = entry;
      lastGitHubStart = entry.startMinutes;
    }
  }
  // A group covers at least the time its markers did (first commit to one
  // marker past the last). When its lines need more room it grows into the
  // free space below, stopping short of the next card, so it never pushes
  // anything aside.
  merged.forEach((entry, index) => {
    if (entry.items.length < 2) return;
    const spanPx = ((entry.endMinutes - entry.startMinutes) / 60) * HOUR_PX;
    const markers = spanPx + GITHUB_MARKER_PX;
    const needed = Math.max(
      GROUP_MIN_PX,
      GROUP_HEAD_PX + groupLines(entry.items).length * GROUP_ROW_PX + GROUP_PAD_PX,
    );
    const next = merged.slice(index + 1).find((other) => other.startMinutes > entry.startMinutes);
    const free = next
      ? ((next.startMinutes - entry.startMinutes) / 60) * HOUR_PX - GROUP_GAP_PX
      : Number.POSITIVE_INFINITY;
    entry.height = Math.max(markers, Math.min(needed, free));
    entry.visualEnd = entry.startMinutes + (entry.height / HOUR_PX) * 60;
    entry.tiny = false;
  });

  const laidOut: Working[] = [];
  let cluster: Working[] = [];
  let clusterEnd = -1;
  for (const item of merged) {
    if (cluster.length > 0 && item.startMinutes >= clusterEnd) {
      laidOut.push(...finishCluster(cluster));
      cluster = [];
      clusterEnd = -1;
    }
    cluster.push(item);
    clusterEnd = Math.max(clusterEnd, item.visualEnd);
  }
  if (cluster.length > 0) laidOut.push(...finishCluster(cluster));

  return laidOut.map((item) => ({
    item: item.item,
    items: item.items,
    rows: item.items.length > 1 ? groupLineCapacity(item.height) : 1,
    startMinutes: item.startMinutes,
    endMinutes: item.endMinutes,
    top: ((item.startMinutes - startHour * 60) / 60) * HOUR_PX,
    height: item.height,
    column: item.column,
    columns: item.columns,
    tiny: item.tiny,
    point: item.point,
  }));
}

/**
 * One item covering a whole group, for Log time: starts at the first, ends at
 * the last, and carries every title so the ticket key is found if any has one.
 */
export function spanOfGroup(items: ExternalItem[]): ExternalItem {
  const first = items[0];
  if (!first || items.length === 1) return first as ExternalItem;
  const last = items[items.length - 1] ?? first;
  const titles = [...new Set(items.map((entry) => entry.title.trim()).filter(Boolean))];
  return {
    ...first,
    id: `group-${first.id}`,
    end: last.at > first.at ? last.at : null,
    title: titles.join("; "),
    detail: items.map((entry) => entry.detail ?? "").filter(Boolean).join(" ") || null,
  };
}
