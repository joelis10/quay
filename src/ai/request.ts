import { useCallback, useEffect, useRef, useState } from "react";
import { commands, events, type CommandError, type TicketAiState } from "../bindings";

export type Result<T> = { status: "ok"; data: T } | { status: "error"; error: CommandError };

function asCommandError(error: unknown): CommandError {
  if (error && typeof error === "object" && "kind" in error) return error as CommandError;
  return { kind: "network", message: error instanceof Error ? error.message : "" };
}

/** Calls an AI command if the bindings provide it. Older test mocks omit them. */
export async function callAi<T>(name: string, ...args: unknown[]): Promise<Result<T> | null> {
  const table = commands as unknown as Record<string, unknown>;
  const fn = table[name];
  if (typeof fn !== "function") return null;
  try {
    return await (fn as (...values: unknown[]) => Promise<Result<T>>).apply(commands, args);
  } catch (error: unknown) {
    return { status: "error", error: asCommandError(error) };
  }
}

export function aiErrorText(error: CommandError | null | undefined, fallback = "Something went wrong"): string {
  if (!error) return fallback;
  if ("message" in error && typeof error.message === "string" && error.message !== "") {
    return error.message;
  }
  if (error.kind === "notConnected") return "Not connected";
  return fallback;
}

export function isCancelled(error: CommandError | null | undefined): boolean {
  return Boolean(error && "message" in error && error.message === "Cancelled");
}

export type StreamEvent = { requestId: string; delta: string };

/** Subscribes to ai-stream events for one request id. Safe when events are mocked. */
export async function listenAiStream(
  requestId: string,
  onDelta: (delta: string) => void,
): Promise<() => void> {
  const source = (events as unknown as Record<string, unknown>).aiStream as
    | {
        listen?: (callback: (event: { payload: StreamEvent }) => void) => Promise<() => void>;
      }
    | undefined;
  if (!source || typeof source.listen !== "function") return () => {};
  try {
    const unlisten = await source.listen((event) => {
      if (event.payload && event.payload.requestId === requestId) {
        onDelta(event.payload.delta);
      }
    });
    return typeof unlisten === "function" ? unlisten : () => {};
  } catch {
    return () => {};
  }
}

let requestSeq = 0;

