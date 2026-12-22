import type { ActivitySpan } from "../bindings";
import { formatDuration } from "../tempo/format";
import { formatClock } from "../ticket/tempo/schedule";
import { parseIsoDate } from "./date";
import { GROUP_GAP_PX, GROUP_MIN_PX, groupLineCapacity } from "./group";
import { HOUR_PX, MIN_CARD_PX } from "./layout";

/** Default shortest activity shown as its own card (1 minute). */
export const DEFAULT_MIN_ACTIVITY_MS = 60_000;
/** Choices offered in Settings › Timesheet › Tracking. */
export const MIN_ACTIVITY_OPTIONS = [30_000, 60_000, 120_000, 300_000] as const;
/** Largest gap bridged when grouping consecutive short spans. */
export const SHORT_GAP_MS = 20_000;
/** How many app/site labels appear in a switching card summary. */
const SWITCHING_APPS_SHOWN = 4;

export type ActivityBlock = {
  id: string;
  started: number;
  ended: number;
  appName: string;
  /** Window title, or ticket summary on a ticket card. */
  title: string | null;
  /** Page domain for a browser span, when known. */
  site: string | null;
  /** Page URL for a browser span, when known. */
  url: string | null;
  /** Ticket key when Quay was frontmost on a ticket. */
  ticketKey: string | null;
  ticketSummary: string | null;
  /** Present for a merged rapid-switching run. */
  switching: { count: number; apps: string[] } | null;
  spans: ActivitySpan[];
};

export type PositionedActivity = {
  /** First block in the item; for a single card, the block itself. */
  block: ActivityBlock;
  /** Blocks shown by this card, oldest first; one entry for a normal card. */
  blocks: ActivityBlock[];
  /** True when several short blocks share one group card. */
  grouped: boolean;
  /** Lines that fit below a group's header; 1 for a normal card. */
  rows: number;
  /** Too short for text (squeezed above the next card): a strip with a tooltip. */
  sliver: boolean;
  startMinutes: number;
  endMinutes: number;
  top: number;
  height: number;
  column: number;
  columns: number;
  tiny: boolean;
};

export type ActivityDayBounds = {
  /** Local start of the selected day, epoch ms. */
  dayStart: number;
  /** Local start of the next day, epoch ms. */
  dayEnd: number;
};

/** Local bounds of a calendar day (`YYYY-MM-DD`), handling DST days. */
export function activityDayBounds(date: string): ActivityDayBounds | null {
  const parts = parseIsoDate(date);
  if (!parts) return null;
  const dayStart = new Date(parts.year, parts.month - 1, parts.day, 0, 0, 0, 0).getTime();
  const dayEnd = new Date(parts.year, parts.month - 1, parts.day + 1, 0, 0, 0, 0).getTime();
  if (!Number.isFinite(dayStart) || !Number.isFinite(dayEnd) || dayEnd <= dayStart) return null;
  return { dayStart, dayEnd };
}

function minutesFromDayStart(ms: number, bounds: ActivityDayBounds): number {
  if (!Number.isFinite(ms)) return 0;
  const clamped = Math.max(bounds.dayStart, Math.min(bounds.dayEnd, ms));
  return (clamped - bounds.dayStart) / 60_000;
}

/** Start of a span within the selected local day, in minutes from day start. */
export function activityStartMinutes(span: ActivitySpan, bounds: ActivityDayBounds): number {
  return minutesFromDayStart(span.started, bounds);
}

/** End of a span within the selected local day, in minutes from day start. */
export function activityEndMinutes(span: ActivitySpan, bounds: ActivityDayBounds): number {
  const start = activityStartMinutes(span, bounds);
  const end = minutesFromDayStart(span.ended, bounds);
  return Math.max(start, end);
}

function cleanText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
}

function appNameOf(span: ActivitySpan): string {
  return span.appName.trim() || span.appId;
}

/** Two consecutive spans with the same identity can merge into one card. */
function spanIdentity(span: ActivitySpan): string {
  const ticket = cleanText(span.ticketKey);
  if (ticket) return `ticket:${ticket.toUpperCase()}`;
  const site = cleanText(span.site);
  if (site) return `site:${site.toLowerCase().replace(/^www\./, "")}`;
  return `app:${span.appId}`;
}

