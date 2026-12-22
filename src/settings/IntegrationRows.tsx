import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  commands,
  type CalendarConnection,
  type CommandError,
  type GitHubConnection,
  type GoogleConnection,
  type Panel,
} from "../bindings";
import { notifyDashboardsChanged, useCacheChanged } from "../data/hooks";
import { ageLabel } from "../dashboard/TicketPanel";
import { Icon, Spinner, type IconName } from "../ui/Icon";
import "../styles/integrations.css";

type Result<T> = { status: "ok"; data: T } | { status: "error"; error: CommandError };

const GITHUB_TOKEN_URL =
  "https://github.com/settings/tokens/new?description=Quay%20timesheet&scopes=repo";
const GOOGLE_CLOUD_URL = "https://console.cloud.google.com/";
const GOOGLE_CALENDAR_SETTINGS_URL = "https://calendar.google.com/calendar/r/settings";

function asCommandError(e: unknown): CommandError {
  if (e && typeof e === "object" && "kind" in e) return e as CommandError;
  return { kind: "network", message: e instanceof Error ? e.message : "" };
}

function errorText(error: CommandError): string {
  if ("message" in error && typeof error.message === "string" && error.message !== "") {
    return error.message;
  }
  switch (error.kind) {
    case "auth":
      return "Sign in failed";
    case "network":
      return "Can't reach the server";
    case "keychain":
      return "Keychain unavailable";
    case "invalid":
      return "Check the details and try again";
    default:
      return "Something went wrong";
  }
}

function syncedLabel(lastSynced: number | null | undefined, now: number): string {
  if (lastSynced == null) return "Not synced yet";
  const age = ageLabel(lastSynced, now);
  return age === "now" ? "Synced now" : `Synced ${age} ago`;
}

function useIntegrationConnection<T>(
  loader: () => Promise<Result<T | null>>,
): {
  value: T | null | undefined;
  setValue: (next: T | null) => void;
  reload: () => void;
  now: number;
} {
  const [value, setValueState] = useState<T | null | undefined>(undefined);
  const [now, setNow] = useState(() => Date.now());
  const liveRef = useRef(true);
  const loadRef = useRef(0);

  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);

  const setValue = useCallback((next: T | null) => {
    setNow(Date.now());
    setValueState(next);
  }, []);

  const reload = useCallback(() => {
    const gen = ++loadRef.current;
    let pending: Promise<Result<T | null>>;
    try {
      const result = loader();
      pending =
        result && typeof result.then === "function"
          ? result
          : Promise.resolve({
              status: "error",
              error: asCommandError(undefined),
            });
    } catch (error: unknown) {
      pending = Promise.resolve({ status: "error", error: asCommandError(error) });
    }
    pending
      .then((result) => {
        if (!liveRef.current || gen !== loadRef.current) return;
        setNow(Date.now());
        if (result && result.status === "ok") setValueState(result.data);
        else setValueState((previous) => (previous === undefined ? null : previous));
      })
      .catch(() => {
        if (!liveRef.current || gen !== loadRef.current) return;
        setNow(Date.now());
        setValueState((previous) => (previous === undefined ? null : previous));
      });
  }, [loader]);

  useEffect(() => {
    reload();
  }, [reload]);

  useCacheChanged((change) => {
    if (change.integrations) reload();
  });

  return { value, setValue, reload, now };
}

const loadGitHub = () => commands.githubConnection();
const loadCalendar = () => commands.calendarConnection();
const loadGoogle = () => commands.googleConnection();

/** Keeps the row's button as the place focus returns to when its window closes. */
function useRowDialog() {
  const [open, setOpen] = useState(false);
  const rowButtonRef = useRef<HTMLButtonElement | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (wasOpenRef.current && !open) rowButtonRef.current?.focus();
    wasOpenRef.current = open;
  }, [open]);

  return {
    open,
    show: () => setOpen(true),
    close: () => setOpen(false),
    rowButtonRef,
  };
}

