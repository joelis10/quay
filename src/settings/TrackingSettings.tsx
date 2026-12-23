import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  type AccessibilityState,
  type ActivityRule,
  type ActivityRuleDraft,
  type ActivityRuleList,
  type AppInfo,
  type BrowserCapability,
  type BrowserFamily,
  type InstalledBrowserInfo,
  type Platform,
  type RecentActivityApp,
  type RecentActivitySite,
  type TrackingMode,
  type TrackingSettings,
  type TrackingStatus,
} from "../bindings";
import { useOptionalToast } from "../shell/Toast";
import { callCommand } from "../timesheet/commands";
import { shortcutFromKeyPress } from "../timesheet/shortcut";
import { useTrackingStatus } from "../timesheet/useActivity";
import { keepRunningLabel } from "../tray/format";
import { useKnownPlatform } from "../tray/useTrayPlatform";
import { Icon, Spinner } from "../ui/Icon";
import { SkeletonBar } from "../ui/Skeleton";

const MODES: { value: TrackingMode; label: string }[] = [
  { value: "automatic", label: "Automatic" },
  { value: "onDemand", label: "On demand" },
  { value: "off", label: "Off" },
];

const IDLE_OPTIONS = [5, 10, 15];
const RETENTION_OPTIONS = [7, 30, 90];
const SHORTEST_OPTIONS: { value: number; label: string }[] = [
  { value: 30, label: "30 sec" },
  { value: 60, label: "1 min" },
  { value: 120, label: "2 min" },
  { value: 300, label: "5 min" },
];

function errorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message !== "") return message;
  }
  if (error instanceof Error && error.message !== "") return error.message;
  return fallback;
}

function AccessibilityValue({
  accessibility,
  busy,
  onAllow,
}: {
  accessibility: AccessibilityState | undefined;
  busy: boolean;
  onAllow: () => void;
}) {
  if (accessibility === undefined) {
    return <span className="muted ts-access-check">Checking</span>;
  }
  if (accessibility === "allowed") {
    return <span className="tag ok">Allowed</span>;
  }
  if (accessibility === "notAllowed") {
    return (
      <>
        <span className="tag warn">Not allowed</span>
        <button
          type="button"
          className="btn sm"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={onAllow}
        >
          Allow
        </button>
      </>
    );
  }
  return <span className="tag">Not supported yet</span>;
}

function KeepRunningRow() {
  const [keepRunningValue, setKeepRunningValue] = useState<boolean | null>(null);
  const [platform, setPlatform] = useState<Platform | null>(null);
  const [trayAvailable, setTrayAvailable] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const aliveRef = useRef(true);
  const loadSeq = useRef(0);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    const seq = ++loadSeq.current;
    let live = true;
    void callCommand<boolean>("keepRunning").then((result) => {
      if (!live || !aliveRef.current || loadSeq.current !== seq) return;
      if (result?.status === "ok") setKeepRunningValue(result.data);
      else setKeepRunningValue(true);
    });
    void callCommand<AppInfo>("appInfo").then((result) => {
      if (!live || !aliveRef.current || loadSeq.current !== seq) return;
      if (result?.status === "ok" && result.data?.platform) setPlatform(result.data.platform);
    });
    void callCommand<boolean>("trayAvailable").then((result) => {
      if (!live || !aliveRef.current || loadSeq.current !== seq) return;
      if (result?.status === "ok") setTrayAvailable(result.data);
      else setTrayAvailable(true);
    });
    return () => {
      live = false;
    };
  }, []);

  const enabled = keepRunningValue ?? true;
  const label = keepRunningLabel(platform);
  const loaded = keepRunningValue !== null && platform !== null && trayAvailable !== null;
  const disabled = busy || !loaded || trayAvailable === false;

  const change = async (next: boolean) => {
    if (disabled) return;
    loadSeq.current += 1;
    const previous = enabled;
    setKeepRunningValue(next);
    setBusy(true);
    const result = await callCommand<boolean>("setKeepRunning", next);
    if (!aliveRef.current) return;
    setBusy(false);
    if (result?.status === "ok") setKeepRunningValue(result.data);
    else if (result?.status === "error") setKeepRunningValue(previous);
  };

  return (
    <div className="opt ts-keep-running-row">
      <div className="txt">
        <b>{label}</b>
        {trayAvailable === false ? <span>No system tray found</span> : null}
      </div>
      <label className="sw">
        <input
          type="checkbox"
          role="switch"
          aria-label={label}
          checked={enabled}
          disabled={disabled}
          onChange={(event) => void change(event.target.checked)}
        />
        <span aria-hidden="true" />
      </label>
    </div>
  );
}


type SaveOutcome =
  | { ok: true; data: TrackingSettings }
  | { ok: false; error: string };

