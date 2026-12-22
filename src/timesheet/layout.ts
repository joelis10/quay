import type { TempoEntry } from "../bindings";

export const HOUR_PX = 72;
export const MIN_CARD_PX = 24;
/** Short cards keep a visual height of at least this many minutes. */
export const MIN_EFFECTIVE_MINUTES = (MIN_CARD_PX / HOUR_PX) * 60;
export const DEFAULT_START_HOUR = 8;
export const DEFAULT_END_HOUR = 18;

/** Minutes from midnight for a worklog start, read as local wall clock via UTC. */
export function startMinutesOfDay(started: number): number {
  const date = new Date(started);
  if (Number.isNaN(date.getTime())) return 0;
  return date.getUTCHours() * 60 + date.getUTCMinutes() + date.getUTCSeconds() / 60;
}

export function entryEndMinutes(entry: TempoEntry): number {
  return startMinutesOfDay(entry.started) + Math.max(0, entry.durationSeconds) / 60;
}

export type HourRangeExtra = { startMinutes: number; endMinutes: number };

export function computeHourRange(
  entries: TempoEntry[],
  options: { nowMinutes?: number } = {},
  extras: HourRangeExtra[] = [],
): { startHour: number; endHour: number } {
  let startHour = DEFAULT_START_HOUR;
  let endHour = DEFAULT_END_HOUR;
  for (const entry of entries) {
    const start = startMinutesOfDay(entry.started);
    const end = start + Math.max(0, entry.durationSeconds) / 60;
    startHour = Math.min(startHour, Math.floor(start / 60));
    endHour = Math.max(endHour, Math.ceil(end / 60));
  }
  for (const extra of extras) {
    startHour = Math.min(startHour, Math.floor(extra.startMinutes / 60));
    endHour = Math.max(endHour, Math.ceil(Math.max(extra.startMinutes, extra.endMinutes) / 60));
  }
  if (options.nowMinutes !== undefined) {
    const now = options.nowMinutes;
    if (now < startHour * 60) startHour = Math.max(0, Math.floor(now / 60));
    if (now > endHour * 60) endHour = Math.min(48, Math.ceil(now / 60));
  }
  startHour = Math.max(0, Math.min(23, startHour));
  endHour = Math.max(startHour + 1, Math.min(48, endHour));
  return { startHour, endHour };
}

export type PositionedEntry = {
  entry: TempoEntry;
  startMinutes: number;
  durationMinutes: number;
  top: number;
  height: number;
  column: number;
  columns: number;
  tiny: boolean;
};

type Working = {
  entry: TempoEntry;
  startMinutes: number;
  durationMinutes: number;
  visualEnd: number;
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

/** Places entries in side-by-side columns when their times overlap. */
export function layoutDayEntries(entries: TempoEntry[], startHour: number): PositionedEntry[] {
  const sorted: Working[] = entries
    .map((entry) => {
      const startMinutes = startMinutesOfDay(entry.started);
      const durationMinutes = Math.max(0, entry.durationSeconds) / 60;
      return {
        entry,
        startMinutes,
        durationMinutes,
        visualEnd: Math.max(startMinutes + durationMinutes, startMinutes + MIN_EFFECTIVE_MINUTES),
        column: 0,
        columns: 1,
      };
    })
    .sort(
      (a, b) =>
        a.startMinutes - b.startMinutes ||
        a.visualEnd - b.visualEnd ||
        a.entry.tempoId.localeCompare(b.entry.tempoId),
    );

  const laidOut: Working[] = [];
  let cluster: Working[] = [];
  let clusterEnd = -1;
  for (const item of sorted) {
    if (cluster.length > 0 && item.startMinutes >= clusterEnd) {
      laidOut.push(...finishCluster(cluster));
      cluster = [];
      clusterEnd = -1;
    }
    cluster.push(item);
    clusterEnd = Math.max(clusterEnd, item.visualEnd);
  }
  if (cluster.length > 0) laidOut.push(...finishCluster(cluster));

  return laidOut.map((item) => {
    const top = ((item.startMinutes - startHour * 60) / 60) * HOUR_PX;
    const actualHeight = (item.durationMinutes / 60) * HOUR_PX;
    const height = Math.max(MIN_CARD_PX, actualHeight);
    return {
      entry: item.entry,
      startMinutes: item.startMinutes,
      durationMinutes: item.durationMinutes,
      top,
      height,
      column: item.column,
      columns: item.columns,
      tiny: item.entry.durationSeconds < 15 * 60 || actualHeight < 32,
    };
  });
}

/** End of the last entry on a day, else 09:00, as minutes from midnight. */
export function defaultStartMinutes(entries: TempoEntry[]): number {
  if (entries.length === 0) return 9 * 60;
  let latest = 0;
  for (const entry of entries) latest = Math.max(latest, entryEndMinutes(entry));
  return Math.max(0, Math.min(23 * 60 + 59, Math.round(latest)));
}

export function roundToQuarter(minutes: number): number {
  const rounded = Math.round(minutes / 15) * 15;
  return Math.max(0, Math.min(23 * 60 + 45, rounded));
}
