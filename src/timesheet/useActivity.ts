import { useCallback, useEffect, useRef, useState } from "react";
import { events, type ActivitySpan, type TrackingSettings, type TrackingStatus } from "../bindings";
import { useCacheChanged } from "../data/hooks";
import { callCommand } from "./commands";

type TrackingEvent = { payload: { status: TrackingStatus } };

export type TrackingStatusState = {
  status: TrackingStatus | null;
  reload: () => void;
  apply: (status: TrackingStatus) => void;
};

/** Current tracking status, kept fresh from events and window focus. */
export function useTrackingStatus(): TrackingStatusState {
  const [status, setStatus] = useState<TrackingStatus | null>(null);
  const seq = useRef(0);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const reload = useCallback(() => {
    const current = ++seq.current;
    void callCommand<TrackingStatus>("trackingStatus").then((result) => {
      if (!alive.current || current !== seq.current) return;
      if (result?.status === "ok") setStatus(result.data);
    });
  }, []);

  const apply = useCallback((next: TrackingStatus) => {
    seq.current += 1;
    if (alive.current) setStatus(next);
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | undefined;
    const table = events as unknown as {
      trackingStatusChanged?: {
        listen?: (handler: (event: TrackingEvent) => void) => Promise<() => void>;
      };
    };
    const listen = table.trackingStatusChanged?.listen;
    if (typeof listen === "function") {
      void listen
        .call(table.trackingStatusChanged, (event) => {
          if (live) setStatus(event.payload.status);
        })
        .then((un) => {
          if (live) unlisten = un;
          else un();
        })
        .catch(() => {});
    }
    return () => {
      live = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    const onFocus = () => reload();
    const onVisibility = () => {
      if (document.visibilityState === "visible") reload();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [reload]);

  return { status, reload, apply };
}

export type ActivityDayState = {
  spans: ActivitySpan[];
  loading: boolean;
};

/** Recorded activity spans for one local day (`YYYY-MM-DD`). */
export function useActivityDay(date: string): ActivityDayState {
  const [state, setState] = useState<{ date: string; spans: ActivitySpan[]; loading: boolean }>({
    date: "",
    spans: [],
    loading: true,
  });
  const [tick, setTick] = useState(0);
  const seq = useRef(0);

  useCacheChanged((change) => {
    if (change.activity === true) setTick((value) => value + 1);
  });

  useEffect(() => {
    let live = true;
    const current = ++seq.current;
    void callCommand<ActivitySpan[]>("activitySpans", date).then((result) => {
      if (!live || current !== seq.current) return;
      setState({
        date,
        spans: result?.status === "ok" && Array.isArray(result.data) ? result.data : [],
        loading: false,
      });
    });
    return () => {
      live = false;
    };
  }, [date, tick]);

  if (state.date !== date) return { spans: [], loading: true };
  return { spans: state.spans, loading: state.loading };
}

export type TrackingSettingsState = {
  settings: TrackingSettings | null;
};

/** Current tracking settings, loaded on mount for display preferences. */
export function useTrackingSettings(): TrackingSettingsState {
  const [settings, setSettings] = useState<TrackingSettings | null>(null);
  useEffect(() => {
    let live = true;
    void callCommand<TrackingSettings>("trackingSettings").then((result) => {
      if (!live) return;
      if (result?.status === "ok") setSettings(result.data);
    });
    return () => {
      live = false;
    };
  }, []);
  return { settings };
}