function ConnectionLine({
  name,
  account,
  synced,
  connected,
  needsSignIn = false,
  error,
  errorRole = false,
}: {
  name: string;
  account?: string | null;
  synced?: string;
  connected: boolean;
  needsSignIn?: boolean;
  error?: string | null;
  errorRole?: boolean;
}) {
  return (
    <div className="txt integration-row-text">
      <b>{name}</b>
      {account ? (
        <span className="mono integration-account" title={account}>
          {account}
        </span>
      ) : null}
      {connected ? (
        needsSignIn ? (
          <span className="tag warn">Sign in again</span>
        ) : (
          <span className="tag ok">Connected</span>
        )
      ) : null}
      {synced ? (
        <span className="muted integration-synced" title={synced}>
          {synced}
        </span>
      ) : null}
      {error ? (
        <span
          className="tag danger integration-error-tag"
          role={errorRole ? "status" : undefined}
          title={error}
        >
          {error}
        </span>
      ) : null}
    </div>
  );
}

function SetupDialog({
  title,
  busy,
  disconnectBusy = false,
  error,
  onClose,
  onSubmit,
  primaryLabel,
  primaryIcon,
  connected,
  onDisconnect,
  children,
}: {
  title: string;
  busy: boolean;
  disconnectBusy?: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: () => void;
  primaryLabel: string;
  primaryIcon: IconName;
  connected: boolean;
  onDisconnect?: () => void;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    try {
      if (!dialog.open && typeof dialog.showModal === "function") dialog.showModal();
    } catch {
      // Falls back to the open attribute below.
    }
    if (!dialog.open) dialog.setAttribute("open", "");
    dialog.querySelector<HTMLElement>("input, select, textarea")?.focus({ preventScroll: true });
    const body = dialog.querySelector<HTMLElement>(".dlg-b");
    if (body) body.scrollTop = 0;
    return () => {
      try {
        if (dialog.open && typeof dialog.close === "function") dialog.close();
      } catch {
        // Already closed.
      }
      dialog.removeAttribute("open");
    };
  }, []);

  const close = () => {
    if (!busy) onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      className="integration-dlg"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          close();
        }
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy) onSubmit();
        }}
      >
        <div className="dlg-h">
          <h2 id={titleId}>{title}</h2>
        </div>
        <div className="dlg-b integration-dlg-b">
          {error ? (
            <p className="integration-dlg-error" role="alert">
              {error}
            </p>
          ) : null}
          {children}
        </div>
        <div className="dlg-f integration-dlg-f">
          {connected && onDisconnect ? (
            <button
              type="button"
              className="btn danger-btn"
              disabled={busy}
              aria-busy={disconnectBusy || undefined}
              onClick={() => {
                if (!busy) onDisconnect();
              }}
            >
              {disconnectBusy ? <Spinner /> : <Icon name="x" />}
              Disconnect
            </button>
          ) : null}
          <span className="integration-dlg-gap" />
          <button type="button" className="btn" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button
            type="submit"
            className="btn primary"
            disabled={busy}
            aria-busy={busy && !disconnectBusy ? true : undefined}
          >
            {busy && !disconnectBusy ? <Spinner /> : <Icon name={primaryIcon} />}
            {primaryLabel}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function OpenLinkButton({ url, children }: { url: string; children: string }) {
  return (
    <button
      type="button"
      className="btn sm integration-dlg-open"
      onClick={() => {
        void commands.openExternal(url).catch(() => {});
      }}
    >
      <Icon name="out" />
      {children}
    </button>
  );
}