function spanAppLabel(span: ActivitySpan): string {
  const ticket = cleanText(span.ticketKey);
  if (ticket) return ticket;
  const site = cleanText(span.site);
  if (site) return `${appNameOf(span)} · ${site}`;
  return appNameOf(span);
}

function spanTooltipLine(span: ActivitySpan, bounds: ActivityDayBounds): string {
  const clock = formatClock(Math.round(activityStartMinutes(span, bounds)));
  const ticket = cleanText(span.ticketKey);
  if (ticket) {
    const summary = cleanText(span.ticketSummary);
    return `${clock} ${ticket}${summary ? ` · ${summary}` : ""}`;
  }
  const site = cleanText(span.site);
  const title = cleanText(span.title);
  const parts = [appNameOf(span), site, title].filter((part): part is string => part !== null);
  return `${clock} ${parts.join(" · ")}`;
}

function distinctLabels(spans: ActivitySpan[]): string[] {
  const seen: string[] = [];
  for (const span of spans) {
    const label = spanAppLabel(span);
    if (!seen.includes(label)) seen.push(label);
  }
  return seen;
}

type SpanRun = {
  identity: string;
  spans: ActivitySpan[];
  started: number;
  ended: number;
  totalDuration: number;
};

type BlockItem = {
  kind: "run" | "switching" | "short";
  identity: string;
  started: number;
  ended: number;
  spans: ActivitySpan[];
  totalDuration: number;
};

function spanDuration(span: ActivitySpan): number {
  return Math.max(0, span.ended - span.started);
}

function totalDuration(spans: ActivitySpan[]): number {
  return spans.reduce((sum, span) => sum + spanDuration(span), 0);
}

function adjacent(aEnd: number, bStart: number): boolean {
  return bStart - aEnd <= SHORT_GAP_MS;
}

function sortSpans(spans: ActivitySpan[]): ActivitySpan[] {
  return [...spans].sort((a, b) => a.started - b.started || b.ended - a.ended || a.id - b.id);
}

function mergeAdjacentSameIdentity(sorted: ActivitySpan[]): SpanRun[] {
  const runs: SpanRun[] = [];
  for (const span of sorted) {
    const identity = spanIdentity(span);
    const last = runs[runs.length - 1];
    if (last && last.identity === identity && adjacent(last.ended, span.started)) {
      last.spans.push(span);
      last.started = Math.min(last.started, span.started);
      last.ended = Math.max(last.ended, span.ended);
      last.totalDuration = totalDuration(last.spans);
    } else {
      runs.push({
        identity,
        spans: [span],
        started: span.started,
        ended: span.ended,
        totalDuration: spanDuration(span),
      });
    }
  }
  return runs;
}

/**
 * Merges two substantial runs of the same app, site or ticket separated only
 * by short blips whose total is under the threshold. Runs made only of short
 * spans stay part of the Switching fold.
 */
function bridgeShortBlips(runs: SpanRun[], thresholdMs: number): SpanRun[] {
  let changed = true;
  while (changed) {
    changed = false;
    for (let index = 0; index < runs.length; index += 1) {
      const first = runs[index];
      if (!first || first.totalDuration < thresholdMs) continue;
      let shortTotal = 0;
      for (let nextIndex = index + 1; nextIndex < runs.length; nextIndex += 1) {
        const next = runs[nextIndex];
        const previous = runs[nextIndex - 1];
        if (!next || !previous) break;
        if (!adjacent(previous.ended, next.started)) break;
        if (next.identity === first.identity) {
          if (
            nextIndex > index + 1 &&
            next.totalDuration >= thresholdMs &&
            shortTotal < thresholdMs
          ) {
            for (let middle = index + 1; middle <= nextIndex; middle += 1) {
              const middleRun = runs[middle];
              if (middleRun) first.spans.push(...middleRun.spans);
            }
            first.spans = sortSpans(first.spans);
            first.started = Math.min(first.started, next.started);
            first.ended = Math.max(first.ended, next.ended);
            first.totalDuration = totalDuration(first.spans);
            runs.splice(index + 1, nextIndex - index);
            changed = true;
          }
          break;
        }
        if (next.totalDuration >= thresholdMs) break;
        shortTotal += next.totalDuration;
        if (shortTotal >= thresholdMs) break;
      }
      if (changed) break;
    }
  }
  return runs;
}

