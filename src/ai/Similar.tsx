import { useEffect, useRef, useState, type ReactNode } from "react";
import { commands, type SimilarTicketsResult } from "../bindings";
import { Icon, Spinner } from "../ui/Icon";
import { spaceStyle } from "../ui/colour";
import { useAiRun, useAiOverview, useTicketAiState } from "./request";
import { SentDialog } from "./SentDialog";

function HighlightedQuote({ text, highlights }: { text: string; highlights: string[] }) {
  const lower = text.toLowerCase();
  const ranges: { start: number; end: number }[] = [];
  for (const raw of highlights) {
    const needle = raw.trim().toLowerCase();
    if (needle === "") continue;
    let from = 0;
    while (from <= lower.length - needle.length) {
      const start = lower.indexOf(needle, from);
      if (start === -1) break;
      const end = start + needle.length;
      if (!ranges.some((range) => start < range.end && range.start < end)) {
        ranges.push({ start, end });
      }
      from = start + Math.max(1, needle.length);
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) parts.push(text.slice(cursor, range.start));
    parts.push(<mark key={range.start}>{text.slice(range.start, range.end)}</mark>);
    cursor = range.end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <blockquote>{parts}</blockquote>;
}

export function SimilarTickets({
  ticketKey,
  updated,
  messageCount,
  onOpenTicket,
}: {
  ticketKey: string;
  updated: number;
  messageCount: number;
  onOpenTicket?: (key: string) => void;
}) {
  const { overview } = useAiOverview();
  const { state: access } = useTicketAiState(ticketKey);
  const { busy, error, run, cancel, clear } = useAiRun<SimilarTicketsResult>();
  const [contextOpen, setContextOpen] = useState(false);
  const [context, setContext] = useState("");
  const [result, setResult] = useState<SimilarTicketsResult | null>(null);
  const [sentOpen, setSentOpen] = useState<string | null>(null);
  const attempted = useRef<string | null>(null);

  const settings = overview?.settings;
  const allowed = access?.allowed ?? false;
  const lockedReason = access?.reason ?? "AI is off for this ticket";
  const versionKey = `${ticketKey}:${updated}:${messageCount}`;

  const runSimilar = async (auto: boolean, extra = context): Promise<void> => {
    if (busy) return;
    if (!auto) setResult(null);
    const data = await run(
      "aiSimilar",
      (id) => [ticketKey, extra, id, auto],
      { stream: false },
    );
    if (data) {
      setResult(data);
    } else if (auto) {
      clear();
    }
  };

  useEffect(() => {
    if (!settings || !access) return;
    if (settings.runMode !== "automatic" || !settings.autoSimilar) return;
    if (!access.allowed) return;
    if (result || busy) return;
    if (attempted.current === versionKey) return;
    attempted.current = versionKey;
    void (async () => {
      const data = await run("aiSimilar", (id) => [ticketKey, "", id, true], { stream: false });
      if (data) setResult(data);
      else clear();
    })();
  }, [settings, access, result, busy, versionKey, ticketKey, run, clear]);

  if (!overview) return null;

  const openTicket = (key: string, url: string) => {
    if (onOpenTicket) onOpenTicket(key);
    else if (url) void commands.openExternal(url).catch(() => {});
  };

  return (
    <section className="ai-similar" aria-labelledby="ai-similar-title">
      <h2 id="ai-similar-title">Similar tickets</h2>
      <div className="ai-similar-head">
        <div className="split plain">
          <button
            type="button"
            className="btn sm"
            disabled={!allowed || busy}
            aria-busy={busy || undefined}
            title={allowed ? "Find similar tickets" : lockedReason}
            onClick={() => void runSimilar(false)}
          >
            {busy ? <Spinner steady /> : <Icon name="spark" />}
            Find similar
          </button>
          <button
            type="button"
            className="btn sm"
            aria-expanded={contextOpen}
            aria-label="Add context"
            title="Add context"
            disabled={!allowed}
            onClick={() => setContextOpen((open) => !open)}
          >
            <Icon name="down" />
          </button>
        </div>
        {busy ? (
          <button type="button" className="btn ghost sm" onClick={cancel}>
            Cancel
          </button>
        ) : null}
      </div>
      {contextOpen && allowed ? (
        <div className="ai-ctx">
          <input
            className="inp"
            placeholder="Where I suggested a restart"
            aria-label="Context"
            value={context}
            disabled={busy}
            onChange={(event) => setContext(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void runSimilar(false);
              }
            }}
          />
        </div>
      ) : null}
      {busy ? <p className="ai-live-small">Searching Jira and local comments...</p> : null}
      {error && !busy ? (
        <span className="tag danger ai-similar-error" role="alert">
          {error}
        </span>
      ) : null}
      {result ? (
        <>
          {result.matches.length === 0 ? (
            <p className="muted">No similar tickets found.</p>
          ) : (
            <ol className="ai-found">
              {result.matches.map((match) => (
                <li
                  key={match.key}
                  style={
                    match.spaceColour ? spaceStyle(match.spaceColour) : undefined
                  }
                >
                  <div className="top">
                    <button
                      type="button"
                      className="key"
                      title={match.summary}
                      onClick={() => openTicket(match.key, match.ticketUrl)}
                    >
                      {match.key}
                    </button>
                    <span className="ttl" title={match.summary}>
                      {match.summary}
                    </span>
                  </div>
                  <HighlightedQuote text={match.quote} highlights={match.highlights} />
                  <div className="src">
                    <span className={"tag" + (match.strength === "strong" ? " ok" : "")}>
                      {match.strength === "strong" ? "Strong match" : "Related"}
                    </span>
                    <span className="src-links">
                      {match.commentUrl ? (
                        <button
                          type="button"
                          onClick={() => {
                            void commands.openExternal(match.commentUrl ?? "").catch(() => {});
                          }}
                        >
                          Comment
                        </button>
                      ) : null}
                      <button type="button" onClick={() => openTicket(match.key, match.ticketUrl)}>
                        Ticket
                      </button>
                    </span>
                  </div>
                </li>
              ))}
            </ol>
          )}
          <p className="ai-scanned">
            <span>
              {result.ticketsScanned} {result.ticketsScanned === 1 ? "ticket" : "tickets"},{" "}
              {result.commentsScanned} {result.commentsScanned === 1 ? "comment" : "comments"}
            </span>
            <button type="button" className="linkbtn" onClick={() => void runSimilar(false)} disabled={busy}>
              Again
            </button>
            {result.cached ? <span className="tag">Cached</span> : null}
            {settings?.privacy.showSent ? (
              <button type="button" className="linkbtn" onClick={() => setSentOpen(result.sent)}>
                Show what was sent
              </button>
            ) : null}
          </p>
        </>
      ) : null}
      <SentDialog text={sentOpen} onClose={() => setSentOpen(null)} />
    </section>
  );
}