function GitHubRow() {
  const { value, setValue, now } = useIntegrationConnection<GitHubConnection>(loadGitHub);
  const {
    open: dialogOpen,
    show: showDialog,
    close: hideDialog,
    rowButtonRef,
  } = useRowDialog();
  const [token, setToken] = useState("");
  const [action, setAction] = useState<"connect" | "disconnect" | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const actionRef = useRef<"connect" | "disconnect" | null>(null);
  const liveRef = useRef(true);

  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);

  const busy = action !== null;

  const openDialog = () => {
    setToken("");
    setConnectError(null);
    showDialog();
  };

  const closeDialog = () => {
    if (actionRef.current) return;
    hideDialog();
    setToken("");
    setConnectError(null);
  };

  const submitConnect = async () => {
    if (actionRef.current) return;
    actionRef.current = "connect";
    setAction("connect");
    setConnectError(null);
    const result = await commands.connectGithub(token).catch((e: unknown) => ({
      status: "error" as const,
      error: asCommandError(e),
    }));
    if (!liveRef.current) return;
    actionRef.current = null;
    setAction(null);
    if (result.status === "ok") {
      setValue(result.data);
      setToken("");
      setConnectError(null);
      hideDialog();
    } else {
      setConnectError(errorText(result.error));
    }
  };

  const disconnect = async () => {
    if (actionRef.current) return;
    actionRef.current = "disconnect";
    setAction("disconnect");
    setConnectError(null);
    const result = await commands.disconnectGithub().catch((e: unknown) => ({
      status: "error" as const,
      error: asCommandError(e),
    }));
    if (!liveRef.current) return;
    actionRef.current = null;
    setAction(null);
    if (result.status === "ok") {
      setValue(null);
      setConnectError(null);
      hideDialog();
    } else {
      setConnectError(errorText(result.error));
    }
  };

  if (value === undefined) {
    return <div className="opt integration-loading" aria-busy="true" />;
  }

  return (
    <>
      <div className="opt integration-row">
        <ConnectionLine
          name="GitHub"
          account={value?.login}
          connected={value !== null}
          synced={value ? syncedLabel(value.lastSynced, now) : undefined}
          error={value?.lastError}
          errorRole
        />
        <div className="integration-actions">
          {value === null ? (
            <button
              ref={rowButtonRef}
              type="button"
              className="btn primary sm"
              onClick={openDialog}
            >
              Connect
            </button>
          ) : (
            <button
              ref={rowButtonRef}
              type="button"
              className="btn sm"
              onClick={openDialog}
            >
              Change
            </button>
          )}
        </div>
      </div>
      {dialogOpen ? (
        <SetupDialog
          title={value ? "GitHub" : "Connect GitHub"}
          busy={busy}
          disconnectBusy={action === "disconnect"}
          error={connectError ?? value?.lastError ?? null}
          onClose={closeDialog}
          onSubmit={() => void submitConnect()}
          primaryLabel="Connect"
          primaryIcon="git"
          connected={value !== null}
          onDisconnect={value ? () => void disconnect() : undefined}
        >
          {value ? (
            <div className="integration-dlg-current">
              <span className="tag ok">Connected</span>
              <span className="mono" title={value.login}>
                {value.login}
              </span>
              <span className="muted">{syncedLabel(value.lastSynced, now)}</span>
            </div>
          ) : null}
          <p className="integration-dlg-intro">
            Quay reads your commits and pull requests to show them on the Timesheet. It never
            writes to GitHub.
          </p>
          <OpenLinkButton url={GITHUB_TOKEN_URL}>Open GitHub</OpenLinkButton>
          <ol className="integration-dlg-steps">
            <li>
              Open GitHub (or Settings › Developer settings › Personal access tokens › Tokens
              (classic) › Generate new token (classic)). The note and the repo scope are filled in.
            </li>
            <li>Expiration: your choice. No expiration means you never have to come back here.</li>
            <li>Select scopes: leave repo ticked and nothing else.</li>
            <li>Generate token, copy it and paste it below.</li>
            <li>
              If your organisation uses single sign-on, choose Configure SSO next to the new token on
              GitHub and authorise it for the organisation, or its repositories stay hidden.
            </li>
          </ol>
          <div className="integration-dlg-section">
            <span className="group-h">Scope</span>
            <ul className="integration-perms">
              <li>
                <span className="integration-perm-name">
                  <b>repo</b>
                </span>
                <span className="muted">Commits and pull requests in every repository you can see, including your organisation&apos;s</span>
              </li>
            </ul>
            <p className="muted integration-dlg-note">
              GitHub has no read-only version of repo, so the token itself could write. Quay only
              reads. A fine-grained token also works and can be read-only, but it only sees the
              repositories of the one owner you pick.
            </p>
          </div>
          <div className="field">
            <label htmlFor="github-token">Token</label>
            <input
              id="github-token"
              className="inp mono"
              type="password"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              value={token}
              disabled={busy}
              onChange={(event) => setToken(event.target.value)}
            />
          </div>
        </SetupDialog>
      ) : null}
    </>
  );
}