type TrackingSettingsStore = {
  settings: TrackingSettings | undefined;
  loadError: string | null;
  saving: boolean;
  retry: () => void;
  saveSettings: (
    mutate: (current: TrackingSettings) => TrackingSettings,
    errorFallback?: string,
  ) => Promise<SaveOutcome>;
  updateDisabledBrowsers: (
    mutate: (current: string[]) => string[],
    errorFallback?: string,
  ) => Promise<SaveOutcome>;
  updateReadSites: (
    setting: ReadSitesSetting,
    enabled: boolean,
    errorFallback?: string,
  ) => Promise<SaveOutcome>;
};

/** Linux switches for reading browser addresses, and the command saving each. */
const READ_SITES_COMMANDS = {
  readBrowserSites: "setReadBrowserSites",
  readChromiumHistory: "setReadChromiumHistory",
} as const;
type ReadSitesSetting = keyof typeof READ_SITES_COMMANDS;

const TrackingSettingsContext = createContext<TrackingSettingsStore | null>(null);

function useTrackingSettingsStore(enabled = true): TrackingSettingsStore {
  const [settings, setSettings] = useState<TrackingSettings | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const aliveRef = useRef(true);
  const settingsRef = useRef<TrackingSettings | undefined>(undefined);
  const mutationRef = useRef(0);
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  const activeSavesRef = useRef(0);

  const apply = useCallback((next: TrackingSettings | undefined) => {
    settingsRef.current = next;
    setSettings(next);
  }, []);

  const load = useCallback(() => {
    void callCommand<TrackingSettings>("trackingSettings").then((result) => {
      if (!aliveRef.current) return;
      if (result?.status === "ok") {
        setLoadError(null);
        apply(result.data);
      } else {
        setLoadError(
          result?.status === "error"
            ? errorMessage(result.error, "Couldn't load tracking settings")
            : "Couldn't load tracking settings",
        );
      }
    });
  }, [apply]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    load();
  }, [enabled, load]);

  function enqueueSave<T>(task: () => Promise<T>): Promise<T> {
    activeSavesRef.current += 1;
    setSaving(true);
    const run = queueRef.current.then(task, task);
    queueRef.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run.finally(() => {
      activeSavesRef.current -= 1;
      if (aliveRef.current) setSaving(activeSavesRef.current > 0);
    });
  }

  const saveSettings = async (
    mutate: (current: TrackingSettings) => TrackingSettings,
    errorFallback = "Couldn't save tracking settings",
  ): Promise<SaveOutcome> => {
    const current = settingsRef.current;
    if (!current) return { ok: false, error: errorFallback };
    const previous = current;
    const next = mutate(current);
    const mutation = ++mutationRef.current;
    apply(next);
    const result = await enqueueSave(() => callCommand<TrackingSettings>("saveTrackingSettings", next));
    if (result?.status === "ok") {
      if (aliveRef.current && mutation === mutationRef.current) apply(result.data);
      return { ok: true, data: result.data };
    }
    const error = result?.status === "error" ? errorMessage(result.error, errorFallback) : errorFallback;
    if (aliveRef.current && mutation === mutationRef.current) apply(previous);
    return { ok: false, error };
  };

  const updateDisabledBrowsers = async (
    mutate: (current: string[]) => string[],
    errorFallback = "Couldn't save browser tracking",
  ): Promise<SaveOutcome> => {
    const current = settingsRef.current;
    if (!current) return { ok: false, error: errorFallback };
    const previous = current;
    const nextBrowsers = mutate(current.disabledBrowsers ?? []);
    const mutation = ++mutationRef.current;
    apply({ ...current, disabledBrowsers: nextBrowsers });
    const result = await enqueueSave(() => callCommand<TrackingSettings>("setDisabledBrowsers", nextBrowsers));
    if (result?.status === "ok") {
      if (aliveRef.current && mutation === mutationRef.current) apply(result.data);
      return { ok: true, data: result.data };
    }
    const error = result?.status === "error" ? errorMessage(result.error, errorFallback) : errorFallback;
    if (aliveRef.current && mutation === mutationRef.current) apply(previous);
    return { ok: false, error };
  };

  const updateReadSites = async (
    setting: ReadSitesSetting,
    enabled: boolean,
    errorFallback = "Couldn't save tracking settings",
  ): Promise<SaveOutcome> => {
    const current = settingsRef.current;
    if (!current) return { ok: false, error: errorFallback };
    const previous = current;
    const mutation = ++mutationRef.current;
    apply({ ...current, [setting]: enabled });
    const result = await enqueueSave(() =>
      callCommand<TrackingSettings>(READ_SITES_COMMANDS[setting], enabled),
    );
    if (result?.status === "ok") {
      if (aliveRef.current && mutation === mutationRef.current) apply(result.data);
      return { ok: true, data: result.data };
    }
    const error = result?.status === "error" ? errorMessage(result.error, errorFallback) : errorFallback;
    if (aliveRef.current && mutation === mutationRef.current) apply(previous);
    return { ok: false, error };
  };

  const retry = () => {
    setLoadError(null);
    load();
  };

  return {
    settings,
    loadError,
    saving,
    retry,
    saveSettings,
    updateDisabledBrowsers,
    updateReadSites,
  };
}