export function newRequestId(prefix: string): string {
  requestSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${requestSeq}`;
}

export type AiRun<T> = {
  busy: boolean;
  text: string;
  error: string | null;
  run: (
    command: string,
    args: (requestId: string) => unknown[],
    options?: { stream?: boolean },
  ) => Promise<T | null>;
  cancel: () => void;
  clear: () => void;
};

/**
 * Runs one AI command at a time with streaming text, Cancel and cleanup on
 * unmount. Cancelling calls `ai_cancel` and bumps the stream listener.
 */
export function useAiRun<T>(): AiRun<T> {
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const activeRef = useRef<{ id: string; unlisten: (() => void) | null; alive: boolean } | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const active = activeRef.current;
      activeRef.current = null;
      if (active) {
        active.alive = false;
        active.unlisten?.();
        void callAi("aiCancel", active.id);
      }
    };
  }, []);

  const cancel = useCallback(() => {
    const active = activeRef.current;
    if (!active) return;
    activeRef.current = null;
    active.alive = false;
    active.unlisten?.();
    active.unlisten = null;
    void callAi("aiCancel", active.id);
    if (mountedRef.current) {
      setBusy(false);
      setText("");
      setError(null);
    }
  }, []);

  const clear = useCallback(() => {
    setError(null);
    setText("");
  }, []);

  const run = useCallback(
    async (
      command: string,
      args: (requestId: string) => unknown[],
      options?: { stream?: boolean },
    ): Promise<T | null> => {
      const previous = activeRef.current;
      if (previous) {
        previous.alive = false;
        previous.unlisten?.();
        void callAi("aiCancel", previous.id);
      }
      const requestId = newRequestId(command.replace(/^ai_/, "") || "request");
      const active = { id: requestId, unlisten: null as (() => void) | null, alive: true };
      activeRef.current = active;
      if (mountedRef.current) {
        setBusy(true);
        setError(null);
        setText("");
      }
      const stream = options?.stream !== false;
      if (stream) {
        active.unlisten = await listenAiStream(requestId, (delta) => {
          if (!active.alive || !mountedRef.current) return;
          setText((previousText) => previousText + delta);
        });
      }
      if (!active.alive) {
        active.unlisten?.();
        return null;
      }
      const result = await callAi<T>(command, ...args(requestId));
      active.unlisten?.();
      active.unlisten = null;
      if (activeRef.current === active) activeRef.current = null;
      if (!mountedRef.current || !active.alive) return null;
      setBusy(false);
      if (!result) {
        setError("AI isn't available in this build.");
        return null;
      }
      if (result.status === "ok") {
        setText("");
        return result.data;
      }
      if (isCancelled(result.error)) {
        setText("");
        return null;
      }
      setText("");
      setError(aiErrorText(result.error));
      return null;
    },
    [],
  );

  return { busy, text, error, run, cancel, clear };
}

type AccessSnapshot = {
  state: TicketAiState | null;
  loading: boolean;
  version: number;
};

const accessListeners = new Set<() => void>();
const accessCache = new Map<string, TicketAiState>();

function notifyAccess(): void {
  for (const listener of accessListeners) listener();
}

/** Tells every mounted ticket AI component to reload after an override. */
export function refreshTicketAiState(): void {
  notifyAccess();
}

export function useTicketAiState(ticketKey: string): {
  state: TicketAiState | null;
  setOverride: (enabled: boolean) => Promise<TicketAiState | null>;
  busy: boolean;
} {
  const [snapshot, setSnapshot] = useState<AccessSnapshot>({
    state: accessCache.get(ticketKey) ?? null,
    loading: true,
    version: 0,
  });
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const listener = () => setTick((value) => value + 1);
    accessListeners.add(listener);
    return () => {
      accessListeners.delete(listener);
    };
  }, []);

  useEffect(() => {
    let live = true;
    void (async () => {
      const result = await callAi<TicketAiState>("aiTicketState", ticketKey);
      if (!live) return;
      if (result && result.status === "ok") {
        accessCache.set(ticketKey, result.data);
        setSnapshot((current) => ({
          state: result.data,
          loading: false,
          version: current.version + 1,
        }));
      } else {
        setSnapshot((current) => ({ ...current, loading: false, version: current.version + 1 }));
      }
    })();
    return () => {
      live = false;
    };
  }, [ticketKey, tick]);

  const setOverride = useCallback(
    async (enabled: boolean) => {
      if (busy) return null;
      setBusy(true);
      const result = await callAi<TicketAiState>("aiSetTicketOverride", ticketKey, enabled);
      setBusy(false);
      if (result && result.status === "ok") {
        accessCache.set(ticketKey, result.data);
        setSnapshot((current) => ({ ...current, state: result.data }));
        notifyAccess();
        return result.data;
      }
      notifyAccess();
      return null;
    },
    [busy, ticketKey],
  );

  return { state: snapshot.state, setOverride, busy };
}

// ---- overview store -------------------------------------------------------

type OverviewSnapshot = {
  overview: import("../bindings").AiOverview | null;
  loaded: boolean;
  version: number;
};

let overviewSnapshot: OverviewSnapshot = { overview: null, loaded: false, version: 0 };
let overviewInflight: Promise<void> | null = null;
const overviewListeners = new Set<() => void>();

function notifyOverview(): void {
  for (const listener of overviewListeners) listener();
}

export function useAiOverview(): {
  overview: import("../bindings").AiOverview | null;
  loaded: boolean;
  reload: () => Promise<void>;
} {
  const [snapshot, setSnapshot] = useState<OverviewSnapshot>(overviewSnapshot);

  useEffect(() => {
    const listener = () => setSnapshot(overviewSnapshot);
    overviewListeners.add(listener);
    if (!overviewSnapshot.loaded) void reloadAiOverview();
    return () => {
      overviewListeners.delete(listener);
    };
  }, []);

  const reload = useCallback(() => reloadAiOverview(), []);
  return { overview: snapshot.overview, loaded: snapshot.loaded, reload };
}

export async function reloadAiOverview(): Promise<void> {
  if (overviewInflight) {
    await overviewInflight;
    return;
  }
  overviewInflight = (async () => {
    const result = await callAi<import("../bindings").AiOverview>("aiOverview");
    if (result && result.status === "ok") {
      overviewSnapshot = {
        overview: result.data,
        loaded: true,
        version: overviewSnapshot.version + 1,
      };
    } else {
      overviewSnapshot = { ...overviewSnapshot, loaded: true, version: overviewSnapshot.version + 1 };
    }
    notifyOverview();
  })();
  try {
    await overviewInflight;
  } finally {
    overviewInflight = null;
  }
}

export function resetAiStoreForTests(): void {
  overviewSnapshot = { overview: null, loaded: false, version: 0 };
  overviewInflight = null;
  accessCache.clear();
  overviewListeners.clear();
  accessListeners.clear();
}