function CalendarRow() {
  const { value, setValue, now } = useIntegrationConnection<CalendarConnection>(loadCalendar);
  const {
    open: dialogOpen,
    show: showDialog,
    close: hideDialog,
    rowButtonRef,
  } = useRowDialog();
  const [address, setAddress] = useState("");
  const [action, setAction] = useState<"connect" | "disconnect" | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const actionRef = useRef<"connect" | "disconnect" | null>(null);
  const liveRef = useRef(true);

  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);

  const busy = action !== null;

  const openDialog = () => {
    setAddress("");
    setConnectError(null);
    showDialog();
  };

  const closeDialog = () => {
    if (actionRef.current) return;
    hideDialog();
    setAddress("");
    setConnectError(null);
  };

  const submitConnect = async () => {
    if (actionRef.current) return;
    actionRef.current = "connect";
    setAction("connect");
    setConnectError(null);
    const result = await commands.connectCalendar(address).catch((e: unknown) => ({
      status: "error" as const,
      error: asCommandError(e),
    }));
    if (!liveRef.current) return;
    actionRef.current = null;
    setAction(null);
    if (result.status === "ok") {
      setValue(result.data);
      setAddress("");
      setConnectError(null);
      hideDialog();
    } else {
      setConnectError(errorText(result.error));
    }
  };

  const disconnect = async () => {
    if (actionRef.current) return;
    actionRef.current = "disconnect";
    setAction("disconnect");
    setConnectError(null);
    const result = await commands.disconnectCalendar().catch((e: unknown) => ({
      status: "error" as const,
      error: asCommandError(e),
    }));
    if (!liveRef.current) return;
    actionRef.current = null;
    setAction(null);
    if (result.status === "ok") {
      setValue(null);
      setConnectError(null);
      hideDialog();
    } else {
      setConnectError(errorText(result.error));
    }
  };

  if (value === undefined) {
    return <div className="opt integration-loading" aria-busy="true" />;
  }

  return (
    <>
      <div className="opt integration-row">
        <ConnectionLine
          name="Google Calendar"
          account={value?.name}
          connected={value !== null}
          synced={value ? syncedLabel(value.lastSynced, now) : undefined}
          error={value?.lastError}
          errorRole
        />
        <div className="integration-actions">
          {value === null ? (
            <button
              ref={rowButtonRef}
              type="button"
              className="btn primary sm"
              onClick={openDialog}
            >
              Connect
            </button>
          ) : (
            <button
              ref={rowButtonRef}
              type="button"
              className="btn sm"
              onClick={openDialog}
            >
              Change
            </button>
          )}
        </div>
      </div>
      {dialogOpen ? (
        <SetupDialog
          title={value ? "Google Calendar" : "Connect Google Calendar"}
          busy={busy}
          disconnectBusy={action === "disconnect"}
          error={connectError ?? value?.lastError ?? null}
          onClose={closeDialog}
          onSubmit={() => void submitConnect()}
          primaryLabel="Connect"
          primaryIcon="cal"
          connected={value !== null}
          onDisconnect={value ? () => void disconnect() : undefined}
        >
          {value ? (
            <div className="integration-dlg-current">
              <span className="tag ok">Connected</span>
              {value.name ? (
                <span className="mono" title={value.name}>
                  {value.name}
                </span>
              ) : null}
              <span className="muted">{syncedLabel(value.lastSynced, now)}</span>
            </div>
          ) : null}
          <p className="integration-dlg-intro">
            Quay shows your meetings on the Timesheet from your calendar's private address.
            Read-only.
          </p>
          <OpenLinkButton url={GOOGLE_CALENDAR_SETTINGS_URL}>
            Open Google Calendar settings
          </OpenLinkButton>
          <ol className="integration-dlg-steps">
            <li>Under Settings for my calendars, pick your calendar.</li>
            <li>Integrate calendar › Secret address in iCal format: copy it.</li>
            <li>
              Paste it below. Treat it like a password: anyone with it can read your calendar. If
              it's missing, your Google Workspace admin has turned it off.
            </li>
          </ol>
          <div className="field">
            <label htmlFor="calendar-address">Secret address</label>
            <input
              id="calendar-address"
              className="inp mono"
              type="password"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              value={address}
              disabled={busy}
              onChange={(event) => setAddress(event.target.value)}
            />
          </div>
        </SetupDialog>
      ) : null}
    </>
  );
}

