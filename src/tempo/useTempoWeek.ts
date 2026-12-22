import { useSyncExternalStore } from "react";
import {
  commands,
  events,
  type TempoConnection,
  type TempoWeek,
} from "../bindings";
import { localDate } from "./format";

export type TempoWeekData = {
  /** `null` until `tempoConnection` answers, then whether Tempo is set up. */
  connected: boolean | null;
  week: TempoWeek | null;
  /** Today's local date as `YYYY-MM-DD`. */
  today: string;
};

type State = TempoWeekData & { connection: TempoConnection | null };

const INITIAL: TempoWeekData = { connected: null, week: null, today: localDate() };

// One shared store: the sidebar, Tempo panels and anything else watching Tempo
// see the same connection, week and midnight rollover from one subscription.
// The last unsubscribe stops the listener and timer and resets the store.
let state: State = { ...INITIAL, connection: null };
let weekSnapshot: TempoWeekData = INITIAL;
let connectionSnapshot: TempoConnection | null = null;
const listeners = new Set<() => void>();
let generation = 0;
let loadSeq = 0;
let unlisten: (() => void) | null = null;
let midnightTimer: ReturnType<typeof setTimeout> | null = null;

function setState(next: State): void {
  state = next;
  weekSnapshot = { connected: next.connected, week: next.week, today: next.today };
  connectionSnapshot = next.connection;
  for (const listener of listeners) listener();
}

function resetState(): void {
  const today = localDate();
  state = { connected: null, connection: null, week: null, today };
  weekSnapshot = { connected: null, week: null, today };
  connectionSnapshot = null;
}

function msUntilMidnight(): number {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
  return Math.max(0, next.getTime() - now.getTime());
}

function armMidnight(g: number): void {
  if (midnightTimer !== null) clearTimeout(midnightTimer);
  midnightTimer = setTimeout(() => {
    midnightTimer = null;
    if (g !== generation || listeners.size === 0) return;
    const today = localDate();
    if (state.today !== today) setState({ ...state, today });
    armMidnight(g);
    void load(g);
  }, msUntilMidnight());
}

async function load(g: number): Promise<void> {
  const seq = ++loadSeq;
  const current = () => g === generation && listeners.size > 0 && seq === loadSeq;

  let connResult;
  try {
    connResult = await commands.tempoConnection();
  } catch {
    if (current() && state.connected === null) {
      setState({ ...state, connected: false, connection: null, week: null });
    }
    return;
  }
  if (!current()) return;

  if (connResult.status !== "ok") {
    if (state.connected === null) setState({ ...state, connected: false });
    return;
  }
  if (connResult.data === null) {
    setState({ connected: false, connection: null, week: null, today: localDate() });
    return;
  }

  if (state.connected !== true) {
    setState({ ...state, connected: true, connection: connResult.data });
  } else {
    setState({ ...state, connection: connResult.data });
  }

  let weekResult;
  try {
    weekResult = await commands.tempoWeek(localDate());
  } catch {
    return;
  }
  if (!current()) return;

  const today = localDate();
  if (weekResult.status === "ok") {
    setState({ ...state, today, week: weekResult.data });
  } else if (state.today !== today) {
    setState({ ...state, today });
  }
}

function start(): void {
  generation += 1;
  const g = generation;
  resetState();
  armMidnight(g);

  events.cacheChanged
    .listen((event) => {
      if (g !== generation || listeners.size === 0) return;
      if (event.payload.worklogs === true) void load(g);
    })
    .then((un) => {
      if (g === generation && listeners.size > 0) unlisten = un;
      else un();
    })
    .catch(() => {});

  void load(g);
}

function stop(): void {
  generation += 1;
  loadSeq += 1;
  if (midnightTimer !== null) {
    clearTimeout(midnightTimer);
    midnightTimer = null;
  }
  if (unlisten) {
    const fn = unlisten;
    unlisten = null;
    try {
      fn();
    } catch {
      // Already unlistened.
    }
  }
  resetState();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) start();
  return () => {
    if (!listeners.delete(listener)) return;
    if (listeners.size === 0) stop();
  };
}

function getWeekSnapshot(): TempoWeekData {
  return weekSnapshot;
}

function getConnectionSnapshot(): TempoConnection | null {
  return connectionSnapshot;
}

export function useTempoWeek(): TempoWeekData {
  return useSyncExternalStore(subscribe, getWeekSnapshot, getWeekSnapshot);
}

/** The full connection, including `lastError`, from the same shared Tempo store. */
export function useTempoConnection(): TempoConnection | null {
  return useSyncExternalStore(subscribe, getConnectionSnapshot, getConnectionSnapshot);
}