export function TrackingSettingsProvider({ children }: { children: ReactNode }) {
  const store = useTrackingSettingsStore(true);
  return <TrackingSettingsContext.Provider value={store}>{children}</TrackingSettingsContext.Provider>;
}

function useSharedTrackingSettings(): TrackingSettingsStore {
  const shared = useContext(TrackingSettingsContext);
  const local = useTrackingSettingsStore(shared === null);
  return shared ?? local;
}

export function TrackingSettingsBlock() {
  const { settings, loadError, retry, saveSettings } = useSharedTrackingSettings();
  const [shortcutDraft, setShortcutDraft] = useState<string | null>(null);
  const [shortcutError, setShortcutError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [permissionBusy, setPermissionBusy] = useState(false);
  const aliveRef = useRef(true);
  const { status, apply } = useTrackingStatus();

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const save = async (
    mutate: (current: TrackingSettings) => TrackingSettings,
    options: { shortcut?: boolean } = {},
  ): Promise<TrackingSettings | null> => {
    setSaveError(null);
    if (options.shortcut) setShortcutError(null);
    const outcome = await saveSettings(mutate, "Couldn't save tracking settings");
    if (!aliveRef.current) return null;
    if (outcome.ok) {
      if (options.shortcut) {
        setShortcutDraft(null);
        setShortcutError(null);
      }
      return outcome.data;
    }
    if (options.shortcut) setShortcutError(outcome.error);
    else setSaveError(outcome.error);
    return null;
  };

  const shortcutText = shortcutDraft ?? settings?.shortcut ?? "";

  const commitShortcut = () => {
    if (!settings) return;
    const trimmed = shortcutText.trim();
    if (trimmed === settings.shortcut) {
      setShortcutDraft(null);
      setShortcutError(null);
      return;
    }
    void save((current) => ({ ...current, shortcut: trimmed }), { shortcut: true });
  };

  const allow = async () => {
    if (permissionBusy) return;
    setPermissionBusy(true);
    const result = await callCommand<TrackingStatus>("requestActivityPermission");
    if (!aliveRef.current) return;
    setPermissionBusy(false);
    if (result?.status === "ok") apply(result.data);
  };

  return (
    <div className="block ts-tracking-block">
      <h3>Tracking</h3>
      <p>Stays on this computer.</p>
      {settings ? (
        <div className="box">
          <div className="opt">
            <div className="txt">
              <b>Mode</b>
            </div>
            <div className="seg" role="group" aria-label="Tracking mode">
              {MODES.map((mode) => (
                <button
                  key={mode.value}
                  type="button"
                  aria-pressed={settings.mode === mode.value}
                  onClick={() =>
                    void save((current) => ({ ...current, mode: mode.value }))
                  }
                >
                  {mode.label}
                </button>
              ))}
            </div>
          </div>
          {settings.mode === "onDemand" ? (
            <div className="opt sub ts-shortcut-row">
              <div className="txt">
                <b>Shortcut</b>
              </div>
              <input
                className="inp mono ts-shortcut-inp"
                aria-label="Shortcut"
                value={shortcutText}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => {
                  setShortcutDraft(event.target.value);
                  setShortcutError(null);
                }}
                onBlur={commitShortcut}
                title="Press the keys to use"
                onKeyDown={(event) => {
                  // Pressing a shortcut records it; typing still works too.
                  const pressed = shortcutFromKeyPress(event);
                  if (pressed !== null) {
                    event.preventDefault();
                    setShortcutDraft(pressed);
                    void save((current) => ({ ...current, shortcut: pressed }), { shortcut: true });
                    return;
                  }
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commitShortcut();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    setShortcutDraft(null);
                    setShortcutError(null);
                  }
                }}
              />
              {shortcutError ? (
                <span className="tag danger ts-shortcut-error" role="alert">
                  {shortcutError}
                </span>
              ) : null}
            </div>
          ) : null}
          <div className="opt">
            <div className="txt">
              <b>Shortest activity shown</b>
            </div>
            <select
              className="sel"
              aria-label="Shortest activity shown"
              value={String(settings.shortestActivitySeconds)}
              onChange={(event) =>
                void save((current) => ({
                  ...current,
                  shortestActivitySeconds: Number(event.target.value),
                }))
              }
            >
              {SHORTEST_OPTIONS.map((option) => (
                <option key={option.value} value={String(option.value)}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          <div className="opt">
            <div className="txt">
              <b>Pause when idle</b>
            </div>
            <select
              className="sel"
              aria-label="Pause when idle"
              disabled={status?.idlePause === "unavailable"}
              value={String(settings.idlePauseMinutes)}
              onChange={(event) =>
                void save((current) => ({
                  ...current,
                  idlePauseMinutes: Number(event.target.value),
                }))
              }
            >
              {IDLE_OPTIONS.map((minutes) => (
                <option key={minutes} value={String(minutes)}>
                  {minutes} min
                </option>
              ))}
            </select>
            {status?.idlePause === "unavailable" ? (
              <span className="tag">Unavailable</span>
            ) : status?.idlePause === "transientError" ? (
              <span className="tag warn">Temporarily unavailable</span>
            ) : null}
          </div>
          <div className="opt">
            <div className="txt">
              <b>Keep for</b>
            </div>
            <select
              className="sel"
              aria-label="Keep for"
              value={String(settings.retentionDays)}
              onChange={(event) =>
                void save((current) => ({
                  ...current,
                  retentionDays: Number(event.target.value),
                }))
              }
            >
              {RETENTION_OPTIONS.map((days) => (
                <option key={days} value={String(days)}>
                  {days} days
                </option>
              ))}
            </select>
          </div>
          <div className="opt ts-access-row">
            <div className="txt">
              <b>Accessibility</b>
              <span>Window titles</span>
            </div>
            <AccessibilityValue
              accessibility={status?.accessibility}
              busy={permissionBusy}
              onAllow={() => void allow()}
            />
          </div>
        </div>
      ) : loadError ? (
        <div className="box ts-track-error" role="alert">
          <span>{loadError}</span>
          <button type="button" className="btn sm" onClick={retry}>
            Retry
          </button>
        </div>
      ) : (
        <div className="box ts-track-loading" aria-busy="true" />
      )}
      {saveError ? (
        <span className="tag danger ts-save-error" role="alert">
          {saveError}
        </span>
      ) : null}
      <div className="box ts-keep-running-box">
        <KeepRunningRow />
      </div>
    </div>
  );
}

export function ActivityRulesBlock() {
  const [rules, setRules] = useState<ActivityRule[] | null>(null);
  const [recentApps, setRecentApps] = useState<RecentActivityApp[]>([]);
  const [recentSites, setRecentSites] = useState<RecentActivitySite[]>([]);
  const [list, setList] = useState<ActivityRuleList>("ignore");
  const [formOpen, setFormOpen] = useState(false);
  const [formName, setFormName] = useState("");
  const [formKind, setFormKind] = useState<"app" | "title" | "site">("app");
  const [formValue, setFormValue] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [formBusy, setFormBusy] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const aliveRef = useRef(true);
  const toast = useOptionalToast();
  const formId = useId();

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    void callCommand<ActivityRule[]>("activityRules").then((result) => {
      if (!live || result === null) return;
      setRules(result.status === "ok" && Array.isArray(result.data) ? result.data : []);
    });
    void callCommand<RecentActivityApp[]>("activityRecentApps", 8).then((result) => {
      if (!live) return;
      if (result?.status === "ok" && Array.isArray(result.data)) setRecentApps(result.data);
    });
    void callCommand<RecentActivitySite[]>("activityRecentSites", 8).then((result) => {
      if (!live) return;
      if (result?.status === "ok" && Array.isArray(result.data)) setRecentSites(result.data);
    });
    return () => {
      live = false;
    };
  }, []);

  const openForm = () => {
    setFormName("");
    setFormKind("app");
    setFormValue("");
    setFormError(null);
    setFormOpen(true);
  };

  const closeForm = () => {
    setFormOpen(false);
    setFormError(null);
  };

  const submitRule = async (event: FormEvent) => {
    event.preventDefault();
    if (formBusy) return;
    const name = formName.trim();
    const value = formValue.trim();
    if (name === "") {
      setFormError("Give the rule a name");
      return;
    }
    if (value === "") {
      setFormError(
        formKind === "app"
          ? "Enter a bundle id"
          : formKind === "site"
            ? "Enter a domain, like youtube.com"
            : "Enter title text",
      );
      return;
    }
    setFormBusy(true);
    setFormError(null);
    const draft: ActivityRuleDraft = { list, kind: formKind, name, value };
    const result = await callCommand<ActivityRule>("addActivityRule", draft);
    if (!aliveRef.current) return;
    setFormBusy(false);
    if (result === null) return;
    if (result.status === "ok") {
      const saved = result.data;
      setRules((previous) => {
        const next = [...(previous ?? [])];
        const index = next.findIndex((rule) => rule.id === saved.id);
        if (index >= 0) next[index] = saved;
        else next.push(saved);
        return next;
      });
      setFormOpen(false);
      setFormError(null);
      return;
    }
    setFormError(errorMessage(result.error, "Couldn't add the rule"));
  };

  const removeRule = async (rule: ActivityRule) => {
    setListError(null);
    const result = await callCommand("removeActivityRule", rule.id);
    if (!aliveRef.current) return;
    if (result !== null && result.status !== "ok") {
      if (result && "error" in result) {
        setListError(errorMessage(result.error, "Couldn't remove the rule"));
      }
      return;
    }
    setRules((previous) => (previous ?? []).filter((item) => item.id !== rule.id));
    const undo = () => {
      const draft: ActivityRuleDraft = {
        list: rule.list,
        kind: rule.kind,
        name: rule.name,
        value: rule.value,
      };
      void callCommand<ActivityRule>("addActivityRule", draft).then((added) => {
        if (!aliveRef.current || added?.status !== "ok") return;
        setRules((previous) => {
          const next = [...(previous ?? [])];
          if (!next.some((item) => item.id === added.data.id)) next.push(added.data);
          return next;
        });
      });
    };
    toast?.show("Rule removed", undo);
  };

  const visible = (rules ?? []).filter((rule) => rule.list === list);
  const suggestions = recentApps.filter(
    (app) =>
      !(rules ?? []).some(
        (rule) => rule.list === list && rule.kind === "app" && rule.value === app.appId,
      ),
  );
  const siteSuggestions = recentSites.filter(
    (item) =>
      !(rules ?? []).some(
        (rule) =>
          rule.list === list &&
          rule.kind === "site" &&
          rule.value.toLowerCase() === item.site.toLowerCase(),
      ),
  );
  const valueLabel =
    formKind === "app" ? "Bundle id" : formKind === "site" ? "Domain" : "Title contains";
  const valuePlaceholder =
    formKind === "app" ? "com.spotify.client" : formKind === "site" ? "youtube.com" : "Private";

  return (
    <div className="block ts-rules-block">
      <div className="group-h ts-rules-head">
        <h3>Apps and sites</h3>
        <div className="seg" role="group" aria-label="Rule list">
          <button
            type="button"
            aria-pressed={list === "ignore"}
            onClick={() => {
              setList("ignore");
              closeForm();
              setListError(null);
            }}
          >
            Ignore these
          </button>
          <button
            type="button"
            aria-pressed={list === "only"}
            onClick={() => {
              setList("only");
              closeForm();
              setListError(null);
            }}
          >
            Only these
          </button>
        </div>
      </div>
      {rules === null ? (
        <div className="box ts-rules-loading" aria-busy="true" />
      ) : (
        <div className="box ts-rules-box">
          {visible.length > 0 ? (
            <table className="ts-rules-table">
              <tbody>
                {visible.map((rule) => (
                  <tr key={rule.id}>
                    <td className="ts-rule-name">{rule.name}</td>
                    <td className="mono ts-rule-value">
                      {rule.kind === "title" ? `title: ${rule.value}` : rule.value}
                    </td>
                    <td className="ts-rule-action">
                      <button
                        type="button"
                        className="btn ghost sm"
                        onClick={() => void removeRule(rule)}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="ts-rules-empty">No rules</p>
          )}
          {formOpen ? (
            <form className="ts-rule-form" onSubmit={(event) => void submitRule(event)}>
              <div className="ts-rule-fields">
                <div className="field">
                  <label htmlFor={`${formId}-name`}>Name</label>
                  <input
                    id={`${formId}-name`}
                    className="inp"
                    aria-label="Rule name"
                    placeholder={
                      formKind === "app"
                        ? "Spotify"
                        : formKind === "site"
                          ? "Videos"
                          : "Private windows"
                    }
                    value={formName}
                    autoFocus
                    onChange={(event) => {
                      setFormName(event.target.value);
                      setFormError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        closeForm();
                      }
                    }}
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${formId}-kind`}>Match</label>
                  <select
                    id={`${formId}-kind`}
                    className="sel"
                    aria-label="Rule kind"
                    value={formKind}
                    onChange={(event) => {
                      setFormKind(
                        event.target.value === "title"
                          ? "title"
                          : event.target.value === "site"
                            ? "site"
                            : "app",
                      );
                      setFormValue("");
                      setFormError(null);
                    }}
                  >
                    <option value="app">App</option>
                    <option value="site">Site</option>
                    <option value="title">Window title</option>
                  </select>
                </div>
                <div className="field ts-rule-value-field">
                  <label htmlFor={`${formId}-value`}>{valueLabel}</label>
                  <input
                    id={`${formId}-value`}
                    className="inp mono"
                    aria-label={valueLabel}
                    placeholder={valuePlaceholder}
                    value={formValue}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(event) => {
                      setFormValue(event.target.value);
                      setFormError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        closeForm();
                      }
                    }}
                  />
                </div>
              </div>
              {formKind === "app" && suggestions.length > 0 ? (
                <div className="ts-rule-suggest">
                  <span className="muted">Recently seen</span>
                  <div className="ts-rule-chips">
                    {suggestions.slice(0, 6).map((app) => (
                      <button
                        key={app.appId}
                        type="button"
                        className="ts-rule-chip"
                        title={`${app.appName} · ${app.appId}`}
                        onClick={() => {
                          setFormName(app.appName);
                          setFormValue(app.appId);
                          setFormError(null);
                        }}
                      >
                        {app.appName}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              {formKind === "site" && siteSuggestions.length > 0 ? (
                <div className="ts-rule-suggest">
                  <span className="muted">Recently seen</span>
                  <div className="ts-rule-chips">
                    {siteSuggestions.slice(0, 6).map((item) => (
                      <button
                        key={item.site}
                        type="button"
                        className="ts-rule-chip"
                        title={item.site}
                        onClick={() => {
                          setFormName(item.site);
                          setFormValue(item.site);
                          setFormError(null);
                        }}
                      >
                        {item.site}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              {formError ? (
                <span className="tag danger ts-rule-error" role="alert">
                  {formError}
                </span>
              ) : null}
              <div className="ts-rule-form-actions">
                <button
                  type="submit"
                  className="btn primary sm"
                  disabled={formBusy}
                  aria-busy={formBusy || undefined}
                >
                  Add rule
                </button>
                <button type="button" className="btn sm" onClick={closeForm}>
                  Cancel
                </button>
              </div>
            </form>
          ) : null}
          {listError ? (
            <p className="ts-rule-list-error" role="alert">
              {listError}
            </p>
          ) : null}
          {formOpen ? null : (
            <div className="box-f">
              <p />
              <button type="button" className="btn primary sm" onClick={openForm}>
                Add
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}


type BrowserRow = {
  appId: string;
  name: string;
  kind: BrowserFamily | null;
  icon: string | null;
  capability: BrowserCapability | null;
  needsRestart: boolean;
  missing: boolean;
};

function browserTagTitle(row: BrowserRow, platform: string | null, readSites: boolean): string {
  if (row.needsRestart) {
    return "This browser was opened before Read sites in Firefox and Zen was turned on. Restart it to read the page address.";
  }
  if (row.capability === "sites") {
    if (platform !== "linux") return "Records the site and page address as well as the window title.";
    return row.kind === "chromium"
      ? "Records the site and page address from this browser's own history, as well as the window title."
      : "Records the site and page address through your desktop's accessibility support, as well as the window title.";
  }
  if (platform === "linux") {
    if (row.kind === "chromium") {
      return "Records the window title only. Turn on Read sites in Chrome and other Chromium browsers to find the page address.";
    }
    if (row.kind === "firefox" && !readSites) {
      return "Records the window title only. Turn on Read sites in Firefox and Zen to read the address bar.";
    }
    return "Records the window title only. Quay can't read the page address in this browser yet.";
  }
  return "Records the window title only. Quay can't read the page address in this browser yet.";
}

const BROWSER_SKELETON_ROWS = 6;

function BrowserIcon({ icon }: { icon: string | null }) {
  return (
    <span className="ts-browser-ico" aria-hidden="true">
      {icon ? <img src={icon} alt="" width={32} height={32} draggable={false} /> : <Icon name="globe" />}
    </span>
  );
}

export function BrowsersBlock() {
  const {
    settings,
    loadError: settingsError,
    saving,
    retry: retrySettings,
    updateDisabledBrowsers,
    updateReadSites,
  } = useSharedTrackingSettings();
  const platform = useKnownPlatform();
  const [browsers, setBrowsers] = useState<InstalledBrowserInfo[] | null>(null);
  const [browsersError, setBrowsersError] = useState<string | null>(null);
  const [rescanBusy, setRescanBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const aliveRef = useRef(true);
  const loadSeqRef = useRef(0);
  const toast = useOptionalToast();

  useEffect(() => {
    aliveRef.current = true;
    const seq = ++loadSeqRef.current;
    void callCommand<InstalledBrowserInfo[]>("installedBrowsers", false).then((result) => {
      if (!aliveRef.current || seq !== loadSeqRef.current) return;
      if (result?.status === "ok" && Array.isArray(result.data)) {
        setBrowsers(result.data);
        setBrowsersError(null);
      } else {
        setBrowsers((previous) => previous ?? []);
        setBrowsersError(
          result?.status === "error"
            ? errorMessage(result.error, "Couldn't load browsers")
            : "Couldn't load browsers",
        );
      }
    });
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const retryBrowsers = () => {
    setBrowsersError(null);
    const seq = ++loadSeqRef.current;
    void callCommand<InstalledBrowserInfo[]>("installedBrowsers", false).then((result) => {
      if (!aliveRef.current || seq !== loadSeqRef.current) return;
      if (result?.status === "ok" && Array.isArray(result.data)) {
        setBrowsers(result.data);
        setBrowsersError(null);
      } else {
        setBrowsers((previous) => previous ?? []);
        setBrowsersError(
          result?.status === "error"
            ? errorMessage(result.error, "Couldn't load browsers")
            : "Couldn't load browsers",
        );
      }
    });
  };

  const browserSignature = (list: InstalledBrowserInfo[]) =>
    list
      .map((browser) =>
        [
          browser.appId.toLowerCase(),
          browser.name,
          browser.icon ?? "",
          browser.kind,
          browser.capability,
          browser.needsRestart ? "restart" : "",
        ].join("\u0000"),
      )
      .sort()
      .join("\u0001");

  const rescan = async () => {
    if (rescanBusy || saving || browsers === null) return;
    setRescanBusy(true);
    setBrowsersError(null);
    const seq = ++loadSeqRef.current;
    const before = browserSignature(browsers);
    const result = await callCommand<InstalledBrowserInfo[]>("installedBrowsers", true);
    if (!aliveRef.current) return;
    if (seq !== loadSeqRef.current) {
      setRescanBusy(false);
      return;
    }
    setRescanBusy(false);
    if (!result || result.status !== "ok" || !Array.isArray(result.data)) {
      setBrowsersError(
        result?.status === "error"
          ? errorMessage(result.error, "Couldn't rescan browsers")
          : "Couldn't rescan browsers",
      );
      return;
    }
    const next = result.data;
    setBrowsers(next);
    if (before === browserSignature(next)) toast?.show("Nothing new");
  };

  const toggle = async (row: BrowserRow, nextTracked: boolean) => {
    setSaveError(null);
    const outcome = await updateDisabledBrowsers((current) => {
      const key = row.appId.toLowerCase();
      const remaining = current.filter((id) => id.toLowerCase() !== key);
      return nextTracked ? remaining : [...remaining, row.appId];
    });
    if (!aliveRef.current) return;
    if (!outcome.ok) setSaveError(outcome.error);
  };

  const toggleReadSites = async (setting: ReadSitesSetting, enabled: boolean) => {
    setSaveError(null);
    const outcome = await updateReadSites(setting, enabled);
    if (!aliveRef.current) return;
    if (!outcome.ok) {
      setSaveError(outcome.error);
      return;
    }
    // Capability tags and restart hints are computed from the setting by the
    // backend, so refresh the cached raw list's view.
    const seq = ++loadSeqRef.current;
    const result = await callCommand<InstalledBrowserInfo[]>("installedBrowsers", false);
    if (!aliveRef.current || seq !== loadSeqRef.current) return;
    if (result?.status === "ok" && Array.isArray(result.data)) {
      setBrowsers(result.data);
      setBrowsersError(null);
    }
  };

  const installed = browsers ?? [];
  const installedKeys = new Set(installed.map((browser) => browser.appId.toLowerCase()));
  const disabled = settings?.disabledBrowsers ?? [];
  const missing: BrowserRow[] = [];
  const seenMissing = new Set<string>();
  for (const appId of disabled) {
    const key = appId.toLowerCase();
    if (installedKeys.has(key) || seenMissing.has(key)) continue;
    seenMissing.add(key);
    missing.push({
      appId,
      name: appId,
      icon: null,
      kind: null,
      capability: null,
      needsRestart: false,
      missing: true,
    });
  }
  const rows: BrowserRow[] = [
    ...installed.map((browser) => ({
      appId: browser.appId,
      name: browser.name,
      kind: browser.kind,
      icon: browser.icon ?? null,
      capability: browser.capability,
      needsRestart: browser.needsRestart === true,
      missing: false,
    })),
    ...missing,
  ].sort(
    (a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
      a.appId.localeCompare(b.appId),
  );
  const disabledKeys = new Set(disabled.map((id) => id.toLowerCase()));
  const loading = browsers === null;
  const errorMessageText = settingsError ?? browsersError ?? saveError;

  const readSites = settings?.readBrowserSites ?? false;

  return (
    <div className="block ts-browsers-block">
      <h3>Browsers</h3>
      {platform === null ? (
        <div
          className="box ts-read-sites-box ts-read-sites-loading"
          aria-busy="true"
          aria-label="Loading browser settings"
        >
          {[0, 1].map((row) => (
            <div key={row} className="opt ts-read-sites-row">
              <div className="txt ts-read-sites-skel-txt">
                <span>
                  <SkeletonBar col={0} width="44%" />
                </span>
                <span>
                  <SkeletonBar col={1} width="78%" />
                </span>
              </div>
              <span className="ts-browser-skel-switch" aria-hidden="true" />
            </div>
          ))}
        </div>
      ) : platform === "linux" ? (
        <div className="box ts-read-sites-box">
          <div className="opt ts-read-sites-row">
            <div className="txt">
              <b>Read sites in Firefox and Zen</b>
              <span>
                Quay turns on your desktop's accessibility support while tracking, which other apps
                may also use.
              </span>
              <span>Restart Firefox or Zen after switching this on.</span>
            </div>
            <label className="sw">
              <input
                type="checkbox"
                role="switch"
                aria-label="Read sites in Firefox and Zen"
                checked={readSites}
                disabled={!settings}
                onChange={(event) => void toggleReadSites("readBrowserSites", event.target.checked)}
              />
              <span aria-hidden="true" />
            </label>
          </div>
          <div className="opt ts-read-sites-row">
            <div className="txt">
              <b>Read sites in Chrome and other Chromium browsers</b>
              <span>
                Quay finds the page in the browser's own history, so a site can take about 10 seconds
                to appear.
              </span>
              <span>
                Private windows are recorded without a title or site, and so is any other window until
                you open a page in it.
              </span>
            </div>
            <label className="sw">
              <input
                type="checkbox"
                role="switch"
                aria-label="Read sites in Chrome and other Chromium browsers"
                checked={settings?.readChromiumHistory ?? false}
                disabled={!settings}
                onChange={(event) => void toggleReadSites("readChromiumHistory", event.target.checked)}
              />
              <span aria-hidden="true" />
            </label>
          </div>
        </div>
      ) : null}
      <div className="box ts-browsers-box" aria-busy={loading || undefined}>
        <table className="ts-browsers-table" aria-label={loading ? "Loading browsers" : "Browsers"}>
          <tbody>
            {loading ? (
              Array.from({ length: BROWSER_SKELETON_ROWS }, (_, index) => (
                <tr
                  key={index}
                  className="ts-browser-row ts-browser-skel-row"
                  aria-hidden="true"
                  style={{ "--r": index } as CSSProperties}
                >
                  <td className="ts-browser-name-cell">
                    <span className="ts-browser">
                      <span className="ts-browser-ico ts-browser-skel-ico" />
                      <SkeletonBar col={0} width={`${38 + (index % 3) * 12}%`} />
                    </span>
                  </td>
                  <td className="ts-browser-tag-cell">
                    <SkeletonBar col={1} width={54} />
                  </td>
                  <td className="ts-browser-switch-cell">
                    <span className="ts-browser-skel-switch" />
                  </td>
                </tr>
              ))
            ) : rows.length > 0 ? (
              rows.map((row) => {
                const tracked = !disabledKeys.has(row.appId.toLowerCase());
                return (
                  <tr key={row.appId} className="ts-browser-row">
                    <td className="ts-browser-name-cell">
                      <span className="ts-browser">
                        <BrowserIcon icon={row.icon} />
                        <span className="ts-browser-name" title={row.name}>
                          {row.name}
                        </span>
                      </span>
                    </td>
                    <td className="ts-browser-tag-cell">
                      {row.missing ? (
                        <span
                          className="tag ts-browser-muted-tag"
                          title="Not found in the last scan. Your choice is kept until you change it."
                        >
                          Not installed
                        </span>
                      ) : row.needsRestart && row.kind === "firefox" ? (
                        <span className="tag warn" title={browserTagTitle(row, platform, readSites)}>
                          Restart to read sites
                        </span>
                      ) : row.capability === "sites" ? (
                        <span className="tag ok" title={browserTagTitle(row, platform, readSites)}>
                          Sites
                        </span>
                      ) : (
                        <span className="tag" title={browserTagTitle(row, platform, readSites)}>
                          Titles only
                        </span>
                      )}
                    </td>
                    <td className="ts-browser-switch-cell">
                      <label className="sw">
                        <input
                          type="checkbox"
                          role="switch"
                          aria-label={`Track ${row.name}`}
                          checked={tracked}
                          disabled={!settings}
                          onChange={(event) => void toggle(row, event.target.checked)}
                        />
                        <span aria-hidden="true" />
                      </label>
                    </td>
                  </tr>
                );
              })
            ) : (
              <tr className="ts-browser-row">
                <td colSpan={3} className="ts-browsers-empty">
                  No browsers found
                </td>
              </tr>
            )}
          </tbody>
        </table>
        {errorMessageText ? (
          <div className="ts-browsers-error" role="alert">
            <span>{errorMessageText}</span>
            {settingsError ? (
              <button type="button" className="btn sm" onClick={retrySettings}>
                Retry
              </button>
            ) : browsersError ? (
              <button type="button" className="btn sm" onClick={retryBrowsers}>
                Retry
              </button>
            ) : null}
          </div>
        ) : null}
        <div className="box-f ts-browsers-footer">
          <p />
          <button
            type="button"
            className="btn sm ts-browsers-rescan"
            disabled={rescanBusy || loading || saving}
            aria-busy={rescanBusy || undefined}
            onClick={() => void rescan()}
          >
            {rescanBusy ? <Spinner /> : <Icon name="search" />}
            Rescan
          </button>
        </div>
      </div>
    </div>
  );
}