function GoogleTasksRow() {
  const { value, setValue, now } = useIntegrationConnection<GoogleConnection>(loadGoogle);
  const {
    open: dialogOpen,
    show: showDialog,
    close: hideDialog,
    rowButtonRef,
  } = useRowDialog();
  const [busyAction, setBusyAction] = useState<"signIn" | "disconnect" | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [panelBusy, setPanelBusy] = useState(false);
  const [panelMessage, setPanelMessage] = useState<string | null>(null);
  const actionRef = useRef<"signIn" | "disconnect" | null>(null);
  const liveRef = useRef(true);

  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
      if (actionRef.current === "signIn") {
        void commands.cancelGoogleSignIn().catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    if (!dialogOpen) return;
    let live = true;
    const loadId = async () => {
      try {
        const pending = commands.googleClientId();
        if (!pending || typeof pending.then !== "function") return;
        const result = await pending;
        if (!live || result.status !== "ok") return;
        setClientId(result.data ?? "");
      } catch {
        // The client ID field starts empty when it can't be read.
      }
    };
    void loadId();
    return () => {
      live = false;
    };
  }, [dialogOpen]);

  const busy = busyAction !== null;

  const openDialog = () => {
    setClientSecret("");
    setConnectError(null);
    setPanelMessage(null);
    showDialog();
  };

  const closeDialog = () => {
    if (actionRef.current) return;
    hideDialog();
    setClientSecret("");
    setConnectError(null);
  };

  const startSignIn = async () => {
    if (actionRef.current) return;
    actionRef.current = "signIn";
    setBusyAction("signIn");
    setConnectError(null);
    try {
      const trimmed = clientId.trim();
      const saved = await commands.googleClientId().catch(() => null);
      const savedValue = saved && saved.status === "ok" ? (saved.data ?? "") : "";
      if (trimmed !== savedValue) {
        const savedId = await commands.setGoogleClientId(trimmed).catch((e: unknown) => ({
          status: "error" as const,
          error: asCommandError(e),
        }));
        if (!liveRef.current) return;
        if (savedId && savedId.status === "error") {
          setConnectError(errorText(savedId.error));
          return;
        }
        if (savedId && savedId.status === "ok") setClientId(savedId.data ?? "");
      }
      const trimmedSecret = clientSecret.trim();
      if (trimmedSecret !== "") {
        const savedSecret = await commands.setGoogleClientSecret(trimmedSecret).catch((e: unknown) => ({
          status: "error" as const,
          error: asCommandError(e),
        }));
        if (!liveRef.current) return;
        if (savedSecret && savedSecret.status === "error") {
          setConnectError(errorText(savedSecret.error));
          return;
        }
      }
      const result = await commands.googleSignIn().catch((e: unknown) => ({
        status: "error" as const,
        error: asCommandError(e),
      }));
      if (!liveRef.current) return;
      if (result.status === "ok") {
        setValue(result.data);
        setClientSecret("");
        setConnectError(null);
        hideDialog();
      } else {
        setConnectError(errorText(result.error));
      }
    } finally {
      if (liveRef.current) {
        actionRef.current = null;
        setBusyAction(null);
      }
    }
  };

  const disconnect = async () => {
    if (actionRef.current) return;
    actionRef.current = "disconnect";
    setBusyAction("disconnect");
    setConnectError(null);
    const result = await commands.disconnectGoogle().catch((e: unknown) => ({
      status: "error" as const,
      error: asCommandError(e),
    }));
    if (!liveRef.current) return;
    actionRef.current = null;
    setBusyAction(null);
    if (result.status === "ok") {
      setValue(null);
      setConnectError(null);
      setPanelMessage(null);
      hideDialog();
    } else {
      setConnectError(errorText(result.error));
    }
  };

  const addTasksPanel = async () => {
    if (panelBusy) return;
    setPanelBusy(true);
    setPanelMessage(null);
    const dashed = await commands.dashboards().catch(() => null);
    if (!liveRef.current) return;
    if (!dashed || dashed.status !== "ok") {
      setPanelBusy(false);
      setPanelMessage(dashed && dashed.status === "error" ? errorText(dashed.error) : "Couldn't load dashboards");
      return;
    }
    const list = dashed.data;
    const first = list[0];
    if (!first) {
      setPanelBusy(false);
      setPanelMessage("There is no dashboard yet");
      return;
    }
    if (first.panels.some((panel) => panel.kind.type === "tasks")) {
      setPanelBusy(false);
      setPanelMessage("Already on the dashboard");
      return;
    }
    const panel: Panel = {
      id: `tasks-${Date.now().toString(36)}`,
      title: "Tasks",
      accent: "#1d6b57",
      width: "third",
      tall: false,
      kind: { type: "tasks", listId: null },
    };
    const next = [{ ...first, panels: [...first.panels, panel] }, ...list.slice(1)];
    const saved = await commands.saveDashboards(next).catch(() => null);
    if (!liveRef.current) return;
    setPanelBusy(false);
    if (saved && saved.status === "ok") {
      notifyDashboardsChanged();
      setPanelMessage(`Added to ${first.name}`);
    } else {
      setPanelMessage(saved && saved.status === "error" ? errorText(saved.error) : "Couldn't add the panel");
    }
  };

  if (value === undefined) {
    return <div className="opt integration-loading" aria-busy="true" />;
  }

  const signInAgain = value?.needsSignIn ?? false;
  const rowError = value?.lastError && value.lastError !== "Sign in again" ? value.lastError : null;

  return (
    <>
      <div className="opt integration-row">
        <ConnectionLine
          name="Google Tasks"
          connected={value !== null}
          needsSignIn={signInAgain}
          synced={value ? syncedLabel(value.lastSynced, now) : undefined}
          error={rowError}
          errorRole
        />
        <div className="integration-actions">
          {value === null ? (
            <button
              ref={rowButtonRef}
              type="button"
              className="btn primary sm"
              onClick={openDialog}
            >
              Connect
            </button>
          ) : signInAgain ? (
            <>
              <button
                ref={rowButtonRef}
                type="button"
                className="btn primary sm"
                onClick={openDialog}
              >
                Sign in again
              </button>
              <button type="button" className="btn sm" onClick={openDialog}>
                Change
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn sm"
                disabled={panelBusy}
                aria-busy={panelBusy || undefined}
                onClick={() => void addTasksPanel()}
              >
                {panelBusy ? <Spinner /> : <Icon name="layout" />}
                Add Tasks panel to dashboard
              </button>
              <button
                ref={rowButtonRef}
                type="button"
                className="btn sm"
                onClick={openDialog}
              >
                Change
              </button>
            </>
          )}
        </div>
      </div>
      {panelMessage ? (
        <div className="opt integration-message" role="status">
          <span className="muted">{panelMessage}</span>
        </div>
      ) : null}
      {dialogOpen ? (
        <SetupDialog
          title={value ? "Google Tasks" : "Connect Google Tasks"}
          busy={busy}
          disconnectBusy={busyAction === "disconnect"}
          error={connectError ?? rowError}
          onClose={closeDialog}
          onSubmit={() => void startSignIn()}
          primaryLabel="Sign in with Google"
          primaryIcon="lock"
          connected={value !== null}
          onDisconnect={value ? () => void disconnect() : undefined}
        >
          {value ? (
            <div className="integration-dlg-current">
              <span className={signInAgain ? "tag warn" : "tag ok"}>
                {signInAgain ? "Sign in again" : "Connected"}
              </span>
              <span className="muted">{syncedLabel(value.lastSynced, now)}</span>
            </div>
          ) : null}
          <p className="integration-dlg-intro">
            Quay shows your task lists on the dashboard and can tick tasks off. Google needs an
            OAuth client of your own; it takes about five minutes, once.
          </p>
          <OpenLinkButton url={GOOGLE_CLOUD_URL}>Open Google Cloud</OpenLinkButton>
          <ol className="integration-dlg-steps">
            <li>Create a project (for example "Quay").</li>
            <li>APIs &amp; Services › Library: enable the Google Tasks API.</li>
            <li>
              Google Auth Platform (OAuth consent screen): Get started, app name "Quay", your
              email. Audience: Internal if your Google Workspace offers it (no review, no expiry);
              otherwise External, then add your own address under Test users.
            </li>
            <li>
              Data access: add the scope{" "}
              <code className="integration-scope">https://www.googleapis.com/auth/tasks</code>.
            </li>
            <li>Clients › Create client › Application type: Desktop app, name "Quay".</li>
            <li>
              Copy the Client ID (and the Client secret, see below) into the fields here, then Sign
              in with Google.
            </li>
          </ol>
          <div className="integration-dlg-section">
            <span className="group-h">Scope</span>
            <ul className="integration-perms integration-scope-list">
              <li>
                <code className="integration-scope">https://www.googleapis.com/auth/tasks</code>
                <span className="muted">
                  Read your task lists and tasks, and tick tasks complete. This is the only scope
                  Quay requests.
                </span>
              </li>
            </ul>
          </div>
          <p className="integration-dlg-note">
            With an External app in Testing, Google signs you out after 7 days; you sign in again.
            An Internal or published app avoids that.
          </p>
          <div className="field">
            <label htmlFor="google-client-id">Client ID</label>
            <input
              id="google-client-id"
              className="inp mono"
              type="text"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              value={clientId}
              disabled={busy}
              onChange={(event) => setClientId(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="google-client-secret">Client secret</label>
            <input
              id="google-client-secret"
              className="inp mono"
              type="password"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              value={clientSecret}
              disabled={busy}
              onChange={(event) => setClientSecret(event.target.value)}
            />
            <span className="muted integration-hint">
              Google does not treat a desktop app's client secret as confidential. Quay keeps it
              in the keychain. Leave blank to keep a saved secret.
            </span>
          </div>
        </SetupDialog>
      ) : null}
    </>
  );
}

export function IntegrationRows() {
  return (
    <>
      <CalendarRow />
      <GitHubRow />
      <GoogleTasksRow />
    </>
  );
}
