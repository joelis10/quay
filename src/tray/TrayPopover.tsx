import { useCallback, useEffect, useRef, useState } from "react";
import {
  events,
  type CurrentActivity,
  type TrayActivity,
  type TrackingMode,
  type TrackingStatus,
} from "../bindings";
import { useCacheChanged } from "../data/hooks";
import { applyStartupPreferences } from "../shell/startupPreferences";
import { formatDuration, localDate } from "../tempo/format";
import { callCommand } from "../timesheet/commands";
import { useTrackingStatus } from "../timesheet/useActivity";
import { Icon, Spinner } from "../ui/Icon";
import { shortcutLabel } from "../ui/format";
import { formatElapsed } from "./format";
import { useTrayPlatform } from "./useTrayPlatform";
import "../styles/tray.css";

const MODES: { value: TrackingMode; label: string }[] = [
  { value: "automatic", label: "Automatic" },
  { value: "onDemand", label: "On demand" },
  { value: "off", label: "Off" },
];

function errorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message !== "") return message;
  }
  if (error instanceof Error && error.message !== "") return error.message;
  return fallback;
}

function statusLabel(status: TrackingStatus | null): string {
  if (!status) return "Checking";
  if (!status.supported) return "Not supported";
  if (status.mode === "off") return "Off";
  if (!status.recording) return "Paused";
  return "Recording";
}

/** The second line: a ticket's summary, or the site and window title. */
function currentDetail(current: CurrentActivity): string {
  if (current.ticketKey) return current.ticketSummary ?? current.ticketKey;
  const title = current.title ?? "No window title";
  return current.site ? `${current.site} · ${title}` : title;
}

function titlesOff(status: TrackingStatus | null): boolean {
  if (!status) return false;
  return (
    status.accessibility === "notAllowed" ||
    (status.supported && status.accessibility === "unsupported")
  );
}

function emptyCopy(status: TrackingStatus | null): { title: string; detail: string } {
  if (!status) return { title: "Checking", detail: "Loading tracking status" };
  if (!status.supported) {
    return { title: "Tracking isn't supported", detail: "Not available on this system" };
  }
  if (status.mode === "off") {
    return { title: "Tracking is off", detail: "Nothing is being recorded" };
  }
  if (!status.recording) {
    return { title: "Nothing tracked", detail: "Start tracking to record activity" };
  }
  return { title: "Nothing tracked yet", detail: "Switch to an app to start" };
}

