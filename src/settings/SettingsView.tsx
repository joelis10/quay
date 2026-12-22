import { useCallback, useEffect, useRef, useState } from "react";
import {
  commands,
  type CommandError,
  type Connection,
  type TempoConnection,
} from "../bindings";
import { useCacheChanged, useUiState } from "../data/hooks";
import { ageLabel } from "../dashboard/TicketPanel";
import {
  DEFAULT_ACTIVITY,
  DETAILS_FIELDS,
  DEFAULT_DETAILS_FIELDS,
  normaliseDetailsFields,
  normaliseFilter,
  normaliseMessageStyle,
  normaliseOrder,
  normaliseTimeStyle,
  type DetailsFields,
  type MessageStyle,
  type TicketActivity,
  type TimeStyle,
} from "../ticket/preferences";
import { Spinner } from "../ui/Icon";
import { SETTINGS_NAV, isSettingsSection, type SettingsSection } from "./sections";
import { takeSettingsFocus } from "./focus";
import { AiSettings } from "./AiSettings";
import { AppearanceSettings } from "./AppearanceSettings";
import { PotsSettings } from "./PotsSettings";
import { QuickActionsSettings } from "./QuickActionsSettings";
import { SidebarSettings } from "./SidebarSettings";
import { IntegrationRows } from "./IntegrationRows";
import { NotificationsSettings } from "./NotificationsSettings";
import { TimesheetSettings } from "./TimesheetSettings";
import "../styles/settingsTickets.css";

function hostOf(site: string): string {
  try {
    return new URL(site).host;
  } catch {
    return site.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  }
}

function asCommandError(e: unknown): CommandError {
  if (e && typeof e === "object" && "kind" in e) return e as CommandError;
  return { kind: "network", message: e instanceof Error ? e.message : "" };
}

function tempoErrorText(error: CommandError): string {
  if ("message" in error && typeof error.message === "string" && error.message !== "") {
    return error.message;
  }
  if (error.kind === "notConnected") return "Not connected";
  return "Something went wrong";
}

function TempoRow() {
  const [tempo, setTempo] = useState<TempoConnection | null | undefined>(undefined);
  const [mode, setMode] = useState<"idle" | "connect" | "confirm">("idle");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [now, setNow] = useState(0);
  const busyRef = useRef(false);
  const liveRef = useRef(true);
  const loadRef = useRef(0);

  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);

  const load = useCallback(() => {
    const gen = ++loadRef.current;
    commands
      .tempoConnection()
      .then((result) => {
        if (!liveRef.current || gen !== loadRef.current) return;
        const connection = result.status === "ok" ? result.data : null;
        setTempo(connection);
        setNow(Date.now());
        if (!connection) setMode("idle");
      })
      .catch(() => {
        if (!liveRef.current || gen !== loadRef.current) return;
        setTempo(null);
      });
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useCacheChanged((change) => {
    if (change.worklogs) load();
  });

  const cancelConnect = () => {
    setMode("idle");
    setToken("");
    setConnectError(null);
  };

  const submitConnect = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setConnectError(null);
    const result = await commands.connectTempo(token).catch((e: unknown) => ({
      status: "error" as const,
      error: asCommandError(e),
    }));
    if (!liveRef.current) return;
    busyRef.current = false;
    setBusy(false);
    if (result.status === "ok") {
      setTempo(result.data);
      setNow(Date.now());
      setMode("idle");
      setToken("");
      setConnectError(null);
    } else {
      setConnectError(tempoErrorText(result.error));
    }
  };

  const disconnect = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const result = await commands.disconnectTempo().catch(() => null);
    if (!liveRef.current) return;
    busyRef.current = false;
    setBusy(false);
    if (result && result.status === "ok") {
      setTempo(null);
      setMode("idle");
      setConnectError(null);
    }
  };

  if (tempo === undefined) {
    return <div className="opt tempo-loading" aria-busy="true" />;
  }

  if (tempo === null) {
    if (mode === "connect") {
      return (
        <form
          className="opt tempo-connect"
          onSubmit={(event) => {
            event.preventDefault();
            void submitConnect();
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !busy) {
              event.preventDefault();
              cancelConnect();
            } else if (
              event.key === "Enter" &&
              event.target instanceof HTMLInputElement
            ) {
              event.preventDefault();
              void submitConnect();
            }
          }}
        >
          <div className="txt">
            <b>Tempo</b>
          </div>
          <div className="field tempo-token">
            <label htmlFor="tempo-token">API token</label>
            <input
              id="tempo-token"
              className="inp mono"
              type="password"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              autoFocus
              value={token}
              disabled={busy}
              onChange={(event) => setToken(event.target.value)}
            />
            <span className="muted tempo-hint">
              Create one in Tempo › Settings › API integration
            </span>
            {connectError ? (
              <span className="tag danger tempo-connect-error" role="alert">
                {connectError}
              </span>
            ) : null}
          </div>
          <button
            type="submit"
            className="btn primary sm"
            disabled={busy}
            aria-busy={busy || undefined}
          >
            {busy ? <Spinner /> : null}
            Save
          </button>
          <button type="button" className="btn sm" disabled={busy} onClick={cancelConnect}>
            Cancel
          </button>
        </form>
      );
    }
    return (
      <div className="opt tempo-row">
        <div className="txt">
          <b>Tempo</b>
        </div>
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            setToken("");
            setConnectError(null);
            setMode("connect");
          }}
        >
          Connect
        </button>
      </div>
    );
  }

  const age = tempo.lastSynced != null ? ageLabel(tempo.lastSynced, now) : null;
  const synced =
    age === null ? "Not synced yet" : age === "now" ? "Synced now" : `Synced ${age} ago`;

  return (
    <>
      <div className="opt tempo-row">
        <div className="txt">
          <b>Tempo</b>
          <span className="muted">{synced}</span>
        </div>
        {mode === "confirm" ? (
          <>
            <button
              type="button"
              className="btn sm"
              disabled={busy}
              onClick={() => setMode("idle")}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn sm danger-btn"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={() => void disconnect()}
            >
              Disconnect
            </button>
          </>
        ) : (
          <>
            <span className="tag ok">Connected</span>
            <button type="button" className="btn sm" onClick={() => setMode("confirm")}>
              Change
            </button>
          </>
        )}
      </div>
    </>
  );
}

