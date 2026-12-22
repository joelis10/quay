import { useCallback, useEffect, useRef, useState } from "react";
import {
  commands,
  OPENCODE_KEY_URL,
  type AiOverview,
  type AiSettings,
  type ChatGptStatus,
  type GoUsage,
  type ModelOption,
  type ProviderKind,
  type RunMode,
  type SimilarScope,
} from "../bindings";
import { Spinner } from "../ui/Icon";
import { aiErrorText, callAi, isCancelled, refreshTicketAiState, reloadAiOverview } from "../ai/request";
import "../styles/ai.css";
import { sortByName } from "../ui/format";

const THRESHOLDS = [5, 8, 12];
const DAILY_LIMITS = [20, 40, 100];
const IDLE_OPTIONS = [
  { value: 7, label: "7 days" },
  { value: 30, label: "30 days" },
  { value: 0, label: "Never" },
];
const TTL_OPTIONS = [1, 7, 30];

function meterTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

function limitReached(usage: GoUsage | null): boolean {
  if (!usage) return false;
  return [usage.rolling, usage.weekly, usage.monthly].some(
    (meter) => meter.status.toLowerCase() === "rate-limited" || meter.percent >= 100,
  );
}

function KeyField({
  id,
  provider,
  hasKey,
  placeholder,
  onChanged,
}: {
  id: string;
  provider: ProviderKind;
  hasKey: boolean;
  placeholder: string;
  onChanged: (overview: AiOverview) => void;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const save = async () => {
    const trimmed = value.trim();
    if (busy || trimmed === "") return;
    setBusy(true);
    setError(null);
    const result = await callAi<AiOverview>("aiSetKey", provider, trimmed);
    if (!alive.current) return;
    setBusy(false);
    if (!result) return;
    if (result.status === "ok") {
      setValue("");
      onChanged(result.data);
    } else {
      setError(aiErrorText(result.error));
    }
  };

  const clear = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await callAi<AiOverview>("aiClearKey", provider);
    if (!alive.current) return;
    setBusy(false);
    if (result && result.status === "ok") {
      setValue("");
      onChanged(result.data);
    } else if (result && result.status === "error") {
      setError(aiErrorText(result.error));
    }
  };

  return (
    <div className="field ai-key-field">
      <label htmlFor={id}>Key</label>
      <div className="ai-key-row">
        <input
          id={id}
          className="inp mono"
          type="password"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder={hasKey ? "Saved" : placeholder}
          value={value}
          disabled={busy}
          onChange={(event) => {
            setValue(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void save();
            }
          }}
        />
        {hasKey ? (
          <button type="button" className="linkbtn" disabled={busy} onClick={() => void clear()}>
            Remove
          </button>
        ) : (
          <button
            type="button"
            className="btn sm ai-save-btn"
            disabled={busy || value.trim() === ""}
            aria-busy={busy || undefined}
            onClick={() => void save()}
          >
            {busy ? <Spinner /> : "Save"}
          </button>
        )}
        {hasKey && busy ? <Spinner /> : null}
      </div>
      {error ? (
        <span className="tag danger ai-inline-error" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}

function Meters({ usage, error, loading }: { usage: GoUsage | null; error: string | null; loading: boolean }) {
  if (error) {
    return (
      <span className="tag warn ai-inline-error" role="status">
        {error}
      </span>
    );
  }
  if (loading && !usage) {
    return <div className="meters ai-meters-loading" aria-busy="true" />;
  }
  if (!usage) return null;
  const rows = [
    { key: "rolling", label: "5 hours", meter: usage.rolling },
    { key: "weekly", label: "Week", meter: usage.weekly },
    { key: "monthly", label: "Month", meter: usage.monthly },
  ];
  return (
    <div className="meters">
      {rows.map(({ key, label, meter }) => {
        const over = meter.percent >= 100 || meter.status.toLowerCase() === "rate-limited";
        const time = meterTime(meter.resetsAt);
        const text = over ? (time ? `100% · resets ${time}` : "100%") : `${meter.percent}%`;
        return (
          <div className="meter" key={key}>
            <span>{label}</span>
            <b title={text}>{text}</b>
            <div className={"bar" + (over ? " over" : "")}>
              <span style={{ width: `${Math.min(100, Math.max(0, meter.percent))}%` }} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function AiSettings() {
  const [overview, setOverview] = useState<AiOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [models, setModels] = useState<Partial<Record<ProviderKind, ModelOption[]>>>({});
  const [modelErrors, setModelErrors] = useState<Partial<Record<ProviderKind, string>>>({});
  const [usage, setUsage] = useState<GoUsage | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [wordDraft, setWordDraft] = useState("");
  const [baseDraft, setBaseDraft] = useState<string | null>(null);
  const [modelDraft, setModelDraft] = useState<string | null>(null);
  const [testBusy, setTestBusy] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const loadOverview = useCallback(async () => {
    const result = await callAi<AiOverview>("aiOverview");
    if (!alive.current) return;
    if (result && result.status === "ok") {
      setOverview(result.data);
      setLoadError(null);
    } else if (result && result.status === "error") {
      setLoadError(aiErrorText(result.error));
    } else {
      setLoadError("AI settings aren't available in this build.");
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadOverview();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadOverview]);

  const settings = overview?.settings ?? null;

  useEffect(() => {
    if (loading) return;
    if (overview?.chatgpt.signingIn) {
      const timer = setTimeout(() => {
        void loadOverview();
      }, 700);
      return () => clearTimeout(timer);
    }
  }, [overview, loading, loadOverview]);


  const applyOverview = useCallback(
    (next: AiOverview) => {
      setOverview(next);
      setSaveError(null);
      refreshTicketAiState();
    },
    [],
  );

  const save = useCallback(
    async (next: AiSettings) => {
      if (!overview) return;
      setOverview({ ...overview, settings: next });
      const result = await callAi<AiOverview>("aiSaveSettings", next);
      if (!alive.current) return;
      if (!result) return;
      if (result.status === "ok") {
        applyOverview(result.data);
        void reloadAiOverview();
      } else if (!isCancelled(result.error)) {
        setSaveError(aiErrorText(result.error));
        void loadOverview();
      }
    },
    [overview, applyOverview, loadOverview],
  );

  const patch = useCallback(
    (changes: Partial<AiSettings>) => {
      if (!settings) return;
      void save({ ...settings, ...changes });
    },
    [settings, save],
  );

  const hasGoKey = overview?.keys.opencodeGo ?? false;
  const hasZenKey = overview?.keys.opencodeZen ?? false;
  const hasOtherKey = overview?.keys.other ?? false;
  const otherBaseUrl = settings?.other.baseUrl ?? "";

  useEffect(() => {
    let live = true;
    const loadModels = async (provider: ProviderKind) => {
      const result = await callAi<ModelOption[]>("aiModels", provider);
      if (!live) return;
      if (result && result.status === "ok") {
        setModels((current) => ({ ...current, [provider]: result.data }));
        setModelErrors((current) => ({ ...current, [provider]: undefined }));
      } else if (result && result.status === "error") {
        setModelErrors((current) => ({ ...current, [provider]: aiErrorText(result.error) }));
      }
    };
    if (hasGoKey) void loadModels("openCodeGo");
    if (hasZenKey) void loadModels("openCodeZen");
    if (otherBaseUrl.trim() !== "") void loadModels("other");
    return () => {
      live = false;
    };
  }, [hasGoKey, hasZenKey, hasOtherKey, otherBaseUrl]);

  useEffect(() => {
    if (!hasGoKey) return;
    let live = true;
    void callAi<GoUsage>("aiGoUsage").then((result) => {
      if (!live) return;
      if (result && result.status === "ok") {
        setUsage(result.data);
        setUsageError(null);
      } else if (result && result.status === "error") {
        setUsageError(aiErrorText(result.error));
      }
    });
    return () => {
      live = false;
    };
  }, [hasGoKey]);

  const usageLoading = hasGoKey && usage === null && usageError === null;

  const testOther = async () => {
    if (testBusy) return;
    setTestBusy(true);
    setTestResult(null);
    setTestError(null);
    const result = await callAi<string>("aiTestOther");
    if (!alive.current) return;
    setTestBusy(false);
    if (result && result.status === "ok") {
      setTestResult(result.data);
    } else if (result && result.status === "error") {
      setTestError(aiErrorText(result.error));
    }
  };

  const chatgpt = overview?.chatgpt ?? null;
  const provider = settings?.provider ?? "openCodeGo";

  const startChatGpt = async () => {
    setSaveError(null);
    const result = await callAi<null>("aiChatgptStart");
    if (result && result.status === "error" && !isCancelled(result.error)) {
      setSaveError(aiErrorText(result.error));
    }
    await loadOverview();
  };

  const cancelChatGpt = async () => {
    await callAi("aiChatgptCancel");
    await loadOverview();
  };

  const signOut = async () => {
    const result = await callAi<AiOverview>("aiChatgptSignOut");
    if (result && result.status === "ok") applyOverview(result.data);
  };

  if (loading) {
    return (
      <>
        <header>
          <h2 id="ai-title">AI</h2>
        </header>
        <div className="box ai-loading" aria-busy="true" />
      </>
    );
  }

  if (!overview || !settings) {
    return (
      <>
        <header>
          <h2 id="ai-title">AI</h2>
        </header>
        <span className="tag danger" role="alert">
          {loadError ?? "Couldn't load AI settings"}
        </span>
      </>
    );
  }

  const goList = sortByName(models.openCodeGo ?? [], (model) => model.name);
  const zenList = sortByName(models.openCodeZen ?? [], (model) => model.name);
  const otherList = sortByName(models.other ?? [], (model) => model.name ?? model.id);
  const goModelOptions = goList.some((model) => model.id === settings.opencodeGoModel)
    ? goList
    : [{ id: settings.opencodeGoModel, name: settings.opencodeGoModel }, ...goList];
  const zenModelOptions = zenList.some((model) => model.id === settings.opencodeZenModel)
    ? zenList
    : [{ id: settings.opencodeZenModel, name: settings.opencodeZenModel }, ...zenList];
  const thresholdOptions = THRESHOLDS.includes(settings.summaryThreshold)
    ? THRESHOLDS
    : [...THRESHOLDS, settings.summaryThreshold].sort((a, b) => a - b);
  const dailyOptions = DAILY_LIMITS.includes(settings.dailyLimit)
    ? DAILY_LIMITS
    : [...DAILY_LIMITS, settings.dailyLimit].sort((a, b) => a - b);
  const idleValues = IDLE_OPTIONS.map((option) => option.value);
  const idleOptions = idleValues.includes(settings.idleDays)
    ? IDLE_OPTIONS
    : [...IDLE_OPTIONS, { value: settings.idleDays, label: `${settings.idleDays} days` }];
  const ttlOptions = TTL_OPTIONS.includes(settings.privacy.ttlDays)
    ? TTL_OPTIONS
    : [...TTL_OPTIONS, settings.privacy.ttlDays].sort((a, b) => a - b);

  const saveOtherDrafts = () => {
    const baseUrl = (baseDraft ?? settings.other.baseUrl).trim().replace(/\/+$/, "");
    const model = (modelDraft ?? settings.other.model).trim();
    setBaseDraft(null);
    setModelDraft(null);
    if (baseUrl === settings.other.baseUrl && model === settings.other.model) return;
    void save({ ...settings, other: { ...settings.other, baseUrl, model } });
  };

  const addWord = () => {
    const word = wordDraft.trim();
    if (word === "") return;
    setWordDraft("");
    if (settings.sensitiveWords.some((existing) => existing.toLowerCase() === word.toLowerCase())) {
      return;
    }
    void save({ ...settings, sensitiveWords: [...settings.sensitiveWords, word] });
  };

  const removeWord = (word: string) => {
    void save({ ...settings, sensitiveWords: settings.sensitiveWords.filter((item) => item !== word) });
  };

  const chatGptTag = (status: ChatGptStatus) => {
    if (status.signingIn) return <span className="tag warn">Waiting for browser</span>;
    if (status.signedIn) return <span className="tag ok">Connected</span>;
    if (status.needsSignIn) return <span className="tag warn">Sign in again</span>;
    return null;
  };

  return (
    <>
      <header>
        <h2 id="ai-title">AI</h2>
      </header>
      {saveError ? (
        <span className="tag danger" role="alert">
          {saveError}
        </span>
      ) : null}

      <div className="block">
        <h3>Provider</h3>
        <div className="box choices">
          <div className={"choice" + (provider === "chatGpt" ? " on" : "")}>
            <div className="choice-head">
              <input
                type="radio"
                name="ai-provider"
                id="ai-provider-chatgpt"
                checked={provider === "chatGpt"}
                onChange={() => patch({ provider: "chatGpt" })}
              />
              <label htmlFor="ai-provider-chatgpt">
                <b>ChatGPT</b>
              </label>
              {chatgpt ? chatGptTag(chatgpt) : null}
              <span className="d">Plus or Pro plan</span>
            </div>
            <div className="more">
              {chatgpt?.signingIn ? (
                <>
                  <span className="muted">Finish signing in in your browser.</span>
                  <button type="button" className="btn sm" onClick={() => void cancelChatGpt()}>
                    Cancel
                  </button>
                </>
              ) : chatgpt?.signedIn ? (
                <>
                  <span className="muted">{chatgpt.email ?? "Signed in"}</span>
                  <button type="button" className="btn chatgpt sm" onClick={() => void startChatGpt()}>
                    Sign in again
                  </button>
                  <button type="button" className="btn sm" onClick={() => void signOut()}>
                    Sign out
                  </button>
                </>
              ) : (
                <button type="button" className="btn chatgpt sm" onClick={() => void startChatGpt()}>
                  {chatgpt?.needsSignIn ? "Sign in again" : "Continue with ChatGPT"}
                </button>
              )}
              {chatgpt?.lastError ? (
                <span className="tag danger" role="alert">
                  {chatgpt.lastError}
                </span>
              ) : null}
            </div>
          </div>

          <div className={"choice" + (provider === "openCodeGo" ? " on" : "")}>
            <div className="choice-head">
              <input
                type="radio"
                name="ai-provider"
                id="ai-provider-go"
                checked={provider === "openCodeGo"}
                onChange={() => patch({ provider: "openCodeGo" })}
              />
              <label htmlFor="ai-provider-go">
                <b>OpenCode Go</b>
              </label>
              {overview.keys.opencodeGo ? (
                limitReached(usage) ? (
                  <span className="tag warn">Limit reached</span>
                ) : (
                  <span className="tag ok">Connected</span>
                )
              ) : null}
              <span className="d">Subscription</span>
            </div>
            <div className="more form">
              <div className="row2">
                <KeyField
                  id="go-key"
                  provider="openCodeGo"
                  hasKey={overview.keys.opencodeGo}
                  placeholder="oc_sk_…"
                  onChanged={applyOverview}
                />
                {overview.keys.opencodeGo ? (
                  <div className="field">
                    <label htmlFor="go-model">Model</label>
                    <select
                      id="go-model"
                      className="sel"
                      value={settings.opencodeGoModel}
                      onChange={(event) => patch({ opencodeGoModel: event.target.value })}
                    >
                      {goModelOptions.map((model) => (
                        <option key={model.id} value={model.id}>
                          {model.name}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : null}
              </div>
              <div className="ai-key-links">
                <button
                  type="button"
                  className="linkbtn"
                  onClick={() => {
                    void commands.openExternal(OPENCODE_KEY_URL).catch(() => {});
                  }}
                >
                  Get a key
                </button>
                {modelErrors.openCodeGo ? <span className="muted">{modelErrors.openCodeGo}</span> : null}
              </div>
              {overview.keys.opencodeGo ? (
                <Meters usage={usage} error={usageError} loading={usageLoading} />
              ) : null}
            </div>
          </div>

          <div className={"choice" + (provider === "openCodeZen" ? " on" : "")}>
            <div className="choice-head">
              <input
                type="radio"
                name="ai-provider"
                id="ai-provider-zen"
                checked={provider === "openCodeZen"}
                onChange={() => patch({ provider: "openCodeZen" })}
              />
              <label htmlFor="ai-provider-zen">
                <b>OpenCode Zen</b>
              </label>
              {overview.keys.opencodeZen ? <span className="tag ok">Connected</span> : null}
              <span className="d">Pay as you go</span>
            </div>
            <div className="more form">
              <div className="row2">
                <KeyField
                  id="zen-key"
                  provider="openCodeZen"
                  hasKey={overview.keys.opencodeZen}
                  placeholder="oc_sk_…"
                  onChanged={applyOverview}
                />
                {overview.keys.opencodeZen ? (
                  <div className="field">
                    <label htmlFor="zen-model">Model</label>
                    <select
                      id="zen-model"
                      className="sel"
                      value={settings.opencodeZenModel}
                      onChange={(event) => patch({ opencodeZenModel: event.target.value })}
                    >
                      {zenModelOptions.map((model) => (
                        <option key={model.id} value={model.id}>
                          {model.name}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : null}
              </div>
              <div className="ai-key-links">
                <button
                  type="button"
                  className="linkbtn"
                  onClick={() => {
                    void commands.openExternal(OPENCODE_KEY_URL).catch(() => {});
                  }}
                >
                  Get a key
                </button>
                {modelErrors.openCodeZen ? <span className="muted">{modelErrors.openCodeZen}</span> : null}
              </div>
            </div>
          </div>

          <div className={"choice" + (provider === "other" ? " on" : "")}>
            <div className="choice-head">
              <input
                type="radio"
                name="ai-provider"
                id="ai-provider-other"
                checked={provider === "other"}
                onChange={() => patch({ provider: "other" })}
              />
              <label htmlFor="ai-provider-other">
                <b>Other</b>
              </label>
              {overview.keys.other ? <span className="tag ok">Connected</span> : null}
              <span className="d">OpenRouter, Ollama, LM Studio</span>
            </div>
            <div className="more form">
              <div className="field">
                <label htmlFor="other-base">Base URL</label>
                <input
                  id="other-base"
                  className="inp mono"
                  placeholder="http://localhost:11434/v1"
                  value={baseDraft ?? settings.other.baseUrl}
                  onChange={(event) => setBaseDraft(event.target.value)}
                  onBlur={saveOtherDrafts}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      saveOtherDrafts();
                    }
                  }}
                />
              </div>
              <div className="row2">
                <KeyField
                  id="other-key"
                  provider="other"
                  hasKey={overview.keys.other}
                  placeholder="Optional"
                  onChanged={applyOverview}
                />
                <div className="field">
                  <label htmlFor="other-model">Model</label>
                  <input
                    id="other-model"
                    className="inp"
                    placeholder="qwen3:14b"
                    list="other-models"
                    value={modelDraft ?? settings.other.model}
                    onChange={(event) => setModelDraft(event.target.value)}
                    onBlur={saveOtherDrafts}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        saveOtherDrafts();
                      }
                    }}
                  />
                  <datalist id="other-models">
                    {otherList.map((model) => (
                      <option key={model.id} value={model.id} />
                    ))}
                  </datalist>
                </div>
              </div>
              <div className="ai-key-links">
                <button
                  type="button"
                  className="btn sm"
                  disabled={testBusy}
                  aria-busy={testBusy || undefined}
                  onClick={() => void testOther()}
                >
                  {testBusy ? <Spinner /> : null}
                  Test
                </button>
                {testResult ? <span className="tag ok">{testResult}</span> : null}
                {testError ? (
                  <span className="tag danger" role="alert">
                    {testError}
                  </span>
                ) : null}
                {modelErrors.other ? <span className="muted">{modelErrors.other}</span> : null}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="block">
        <h3>Run</h3>
        <div className="box choices">
          <div className={"choice" + (settings.runMode === "manual" ? " on" : "")}>
            <div className="choice-head">
              <input
                type="radio"
                name="ai-run"
                id="ai-run-manual"
                checked={settings.runMode === "manual"}
                onChange={() => patch({ runMode: "manual" as RunMode })}
              />
              <label htmlFor="ai-run-manual">
                <b>When I ask</b>
              </label>
              <span className="d">Saves your allowance</span>
            </div>
          </div>
          <div className={"choice" + (settings.runMode === "automatic" ? " on" : "")}>
            <div className="choice-head">
              <input
                type="radio"
                name="ai-run"
                id="ai-run-auto"
                checked={settings.runMode === "automatic"}
                onChange={() => patch({ runMode: "automatic" as RunMode })}
              />
              <label htmlFor="ai-run-auto">
                <b>Automatically</b>
              </label>
              <span className="d">Cached until the ticket changes</span>
            </div>
            {settings.runMode === "automatic" ? (
              <div className="more form">
                <div className="where-boxes">
                  <label>
                    <input
                      type="checkbox"
                      className="cb"
                      checked={settings.autoSummaries}
                      onChange={(event) => patch({ autoSummaries: event.target.checked })}
                    />
                    Summaries
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      className="cb"
                      checked={settings.autoSimilar}
                      onChange={(event) => patch({ autoSimilar: event.target.checked })}
                    />
                    Similar tickets
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      className="cb"
                      checked={settings.autoTimesheet}
                      onChange={(event) => patch({ autoTimesheet: event.target.checked })}
                    />
                    Timesheet
                  </label>
                </div>
                <div className="ai-two-col">
                  <div className="field">
                    <label htmlFor="ai-cap">Daily limit</label>
                    <select
                      id="ai-cap"
                      className="sel"
                      value={settings.dailyLimit}
                      onChange={(event) => patch({ dailyLimit: Number(event.target.value) || 40 })}
                    >
                      {dailyOptions.map((value) => (
                        <option key={value} value={value}>
                          {value}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="ai-age">Skip tickets idle for</label>
                    <select
                      id="ai-age"
                      className="sel"
                      value={settings.idleDays}
                      onChange={(event) => patch({ idleDays: Number(event.target.value) })}
                    >
                      {idleOptions.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <span className="muted ai-usage">
                  {overview.usageToday} of {settings.dailyLimit} used today
                </span>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <div className="block">
        <h3>Features</h3>
        <div className="box">
          <div className="opt">
            <div className="txt">
              <b>Summaries</b>
            </div>
            <select
              className="sel"
              aria-label="Show from"
              value={settings.summaryThreshold}
              onChange={(event) => patch({ summaryThreshold: Number(event.target.value) || 8 })}
            >
              {thresholdOptions.map((value) => (
                <option key={value} value={value}>
                  From {value} messages
                </option>
              ))}
            </select>
          </div>
          <div className="opt">
            <div className="txt">
              <b>Similar tickets</b>
            </div>
            <select
              className="sel"
              aria-label="Search in"
              value={settings.similarScope}
              onChange={(event) => patch({ similarScope: event.target.value as SimilarScope })}
            >
              <option value="sameSpace">Same Space</option>
              <option value="allSpaces">All Spaces</option>
            </select>
          </div>
          <div className="opt">
            <div className="txt">
              <b>“Like me” tone</b>
              <span>Learns from your last 3 replies</span>
            </div>
            <label className="sw">
              <input
                type="checkbox"
                checked={settings.likeMe}
                aria-label="Like me tone"
                onChange={(event) => patch({ likeMe: event.target.checked })}
              />
              <span />
            </label>
          </div>
          <div className="opt">
            <div className="txt">
              <b>Timesheet suggestions</b>
            </div>
            <label className="sw">
              <input
                type="checkbox"
                checked={settings.timesheetEnabled}
                aria-label="Timesheet suggestions"
                onChange={(event) => patch({ timesheetEnabled: event.target.checked })}
              />
              <span />
            </label>
          </div>
        </div>
      </div>

      <div className="block">
        <h3>Privacy</h3>
        <p>Hidden names become placeholders, then go back in the result.</p>
        <div className="box">
          <div className="opt">
            <div className="txt">
              <b>Hide client and Space names</b>
            </div>
            <label className="sw">
              <input
                type="checkbox"
                checked={settings.privacy.hideNames}
                aria-label="Hide client names"
                onChange={(event) => patch({ privacy: { ...settings.privacy, hideNames: event.target.checked } })}
              />
              <span />
            </label>
          </div>
          <div className="opt">
            <div className="txt">
              <b>Hide people’s names</b>
            </div>
            <label className="sw">
              <input
                type="checkbox"
                checked={settings.privacy.hidePeople}
                aria-label="Hide people"
                onChange={(event) => patch({ privacy: { ...settings.privacy, hidePeople: event.target.checked } })}
              />
              <span />
            </label>
          </div>
          <div className="opt">
            <div className="txt">
              <b>Hide emails and phone numbers</b>
            </div>
            <label className="sw">
              <input
                type="checkbox"
                checked={settings.privacy.hideContacts}
                aria-label="Hide contact details"
                onChange={(event) =>
                  patch({ privacy: { ...settings.privacy, hideContacts: event.target.checked } })
                }
              />
              <span />
            </label>
          </div>
          <div className="opt">
            <div className="txt">
              <b>Hide passwords, keys and tokens</b>
            </div>
            <label className="sw">
              <input
                type="checkbox"
                checked={settings.privacy.hideSecrets}
                aria-label="Hide secrets"
                onChange={(event) =>
                  patch({ privacy: { ...settings.privacy, hideSecrets: event.target.checked } })
                }
              />
              <span />
            </label>
          </div>
          <div className="opt">
            <div className="txt">
              <b>Show what was sent</b>
            </div>
            <label className="sw">
              <input
                type="checkbox"
                checked={settings.privacy.showSent}
                aria-label="Show what was sent"
                onChange={(event) =>
                  patch({ privacy: { ...settings.privacy, showSent: event.target.checked } })
                }
              />
              <span />
            </label>
          </div>
          <div className="opt">
            <div className="txt">
              <b>Keep results for</b>
            </div>
            <select
              className="sel"
              aria-label="Keep results for"
              value={settings.privacy.ttlDays}
              onChange={(event) =>
                patch({ privacy: { ...settings.privacy, ttlDays: Number(event.target.value) || 7 } })
              }
            >
              {ttlOptions.map((days) => (
                <option key={days} value={days}>
                  {days} {days === 1 ? "day" : "days"}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>

      <div className="block">
        <h3>Keep tickets from AI</h3>
        <p>
          Tickets that mention any of these are never sent to AI and never show up in its searches.
          You can still turn AI on for a single ticket from its sidebar.
        </p>
        <div className="box ai-words-box">
          <div className="words">
            {settings.sensitiveWords.map((word) => (
              <span className="word" key={word}>
                {word}
                <button type="button" title="Remove" aria-label={`Remove ${word}`} onClick={() => removeWord(word)}>
                  ×
                </button>
              </span>
            ))}
            <input
              className="inp"
              placeholder="Add"
              aria-label="Add a word"
              value={wordDraft}
              onChange={(event) => setWordDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  addWord();
                }
              }}
              onBlur={addWord}
            />
          </div>
        </div>
      </div>
    </>
  );
}