export function TrayPopover() {
  const platform = useTrayPlatform();
  const { status, apply } = useTrackingStatus();
  const [activity, setActivity] = useState<TrayActivity | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState<"toggle" | "mode" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const activitySeq = useRef(0);
  const shownRef = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const loadActivity = useCallback(() => {
    const seq = ++activitySeq.current;
    const date = localDate(new Date());
    void callCommand<TrayActivity>("trayActivity", date).then((result) => {
      if (!alive.current || seq !== activitySeq.current) return;
      if (result?.status === "ok") setActivity(result.data);
    });
  }, []);

  const markShown = useCallback(() => {
    if (shownRef.current) return;
    shownRef.current = true;
    setShown(true);
    setNow(Date.now());
    loadActivity();
    void applyStartupPreferences();
  }, [loadActivity]);

  useCacheChanged((change) => {
    if (change.activity === true && shownRef.current) loadActivity();
  });

  useEffect(() => {
    let live = true;
    let unShown: (() => void) | undefined;
    let unHidden: (() => void) | undefined;
    const register = async () => {
      try {
        const shownEvent = events.trayPopoverShown;
        if (shownEvent && typeof shownEvent.listen === "function") {
          const un = await shownEvent.listen(() => {
            if (!live) return;
            markShown();
          });
          if (live) unShown = un;
          else un();
        }
        const hiddenEvent = events.trayPopoverHidden;
        if (hiddenEvent && typeof hiddenEvent.listen === "function") {
          const un = await hiddenEvent.listen(() => {
            if (!live) return;
            shownRef.current = false;
            setShown(false);
          });
          if (live) unHidden = un;
          else un();
        }
        if (live) void callCommand("trayPopoverReady");
      } catch {
        // Events unavailable (for example a minimal test harness).
      }
    };
    void register();
    return () => {
      live = false;
      unShown?.();
      unHidden?.();
    };
  }, [loadActivity, markShown]);

  // Fallback if a shown event is missed: showing the window focuses it.
  // Hiding is still driven by the hidden event so Wayland popovers that never
  // gain focus stay open.
  useEffect(() => {
    const onFocus = () => markShown();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [markShown]);

  useEffect(() => {
    if (!shown) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      loadActivity();
    }, 1000);
    return () => clearInterval(timer);
  }, [shown, loadActivity]);

  useEffect(() => {
    if (shownRef.current) loadActivity();
  }, [status?.recording, status?.mode, status?.accessibility, loadActivity]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const modifier = platform === "macos" ? event.metaKey : event.ctrlKey;
      if (
        modifier &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "q"
      ) {
        event.preventDefault();
        void callCommand("quitApp");
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        void callCommand("hideTrayPopover");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [platform]);

  const changeMode = async (mode: TrackingMode, kind: "toggle" | "mode") => {
    if (busy !== null || status?.mode === mode) {
      setBusy(null);
      return;
    }
    setBusy(kind);
    setError(null);
    const result = await callCommand("setTrackingMode", mode);
    if (!alive.current) return;
    setBusy(null);
    if (result?.status === "error") {
      setError(errorMessage(result.error, "Couldn't change the mode"));
    }
  };

  const toggleTracking = async () => {
    if (!status || busy !== null || !status.supported) return;
    if (status.mode === "onDemand") {
      setBusy("toggle");
      setError(null);
      const result = await callCommand<TrackingStatus>("setTrackingRecording", !status.recording);
      if (!alive.current) return;
      setBusy(null);
      if (result?.status === "ok") apply(result.data);
      else if (result?.status === "error") {
        setError(errorMessage(result.error, "Couldn't change tracking"));
      }
      return;
    }
    if (status.mode === "automatic" && status.recording) {
      await changeMode("off", "toggle");
    } else if (status.mode === "off") {
      await changeMode("automatic", "toggle");
    }
  };

  const openQuay = () => {
    void callCommand("openMainWindow");
  };

  const quitQuay = () => {
    void callCommand("quitApp");
  };

  const current =
    status?.recording === true && status.mode !== "off" ? (activity?.current ?? null) : null;
  const recording = status?.recording === true;
  const showTitlesOff = titlesOff(status);
  const empty = emptyCopy(status);
  const elapsedSeconds =
    current !== null ? Math.max(0, Math.floor((now - current.started) / 1000)) : 0;
  const todaySeconds = activity ? Math.floor(activity.todayTrackedMs / 1000) : 0;
  const controlsDisabled = !status || busy !== null || !status.supported;
  const modeDisabled = !status || busy !== null;

  return (
    <div className="tray-pop" aria-busy={status === null || undefined}>
      <header className="tray-head">
        <span className="tray-status">
          <span className={"tray-rec" + (recording ? " on" : "")} aria-hidden="true" />
          <span>{statusLabel(status)}</span>
        </span>
        {showTitlesOff ? <span className="tag warn">Titles off</span> : null}
        <span className="tray-today">
          Today <b className="mono">{formatDuration(todaySeconds)}</b>
        </span>
      </header>

      <section className="tray-now" aria-live="polite">
        {current ? (
          <>
            <div className="tray-now-head">
              {current.ticketKey ? (
                <span className="tray-app mono">{current.ticketKey}</span>
              ) : (
                <span className="tray-app">{current.appName}</span>
              )}
              <span className="tray-elapsed mono">{formatElapsed(elapsedSeconds)}</span>
            </div>
            <div className="tray-title muted" title={currentDetail(current)}>
              {currentDetail(current)}
            </div>
          </>
        ) : (
          <>
            <div className="tray-app">{empty.title}</div>
            <div className="tray-title muted">{empty.detail}</div>
          </>
        )}
      </section>

      <section className="tray-controls">
        <button
          type="button"
          className="btn primary sm tray-toggle"
          disabled={controlsDisabled}
          aria-busy={busy === "toggle" || undefined}
          onClick={() => void toggleTracking()}
        >
          {busy === "toggle" ? (
            <Spinner />
          ) : (
            <Icon name={recording ? "pause" : "play"} />
          )}
          <span>{recording ? "Pause" : "Start"}</span>
        </button>
        <div className="tray-mode">
          <div className="seg" role="group" aria-label="Tracking mode">
            {MODES.map((mode) => (
              <button
                key={mode.value}
                type="button"
                aria-pressed={status?.mode === mode.value}
                disabled={modeDisabled}
                onClick={() => void changeMode(mode.value, "mode")}
              >
                {mode.label}
              </button>
            ))}
          </div>
        </div>
        <div className="tray-error" role={error ? "alert" : undefined}>
          {error ?? ""}
        </div>
      </section>

      <footer className="tray-foot">
        <button type="button" className="btn sm" onClick={openQuay}>
          Open Quay
        </button>
        <button
          type="button"
          className="btn ghost sm"
          title={`Quit Quay (${shortcutLabel(platform, "Q")})`}
          aria-keyshortcuts={platform === "macos" ? "Meta+Q" : "Control+Q"}
          onClick={quitQuay}
        >
          Quit Quay
        </button>
      </footer>
    </div>
  );
}