function dominantIdentity(spans: ActivitySpan[]): string {
  const totals = new Map<string, number>();
  for (const span of spans) {
    const identity = spanIdentity(span);
    totals.set(identity, (totals.get(identity) ?? 0) + spanDuration(span));
  }
  let winner: string | null = null;
  let winnerTotal = -1;
  for (const span of spans) {
    const identity = spanIdentity(span);
    const total = totals.get(identity) ?? 0;
    if (total > winnerTotal) {
      winner = identity;
      winnerTotal = total;
    }
  }
  return winner ?? "app:";
}

function runToBlock(run: SpanRun): ActivityBlock {
  const spans = sortSpans(run.spans);
  const identity = dominantIdentity(spans);
  const dominant = spans.filter((span) => spanIdentity(span) === identity);
  let representative = dominant[0];
  for (const span of dominant) {
    if (representative && spanDuration(span) > spanDuration(representative)) {
      representative = span;
    }
  }
  const first = spans[0];
  const last = spans[spans.length - 1] ?? first;
  const ticketKey = representative ? cleanText(representative.ticketKey) : null;
  const ticketSummary = ticketKey
    ? cleanText(dominant.find((span) => cleanText(span.ticketSummary))?.ticketSummary)
    : null;
  const site = ticketKey ? null : representative ? cleanText(representative.site) : null;
  const url = ticketKey ? null : representative ? cleanText(representative.url) : null;
  const title = ticketKey ? ticketSummary : representative ? cleanText(representative.title) : null;
  return {
    id:
      spans.length > 1 && first && last
        ? `merged-${first.id}-${last.id}`
        : String(first?.id ?? run.started),
    started: run.started,
    ended: run.ended,
    appName: ticketKey ? "Quay" : representative ? appNameOf(representative) : "",
    title,
    site,
    url,
    ticketKey,
    ticketSummary,
    switching: null,
    spans,
  };
}

function switchingBlock(item: BlockItem): ActivityBlock {
  const spans = sortSpans(item.spans);
  const first = spans[0];
  const last = spans[spans.length - 1] ?? first;
  const apps = distinctLabels(spans);
  return {
    id: `switch-${first?.id ?? 0}-${last?.id ?? 0}`,
    started: item.started,
    ended: item.ended,
    appName: "Several apps",
    title: switchingTitle(apps),
    site: null,
    url: null,
    ticketKey: null,
    ticketSummary: null,
    switching: { count: spans.length, apps },
    spans,
  };
}

/**
 * Merges activity spans for the Activity lane.
 *
 * - Only spans that are actually adjacent (gap at most `SHORT_GAP_MS`) can
 *   merge or fold.
 * - A run of consecutive short spans totalling at least `thresholdMs`
 *   becomes a Switching card.
 * - A short span or folded run below the threshold adjacent to a substantial
 *   block is absorbed into that block's `spans` and tooltip only; it never
 *   changes the block's app, title, site or ticket. It extends the block's
 *   start/end only on the directly adjacent side.
 * - A short span or run with no adjacent substantial block is hidden.
 * - Display identity comes from the block's dominant (longest total) app,
 *   site or ticket, never simply `spans[0]`.
 */