export function SettingsView({
  connection,
  onDisconnected,
  section,
  onSection,
}: {
  connection: Connection | null;
  onDisconnected: () => void;
  section: SettingsSection;
  onSection: (section: SettingsSection) => void;
}) {
  const [busy, setBusy] = useState(false);
  // Native confirm() doesn't exist in Tauri's webview, so the row asks in place.
  const [confirming, setConfirming] = useState(false);
  // Sections cross-fade in place, but not on first arrival (the page fade covers that).
  const [lastSection, setLastSection] = useState(section);
  const [sectionSwitch, setSectionSwitch] = useState(false);
  if (lastSection !== section) {
    setLastSection(section);
    setSectionSwitch(true);
  }
  const busyRef = useRef(false);
  const liveRef = useRef(true);
  const [storedMessages, setMessages] = useUiState<MessageStyle>("ticketMessages", "lines");
  const [storedActivity, setActivity] = useUiState<TicketActivity>(
    "ticketActivity",
    DEFAULT_ACTIVITY,
  );
  const [storedTimes, setTimes] = useUiState<TimeStyle>("ticketTimes", "absolute");
  const [storedDetails, setDetails] = useUiState<DetailsFields>(
    "ticketDetailsFields",
    DEFAULT_DETAILS_FIELDS,
  );
  const messageStyle = normaliseMessageStyle(storedMessages);
  const order = normaliseOrder(storedActivity?.order);
  const timeStyle = normaliseTimeStyle(storedTimes);
  const details = normaliseDetailsFields(storedDetails);

  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);

  // A ticket sidebar cog jumps to Settings › Tickets and focuses this block.
  useEffect(() => {
    if (section !== "tickets") return;
    const target = takeSettingsFocus();
    if (!target) return;
    const element = document.getElementById(target);
    if (!element) return;
    if (typeof element.scrollIntoView === "function") element.scrollIntoView({ block: "start" });
    element.focus({ preventScroll: true });
  }, [section]);

  const change = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const result = await commands.disconnectJira().catch(() => null);
    if (!liveRef.current) return;
    busyRef.current = false;
    setBusy(false);
    if (result && result.status === "ok") onDisconnected();
  };

  return (
    <div className="content">
      <div className={"set" + (sectionSwitch ? " section-switch" : "")}>
        <nav className="set-nav" aria-label="Settings sections">
          {SETTINGS_NAV.map((item) => (
            <a
              key={item.id}
              href={`#${item.id}`}
              aria-current={item.id === section ? "page" : undefined}
              aria-disabled={item.enabled ? undefined : "true"}
              tabIndex={item.enabled ? undefined : -1}
              onClick={(e) => {
                e.preventDefault();
                if (isSettingsSection(item.id)) onSection(item.id);
              }}
            >
              {item.label}
            </a>
          ))}
        </nav>
        <section
          className={"pane" + (section === "accounts" ? " on" : "")}
          id="accounts"
          aria-labelledby="accounts-title"
        >
          <header>
            <h2 id="accounts-title">Accounts</h2>
          </header>
          <div className="box">
            {connection ? (
              <>
                <div className="opt">
                  <div className="txt">
                    <b>Jira</b>
                    <span className="mono">{hostOf(connection.site)}</span>
                  </div>
                  {confirming ? (
                    <>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={busy}
                        onClick={() => setConfirming(false)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="btn sm danger-btn"
                        disabled={busy}
                        aria-busy={busy || undefined}
                        onClick={() => void change()}
                      >
                        Disconnect
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="tag ok">Connected</span>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => setConfirming(true)}
                      >
                        Change
                      </button>
                    </>
                  )}
                </div>
                <TempoRow />
                <div className="opt ts-target-link">
                  <span className="muted">
                    Daily target is in{" "}
                    <a
                      href="#tracking"
                      className="linkbtn"
                      onClick={(event) => {
                        event.preventDefault();
                        onSection("tracking");
                      }}
                    >
                      Timesheet settings
                    </a>
                  </span>
                </div>
                <IntegrationRows />
              </>
            ) : null}
          </div>
        </section>
        {section === "actions" ? (
          <section className="pane on" id="actions" aria-labelledby="quick-actions-title">
            <QuickActionsSettings />
          </section>
        ) : null}
        {section === "notifications" ? (
          <section className="pane on" id="notifications" aria-labelledby="notifications-title">
            <NotificationsSettings />
          </section>
        ) : null}
        {section === "pots" ? (
          <section className="pane on" id="pots" aria-labelledby="pots-title">
            <PotsSettings onOpenSettings={(next) => onSection(next)} />
          </section>
        ) : null}
        {section === "tracking" ? (
          <section className="pane on" id="tracking" aria-labelledby="tracking-title">
            <TimesheetSettings />
          </section>
        ) : null}
        {section === "sidebar" ? (
          <section className="pane on" id="sidebar" aria-labelledby="sidebar-title">
            <SidebarSettings />
          </section>
        ) : null}
        {section === "appearance" ? (
          <section className="pane on" id="appearance" aria-labelledby="appearance-title">
            <AppearanceSettings />
          </section>
        ) : null}
        {section === "ai" ? (
          <section className="pane on" id="ai" aria-labelledby="ai-title">
            <AiSettings />
          </section>
        ) : null}
        <section
          className={"pane" + (section === "tickets" ? " on" : "")}
          id="tickets"
          aria-labelledby="tickets-title"
        >
          <header>
            <h2 id="tickets-title">Tickets</h2>
          </header>
          <div className="box">
            <div className="opt">
              <div className="txt">
                <b>Messages</b>
              </div>
              <div className="seg" role="group" aria-label="Messages">
                <button
                  type="button"
                  aria-pressed={messageStyle === "lines"}
                  onClick={() => setMessages("lines")}
                >
                  Lines
                </button>
                <button
                  type="button"
                  aria-pressed={messageStyle === "cards"}
                  onClick={() => setMessages("cards")}
                >
                  Cards
                </button>
              </div>
            </div>
            <div className="opt">
              <div className="txt">
                <b>Order</b>
              </div>
              <div className="seg" role="group" aria-label="Order">
                <button
                  type="button"
                  aria-pressed={order === "newest"}
                  onClick={() =>
                    setActivity((previous) => ({
                      filter: normaliseFilter(previous?.filter),
                      order: "newest",
                    }))
                  }
                >
                  Newest first
                </button>
                <button
                  type="button"
                  aria-pressed={order === "oldest"}
                  onClick={() =>
                    setActivity((previous) => ({
                      filter: normaliseFilter(previous?.filter),
                      order: "oldest",
                    }))
                  }
                >
                  Oldest first
                </button>
              </div>
            </div>
            <div className="opt">
              <div className="txt">
                <b>Times</b>
              </div>
              <div className="seg" role="group" aria-label="Times">
                <button
                  type="button"
                  aria-pressed={timeStyle === "absolute"}
                  onClick={() => setTimes("absolute")}
                >
                  Absolute
                </button>
                <button
                  type="button"
                  aria-pressed={timeStyle === "relative"}
                  onClick={() => setTimes("relative")}
                >
                  Relative
                </button>
              </div>
            </div>
          </div>
          <div
            className="tb-block"
            id="settings-details"
            tabIndex={-1}
            aria-labelledby="settings-details-title"
          >
            <h3 id="settings-details-title">Details sidebar</h3>
            <div className="box">
              {DETAILS_FIELDS.map((field) => (
                <div className="opt" key={field.id}>
                  <div className="txt">
                    <b>{field.label}</b>
                  </div>
                  <label className="sw">
                    <input
                      type="checkbox"
                      role="switch"
                      aria-label={field.label}
                      checked={details[field.id]}
                      onChange={(event) =>
                        setDetails((previous) => ({
                          ...normaliseDetailsFields(previous),
                          [field.id]: event.target.checked,
                        }))
                      }
                    />
                    <span aria-hidden="true" />
                  </label>
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
