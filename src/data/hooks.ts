import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  commands,
  events,
  type CacheChanged,
  type CommandError,
  type Connection,
  type Dashboard,
  type SpaceSummary,
  type SyncStatus,
} from "../bindings";

type Result<T> = { status: "ok"; data: T } | { status: "error"; error: CommandError };

export type AsyncData<T> = {
  data: T | undefined;
  error: CommandError | null;
  loading: boolean;
  reload: () => void;
};

function asCommandError(e: unknown): CommandError {
  if (e && typeof e === "object" && "kind" in e) return e as CommandError;
  return { kind: "network", message: e instanceof Error ? e.message : "" };
}

function useAsync<T>(fetcher: () => Promise<Result<T>>): AsyncData<T> {
  const [state, setState] = useState<{
    data: T | undefined;
    error: CommandError | null;
    loading: boolean;
  }>({ data: undefined, error: null, loading: true });
  const [seq, setSeq] = useState(0);
  const reload = useCallback(() => {
    setState((s) => ({ ...s, loading: true }));
    setSeq((n) => n + 1);
  }, []);

  useEffect(() => {
    let live = true;
    fetcher()
      .then((r) => {
        if (!live) return;
        setState((s) =>
          r.status === "ok"
            ? { data: r.data, error: null, loading: false }
            : { data: s.data, error: r.error, loading: false },
        );
      })
      .catch((e: unknown) => {
        if (!live) return;
        setState((s) => ({ ...s, error: asCommandError(e), loading: false }));
      });
    return () => {
      live = false;
    };
  }, [fetcher, seq]);

  return { ...state, reload };
}

export function useConnection(): AsyncData<Connection | null> {
  return useAsync<Connection | null>(commands.connection);
}

const dashboardListeners = new Set<() => void>();

/** Tells mounted dashboard views that saved dashboards changed. */
export function notifyDashboardsChanged(): void {
  for (const listener of dashboardListeners) listener();
}

export function useDashboards(): AsyncData<Dashboard[]> {
  const result = useAsync<Dashboard[]>(commands.dashboards);
  const { reload } = result;
  useEffect(() => {
    dashboardListeners.add(reload);
    return () => {
      dashboardListeners.delete(reload);
    };
  }, [reload]);
  return result;
}

export function useCacheChanged(cb: (change: CacheChanged) => void): void {
  const cbRef = useRef(cb);
  useEffect(() => {
    cbRef.current = cb;
  });

  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | undefined;
    events.cacheChanged
      .listen((e) => {
        if (live) cbRef.current(e.payload);
      })
      .then((un) => {
        if (live) unlisten = un;
        else un();
      })
      .catch(() => {});
    return () => {
      live = false;
      if (unlisten) {
        unlisten();
        unlisten = undefined;
      }
    };
  }, []);
}

export function useSpaces(): AsyncData<SpaceSummary[]> {
  const result = useAsync<SpaceSummary[]>(commands.spaces);
  const { reload } = result;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
      }
    };
  }, []);

  useCacheChanged(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      reload();
    }, 300);
  });

  return result;
}

export function useSyncStatus(): AsyncData<SyncStatus> {
  const [state, setState] = useState<{
    data: SyncStatus | undefined;
    error: CommandError | null;
    loading: boolean;
  }>({ data: undefined, error: null, loading: true });
  const [seq, setSeq] = useState(0);
  const reload = useCallback(() => {
    setState((s) => ({ ...s, loading: true }));
    setSeq((n) => n + 1);
  }, []);

  useEffect(() => {
    let live = true;
    commands
      .syncStatus()
      .then((r) => {
        if (!live) return;
        setState((s) =>
          r.status === "ok"
            ? { data: r.data, error: null, loading: false }
            : { data: s.data, error: r.error, loading: false },
        );
      })
      .catch((e: unknown) => {
        if (!live) return;
        setState((s) => ({ ...s, error: asCommandError(e), loading: false }));
      });
    return () => {
      live = false;
    };
  }, [seq]);

  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | undefined;
    events.syncStatus
      .listen((e) => {
        if (live) setState({ data: e.payload, error: null, loading: false });
      })
      .then((un) => {
        if (live) unlisten = un;
        else un();
      })
      .catch(() => {});
    return () => {
      live = false;
      if (unlisten) {
        unlisten();
        unlisten = undefined;
      }
    };
  }, []);

  return { ...state, reload };
}

type UiSnapshot = { value: unknown; ready: boolean };

type UiEntry = {
  snapshot: UiSnapshot;
  dirty: boolean;
  started: boolean;
  listeners: Set<() => void>;
};

const uiStore = new Map<string, UiEntry>();

function notify(entry: UiEntry): void {
  for (const listener of entry.listeners) listener();
}

function entryFor(key: string, fallback: unknown): UiEntry {
  const existing = uiStore.get(key);
  if (existing) return existing;
  const entry: UiEntry = {
    snapshot: { value: fallback, ready: false },
    dirty: false,
    started: false,
    listeners: new Set(),
  };
  uiStore.set(key, entry);
  return entry;
}

function startLoad(key: string, entry: UiEntry): void {
  if (entry.started) return;
  entry.started = true;
  commands
    .uiState(key)
    .then((r) => {
      let value = entry.snapshot.value;
      if (!entry.dirty && r.status === "ok" && r.data !== null) {
        try {
          value = JSON.parse(r.data) as unknown;
        } catch {
          // Keep the fallback when stored text is not valid JSON.
        }
      }
      entry.snapshot = { value, ready: true };
      notify(entry);
    })
    .catch(() => {
      // Let the next component that mounts with this key try again.
      entry.started = false;
      entry.snapshot = { ...entry.snapshot, ready: true };
      notify(entry);
    });
}

export function resetUiStateStoreForTests(): void {
  uiStore.clear();
}

function writeEntry(key: string, entry: UiEntry, resolved: unknown): void {
  entry.dirty = true;
  entry.snapshot = { value: resolved, ready: entry.snapshot.ready };
  notify(entry);
  commands.setUiState(key, JSON.stringify(resolved)).catch(() => {});
}

export function useUiState<T>(
  key: string,
  fallback: T,
): [T, (next: T | ((prev: T) => T)) => void, boolean] {
  const entry = entryFor(key, fallback);

  const subscribe = useCallback(
    (listener: () => void) => {
      entry.listeners.add(listener);
      startLoad(key, entry);
      return () => {
        entry.listeners.delete(listener);
      };
    },
    [entry, key],
  );

  const getSnapshot = useCallback(() => entry.snapshot, [entry]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);

  const set = useCallback(
    (next: T | ((prev: T) => T)) => {
      const previous = entry.snapshot.value as T;
      const resolved = typeof next === "function" ? (next as (prev: T) => T)(previous) : next;
      writeEntry(key, entry, resolved);
    },
    [entry, key],
  );

  // False until the stored value (or its absence) is known, so callers can
  // hold off rendering instead of flashing the fallback.
  return [snapshot.value as T, set, snapshot.ready];
}

export function errorText(e: CommandError): string {
  switch (e.kind) {
    case "auth":
      return "Jira rejected the email or token";
    case "network":
      return "Can't reach Jira";
    case "invalid":
      return e.message;
    case "keychain":
      return "Keychain unavailable";
    case "notConnected":
      return "Not connected";
    default:
      return "message" in e && e.message ? e.message : "Something went wrong";
  }
}

export { useTempoConnection, useTempoWeek } from "../tempo/useTempoWeek";
export type { TempoWeekData } from "../tempo/useTempoWeek";