export function mergeActivitySpans(
  spans: ActivitySpan[],
  thresholdMs: number = DEFAULT_MIN_ACTIVITY_MS,
): ActivityBlock[] {
  const threshold = Number.isFinite(thresholdMs) && thresholdMs > 0 ? thresholdMs : DEFAULT_MIN_ACTIVITY_MS;
  const sorted = sortSpans(spans.filter((span) => span.ended > span.started));
  let runs = mergeAdjacentSameIdentity(sorted);
  runs = bridgeShortBlips(runs, threshold);

  const items: BlockItem[] = [];
  let index = 0;
  while (index < runs.length) {
    const run = runs[index];
    if (!run) break;
    if (run.totalDuration >= threshold) {
      items.push({
        kind: "run",
        identity: run.identity,
        started: run.started,
        ended: run.ended,
        spans: [...run.spans],
        totalDuration: run.totalDuration,
      });
      index += 1;
      continue;
    }
    const group: SpanRun[] = [run];
    let end = run.ended;
    let total = run.totalDuration;
    let next = index + 1;
    while (next < runs.length) {
      const candidate = runs[next];
      if (!candidate) break;
      if (candidate.totalDuration >= threshold) break;
      if (!adjacent(end, candidate.started)) break;
      group.push(candidate);
      end = Math.max(end, candidate.ended);
      total += candidate.totalDuration;
      next += 1;
    }
    const groupSpans = sortSpans(group.flatMap((item) => item.spans));
    const firstSpan = groupSpans[0];
    const lastSpan = groupSpans[groupSpans.length - 1] ?? firstSpan;
    items.push({
      kind: total >= threshold ? "switching" : "short",
      identity: `switch-${firstSpan?.id ?? 0}-${lastSpan?.id ?? 0}`,
      started: firstSpan?.started ?? run.started,
      ended: end,
      spans: groupSpans,
      totalDuration: total,
    });
    index = next;
  }

  // Absorb (or hide) runs below the threshold. Absorption into a block never
  // changes that block's displayed identity (recomputed from dominant spans)
  // and only extends the directly adjacent edge.
  let position = 0;
  while (position < items.length) {
    const item = items[position];
    if (!item || item.kind !== "short") {
      position += 1;
      continue;
    }
    let absorbed = false;
    for (let left = position - 1; left >= 0; left -= 1) {
      const candidate = items[left];
      if (!candidate || candidate.kind === "short") continue;
      if (adjacent(candidate.ended, item.started) && candidate.ended <= item.started + SHORT_GAP_MS) {
        candidate.spans.push(...item.spans);
        candidate.spans = sortSpans(candidate.spans);
        candidate.ended = Math.max(candidate.ended, item.ended);
        candidate.totalDuration += item.totalDuration;
        absorbed = true;
      }
      break;
    }
    if (!absorbed) {
      for (let right = position + 1; right < items.length; right += 1) {
        const candidate = items[right];
        if (!candidate || candidate.kind === "short") continue;
        if (adjacent(item.ended, candidate.started) && candidate.started >= item.started - SHORT_GAP_MS) {
          candidate.spans.push(...item.spans);
          candidate.spans = sortSpans(candidate.spans);
          candidate.started = Math.min(candidate.started, item.started);
          candidate.totalDuration += item.totalDuration;
          absorbed = true;
        }
        break;
      }
    }
    if (absorbed) {
      items.splice(position, 1);
    } else {
      // Hidden: no adjacent substantial block.
      items.splice(position, 1);
    }
  }

  return items.map((item) => {
    if (item.kind === "switching") return switchingBlock(item);
    return runToBlock({
      identity: item.identity,
      spans: item.spans,
      started: item.started,
      ended: item.ended,
      totalDuration: item.totalDuration,
    });
  });
}

function switchingTitle(apps: string[]): string {
  const shown = apps.slice(0, SWITCHING_APPS_SHOWN).join(", ");
  const extra = apps.length > SWITCHING_APPS_SHOWN ? ` and ${apps.length - SWITCHING_APPS_SHOWN} more` : "";
  return `${shown}${extra}`;
}

function blockTimeRange(block: ActivityBlock, bounds: ActivityDayBounds): string {
  const start = Math.round(activityBlockStartMinutes(block, bounds));
  const end = Math.round(activityBlockEndMinutes(block, bounds));
  const startLabel = formatClock(start);
  const endLabel = formatClock(end);
  return startLabel === endLabel ? startLabel : `${startLabel}-${endLabel}`;
}

export function activityDurationSeconds(block: ActivityBlock, bounds: ActivityDayBounds): number {
  const start = activityBlockStartMinutes(block, bounds);
  const end = activityBlockEndMinutes(block, bounds);
  return Math.max(0, Math.round((end - start) * 60));
}

