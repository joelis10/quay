import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { commands, type CommandError } from "../bindings";
import { errorText } from "../data/hooks";
import { Icon, Spinner } from "../ui/Icon";
import { buildSiteUrl, convertSite, extractSubdomain, type SiteMode } from "./site";

function toCommandError(e: unknown): CommandError {
  if (e && typeof e === "object" && "kind" in e) return e as CommandError;
  return { kind: "network", message: e instanceof Error ? e.message : "" };
}

export function ConnectScreen({ onConnected }: { onConnected: () => void }) {
  const [mode, setMode] = useState<SiteMode>("atlassian");
  const [site, setSite] = useState("");
  const [email, setEmail] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const liveRef = useRef(true);

  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);

  const submit = async () => {
    if (busyRef.current) return;
    const url = buildSiteUrl(mode, site);
    if (url === "") return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await commands.connectJira(url, email, token).catch((e: unknown) => ({
        status: "error" as const,
        error: toCommandError(e),
      }));
      if (!liveRef.current) return;
      if (result.status === "ok") {
        onConnected();
        return;
      }
      busyRef.current = false;
      setBusy(false);
      setError(errorText(result.error));
    } catch (e) {
      if (!liveRef.current) return;
      busyRef.current = false;
      setBusy(false);
      setError(errorText(toCommandError(e)));
    }
  };

  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void submit();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
      e.preventDefault();
      void submit();
    }
  };

  return (
    <div className="app connect-app">
      <div className="connect-drag" data-tauri-drag-region />
      <main className="connect-main">
        <form className="box connect-card" onSubmit={onSubmit} onKeyDown={onKeyDown}>
          <h1>Connect Jira</h1>
          <div className="field">
            <label htmlFor="connect-site">Site</label>
            <div className="site-group">
              <input
                id="connect-site"
                className="inp"
                value={site}
                placeholder={mode === "atlassian" ? "your-company" : "https://jira.example.com"}
                disabled={busy}
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                inputMode={mode === "custom" ? "url" : undefined}
                onChange={(e) =>
                  setSite(mode === "atlassian" ? extractSubdomain(e.target.value) : e.target.value)
                }
              />
              <select
                className="inp"
                aria-label="Site domain"
                value={mode}
                disabled={busy}
                onChange={(e) => {
                  const next = e.target.value as SiteMode;
                  setMode(next);
                  setSite(convertSite(site, next));
                }}
              >
                <option value="atlassian">.atlassian.net</option>
                <option value="custom">Custom URL</option>
              </select>
            </div>
          </div>
          <div className="field">
            <label htmlFor="connect-email">Email</label>
            <input
              id="connect-email"
              className="inp"
              type="email"
              value={email}
              placeholder="you@company.com"
              disabled={busy}
              autoComplete="username"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="connect-token">API token</label>
            <input
              id="connect-token"
              className="inp mono"
              type="password"
              value={token}
              disabled={busy}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setToken(e.target.value)}
            />
            <span className="mono muted connect-hint">id.atlassian.com › Security › API tokens</span>
          </div>
          <button
            type="submit"
            className="btn primary connect-submit"
            disabled={busy || buildSiteUrl(mode, site) === ""}
            aria-busy={busy}
          >
            <span className="connect-ico">{busy ? <Spinner /> : <Icon name="right" />}</span>
            Connect
          </button>
          <div className="connect-error" aria-live="polite">
            {error ? <span className="tag danger">{error}</span> : null}
          </div>
        </form>
      </main>
    </div>
  );
}