/** Full text for a card's title attribute (tooltip). */
export function activityBlockTooltip(block: ActivityBlock, bounds: ActivityDayBounds): string {
  if (block.switching) {
    const noun = block.switching.count === 1 ? "switch" : "switches";
    const lines = [
      "Several apps",
      `${block.switching.count} quick ${noun}: ${block.switching.apps.join(", ")}`,
    ];
    for (const span of block.spans.slice(0, 20)) {
      lines.push(spanTooltipLine(span, bounds));
      const url = cleanText(span.url);
      if (url) lines.push(url);
    }
    if (block.spans.length > 20) lines.push(`${block.spans.length - 20} more`);
    return lines.join("\n");
  }
  if (block.ticketKey) {
    const lines = [block.ticketKey];
    if (block.ticketSummary) lines.push(block.ticketSummary);
    lines.push(`${blockTimeRange(block, bounds)} · ${formatDuration(activityDurationSeconds(block, bounds))}`);
    if (block.spans.length > 1) {
      for (const span of block.spans) {
        lines.push(spanTooltipLine(span, bounds));
        const url = cleanText(span.url);
        if (url) lines.push(url);
      }
    }
    return lines.join("\n");
  }
  const lines = [block.appName];
  if (block.site) lines.push(block.site);
  if (block.title) lines.push(block.title);
  if (block.url) lines.push(block.url);
  lines.push(`${blockTimeRange(block, bounds)} · ${formatDuration(activityDurationSeconds(block, bounds))}`);
  if (block.spans.length > 1) {
    for (const span of block.spans) {
      lines.push(spanTooltipLine(span, bounds));
      const url = cleanText(span.url);
      if (url) lines.push(url);
    }
  }
  return lines.join("\n");
}

export function activityBlockStartMinutes(block: ActivityBlock, bounds: ActivityDayBounds): number {
  return minutesFromDayStart(block.started, bounds);
}

export function activityBlockEndMinutes(block: ActivityBlock, bounds: ActivityDayBounds): number {
  const start = activityBlockStartMinutes(block, bounds);
  const end = minutesFromDayStart(block.ended, bounds);
  return Math.max(start, end);
}

/** Gap kept between a short card and the next card below it. */
const CARD_GAP_PX = 2;
/** Smallest strip drawn for squeezed activity, so it can still be hovered. */
const SLIVER_MIN_PX = 4;
/** Below these heights a card or group shows no text, only a strip. */
const CARD_SLIVER_PX = 14;
const GROUP_SLIVER_PX = 22;

/** Total tracked time of the blocks in an Activity group. */
export function activityGroupDurationSeconds(
  blocks: ActivityBlock[],
  bounds: ActivityDayBounds,
): number {
  const minutes = blocks.reduce(
    (sum, block) =>
      sum + Math.max(0, activityBlockEndMinutes(block, bounds) - activityBlockStartMinutes(block, bounds)),
    0,
  );
  return Math.round(minutes * 60);
}

type WorkingActivity = {
  block: ActivityBlock;
  startMinutes: number;
  endMinutes: number;
  durationMinutes: number;
  /** Bottom of a normal card drawn on its own (minimum height included). */
  visualBottom: number;
};

type ActivityUnit = {
  blocks: WorkingActivity[];
  startMinutes: number;
  endMinutes: number;
  grouped: boolean;
  column: number;
  columns: number;
};

function finishActivityCluster(cluster: ActivityUnit[]): void {
  const columnEnds: number[] = [];
  for (const item of cluster) {
    let column = columnEnds.findIndex((end) => end <= item.startMinutes);
    if (column === -1) {
      column = columnEnds.length;
      columnEnds.push(item.endMinutes);
    } else {
      columnEnds[column] = item.endMinutes;
    }
    item.column = column;
  }
  const columns = Math.max(1, columnEnds.length);
  for (const item of cluster) item.columns = columns;
}

/**
 * Places activity blocks in columns where they really overlap, like the other
 * lanes. Consecutive blocks whose drawn cards would collide are gathered into
 * one group card spanning their real times; a later card always keeps its
 * real start, so a short card's minimum height never pushes it down.
 */
export function layoutActivityBlocks(
  blocks: ActivityBlock[],
  startHour: number,
  bounds: ActivityDayBounds,
): PositionedActivity[] {
  const minEffective = (MIN_CARD_PX / HOUR_PX) * 60;
  const groupMinEffective = (GROUP_MIN_PX / HOUR_PX) * 60;

  const sorted: WorkingActivity[] = blocks
    .map((block) => {
      const startMinutes = activityBlockStartMinutes(block, bounds);
      const endMinutes = activityBlockEndMinutes(block, bounds);
      const durationMinutes = endMinutes - startMinutes;
      return {
        block,
        startMinutes,
        endMinutes,
        durationMinutes,
        visualBottom: Math.max(endMinutes, startMinutes + minEffective),
      };
    })
    .sort(
      (a, b) =>
        a.startMinutes - b.startMinutes ||
        a.endMinutes - b.endMinutes ||
        a.block.id.localeCompare(b.block.id),
    );

  const units: ActivityUnit[] = [];
  let index = 0;
  while (index < sorted.length) {
    const first = sorted[index];
    if (!first) break;
    const run: WorkingActivity[] = [first];
    let realEnd = first.endMinutes;
    let drawnBottom = first.visualBottom;
    let previous = first;
    let nextIndex = index + 1;
    while (nextIndex < sorted.length) {
      const candidate = sorted[nextIndex];
      if (!candidate) break;
      // Real overlaps stay separate so they can sit in columns.
      if (candidate.startMinutes < realEnd) break;
      // Long blocks (tall enough to draw at their real size) always keep
      // their own card; short cards above them shrink to fit instead.
      if (first.durationMinutes >= minEffective || candidate.durationMinutes >= minEffective) break;
      // A short candidate chains from the previous block's own minimum
      // height or the group's.
      const visualLimit = Math.max(drawnBottom, previous.visualBottom);
      if (candidate.startMinutes >= visualLimit) break;
      run.push(candidate);
      realEnd = Math.max(realEnd, candidate.endMinutes);
      previous = candidate;
      drawnBottom =
        run.length > 1
          ? Math.max(realEnd, first.startMinutes + groupMinEffective)
          : previous.visualBottom;
      nextIndex += 1;
    }
    index = nextIndex;
    units.push({
      blocks: run,
      startMinutes: first.startMinutes,
      endMinutes: run.length > 1 ? realEnd : first.endMinutes,
      grouped: run.length > 1,
      column: 0,
      columns: 1,
    });
  }

  const laidOut: ActivityUnit[] = [];
  let cluster: ActivityUnit[] = [];
  let clusterEnd = -1;
  for (const unit of units) {
    if (cluster.length > 0 && unit.startMinutes >= clusterEnd) {
      finishActivityCluster(cluster);
      laidOut.push(...cluster);
      cluster = [];
      clusterEnd = -1;
    }
    cluster.push(unit);
    clusterEnd = Math.max(clusterEnd, unit.endMinutes);
  }
  if (cluster.length > 0) {
    finishActivityCluster(cluster);
    laidOut.push(...cluster);
  }

  return laidOut.map((unit) => {
    const top = ((unit.startMinutes - startHour * 60) / 60) * HOUR_PX;
    const realHeight = ((unit.endMinutes - unit.startMinutes) / 60) * HOUR_PX;
    // Like GitHub groups, a short card or group grows to its readable size
    // only into free space: it stops a gap above the next card, never
    // covering or moving it. With no room it is a thin strip at its real time.
    const next = units.find((other) => other !== unit && other.startMinutes >= unit.endMinutes);
    const room = next ? ((next.startMinutes - unit.startMinutes) / 60) * HOUR_PX : Number.POSITIVE_INFINITY;
    const free = room - (unit.grouped ? GROUP_GAP_PX : CARD_GAP_PX);
    const wanted = unit.grouped ? GROUP_MIN_PX : MIN_CARD_PX;
    const floor = Math.min(SLIVER_MIN_PX, room);
    const height = Math.max(realHeight, Math.min(wanted, Math.max(free, floor)));
    const sliver = height < (unit.grouped ? GROUP_SLIVER_PX : CARD_SLIVER_PX);
    const groupedBlocks = unit.blocks.map((item) => item.block);
    const firstBlock = groupedBlocks[0];
    if (!firstBlock) throw new Error("activity unit without a block");
    return {
      block: firstBlock,
      blocks: groupedBlocks,
      grouped: unit.grouped,
      rows: unit.grouped ? groupLineCapacity(height) : 1,
      startMinutes: unit.startMinutes,
      endMinutes: unit.endMinutes,
      top,
      height,
      column: unit.column,
      columns: unit.columns,
      sliver,
      tiny:
        unit.grouped
          ? false
          : unit.endMinutes - unit.startMinutes < 15 || height < 32,
    };
  });
}

/** Hour-range extras for activity blocks so the grid grows to fit early/late activity. */
export function activityHourExtras(
  blocks: ActivityBlock[],
  bounds: ActivityDayBounds,
): { startMinutes: number; endMinutes: number }[] {
  return blocks.map((block) => ({
    startMinutes: activityBlockStartMinutes(block, bounds),
    endMinutes: activityBlockEndMinutes(block, bounds),
  }));
}
