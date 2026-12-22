import { useEffect, useState } from "react";
import type { SummaryContent, ThreadSummaryResult } from "../bindings";
import { Icon, Spinner } from "../ui/Icon";
import { ageText } from "./format";
import {
  aiErrorText,
  callAi,
  isCancelled,
  listenAiStream,
  newRequestId,
  useAiOverview,
  useTicketAiState,
} from "./request";
import { SentDialog } from "./SentDialog";
import { parseStreamingSummary } from "./summaryParse";
import { createStore, useStore, type Store } from "./store";

type SummaryState = {
  busy: boolean;
  live: string;
  error: string | null;
  result: ThreadSummaryResult | null;
  show: boolean;
  autoAttempt: string | null;
};

type Active = {
  id: string;
  unlisten: (() => void) | null;
  alive: boolean;
  /** Text received since the last frame. */
  pending: string;
  frame: number | null;
};

const stores = new Map<string, Store<SummaryState>>();
const active = new Map<string, Active>();

function storeFor(ticketKey: string): Store<SummaryState> {
  let store = stores.get(ticketKey);
  if (!store) {
    store = createStore<SummaryState>({
      busy: false,
      live: "",
      error: null,
      result: null,
      show: false,
      autoAttempt: null,
    });
    stores.set(ticketKey, store);
  }
  return store;
}

/** Stops an entry's pending frame; its buffered text is dropped. */
function stopFrames(entry: Active): void {
  if (entry.frame !== null) window.cancelAnimationFrame(entry.frame);
  entry.frame = null;
  entry.pending = "";
}

/** `fresh` (Redo) asks for a new summary instead of the cached one. */
export async function runSummary(ticketKey: string, auto: boolean, fresh = false): Promise<void> {
  const store = storeFor(ticketKey);
  if (store.get().busy) return;
  const id = newRequestId("summary");
  const entry: Active = { id, unlisten: null, alive: true, pending: "", frame: null };
  active.set(ticketKey, entry);
  store.set({ busy: true, live: "", error: null, result: null, show: true });
  // Providers stream many tiny pieces; showing them once per frame keeps the
  // page (and the button's spinner) smooth.
  const flush = () => {
    entry.frame = null;
    if (!entry.alive || active.get(ticketKey) !== entry || entry.pending === "") return;
    const text = entry.pending;
    entry.pending = "";
    store.set((current) => ({ ...current, live: current.live + text }));
  };
  entry.unlisten = await listenAiStream(id, (delta) => {
    if (!entry.alive || active.get(ticketKey) !== entry) return;
    entry.pending += delta;
    if (entry.frame === null) entry.frame = window.requestAnimationFrame(flush);
  });
  if (!entry.alive) {
    entry.unlisten?.();
    return;
  }
  const result = await callAi<ThreadSummaryResult>("aiSummarize", ticketKey, id, auto, fresh);
  entry.unlisten?.();
  entry.unlisten = null;
  stopFrames(entry);
  if (!entry.alive || active.get(ticketKey) !== entry) return;
  active.delete(ticketKey);
  if (!result) {
    store.set({ busy: false, live: "", show: false });
    return;
  }
  if (result.status === "ok") {
    store.set({ busy: false, live: "", result: result.data, error: null, show: true });
    return;
  }
  if (isCancelled(result.error)) {
    store.set({ busy: false, live: "", show: false });
    return;
  }
  if (auto) {
    store.set({ busy: false, live: "", show: false });
  } else {
    store.set({ busy: false, live: "", error: aiErrorText(result.error), show: true });
  }
}

export function cancelSummary(ticketKey: string): void {
  const entry = active.get(ticketKey);
  if (!entry) return;
  entry.alive = false;
  entry.unlisten?.();
  stopFrames(entry);
  active.delete(ticketKey);
  void callAi("aiCancel", entry.id);
  storeFor(ticketKey).set({ busy: false, live: "", error: null, show: false });
}

export function disposeSummary(ticketKey: string): void {
  const entry = active.get(ticketKey);
  if (entry) {
    entry.alive = false;
    entry.unlisten?.();
    stopFrames(entry);
    active.delete(ticketKey);
    void callAi("aiCancel", entry.id);
  }
  stores.delete(ticketKey);
}

export function SummaryButton({
  ticketKey,
  updated,
  messageCount,
}: {
  ticketKey: string;
  updated: number;
  messageCount: number;
}) {
  const { overview } = useAiOverview();
  const { state: access } = useTicketAiState(ticketKey);
  const store = storeFor(ticketKey);
  const state = useStore(store);

  const settings = overview?.settings;
  const threshold = settings?.summaryThreshold ?? 8;
  const allowed = access?.allowed ?? false;
  const lockedReason = access?.reason ?? "AI is off for this ticket";
  const versionKey = `${ticketKey}:${updated}:${messageCount}`;

  useEffect(() => {
    if (!settings || !access) return;
    if (settings.runMode !== "automatic" || !settings.autoSummaries) return;
    if (!access.allowed || messageCount < threshold) return;
    if (state.busy || state.result || state.error) return;
    if (state.autoAttempt === versionKey) return;
    store.set({ autoAttempt: versionKey });
    void runSummary(ticketKey, true);
  }, [
    settings,
    access,
    threshold,
    messageCount,
    versionKey,
    state.busy,
    state.result,
    state.error,
    state.autoAttempt,
    store,
    ticketKey,
  ]);

  if (!overview || messageCount < threshold) return null;
  if (state.result && state.show && !state.busy) return null;

  return (
    <button
      type="button"
      className="btn ghost sm ai-summary-btn"
      disabled={!allowed || state.busy}
      aria-busy={state.busy || undefined}
      title={allowed ? "Summarise this thread" : lockedReason}
      onClick={() => {
        store.set({ autoAttempt: versionKey });
        void runSummary(ticketKey, false);
      }}
    >
      {state.busy ? <Spinner steady /> : <Icon name="spark" />}
      Summarise
    </button>
  );
}

export function SummaryPanel({ ticketKey, clientName }: { ticketKey: string; clientName: string }) {
  const { overview } = useAiOverview();
  const store = storeFor(ticketKey);
  const state = useStore(store);
  const [sentOpen, setSentOpen] = useState<string | null>(null);

  useEffect(() => {
    return () => disposeSummary(ticketKey);
  }, [ticketKey]);

  if (!overview || !state.show) return null;
  if (!state.busy && !state.error && !state.result) return null;

  const settings = overview.settings;
  const content: SummaryContent | null = state.busy
    ? (parseStreamingSummary(state.live) ?? { happened: [], actions: [] })
    : (state.result?.content ?? null);
  const visible = state.show && (state.busy || state.error !== null || state.result !== null);
  if (!visible) return null;

  return (
    <>
      <section className="ai-summary" aria-labelledby="ai-summary-title">
        <div className="ai-summary-h">
          <Icon name="spark" />
          <h2 id="ai-summary-title">Summary</h2>
          {state.result?.cached ? <span className="tag ai-cached">Cached</span> : null}
          {state.result ? <span className="muted">{ageText(state.result.generatedAt)}</span> : null}
          <span className="spacer" />
          {state.result && settings.privacy.showSent ? (
            <button type="button" className="linkbtn" onClick={() => setSentOpen(state.result?.sent ?? null)}>
              Show what was sent
            </button>
          ) : null}
          {state.busy ? (
            <button type="button" className="btn ghost sm" onClick={() => cancelSummary(ticketKey)}>
              Cancel
            </button>
          ) : (
            <button type="button" className="btn ghost sm" onClick={() => void runSummary(ticketKey, false, true)}>
              Redo
            </button>
          )}
          <button
            type="button"
            className="btn ghost icon sm"
            title="Close"
            aria-label="Close summary"
            onClick={() => {
              if (state.busy) cancelSummary(ticketKey);
              else store.set({ show: false, error: null });
            }}
          >
            <Icon name="x" />
          </button>
        </div>
        {state.error && !state.busy ? (
          <span className="tag danger" role="alert">
            {state.error}
          </span>
        ) : content ? (
          // The same layout while streaming and when finished, so nothing
          // jumps when the summary completes.
          <div className="ai-summary-cols" aria-busy={state.busy || undefined}>
            <div>
              <h3>What’s happened</h3>
              {content.happened.length === 0 ? (
                <p className="muted ai-live">Reading the thread...</p>
              ) : (
                <ul>
                  {content.happened.map((item, index) => (
                    <li key={index}>{item}</li>
                  ))}
                </ul>
              )}
            </div>
            <div>
              <h3>Open actions</h3>
              {content.actions.length === 0 ? (
                state.busy ? null : <p className="muted ai-live">No open actions</p>
              ) : (
                <ul>
                  {content.actions.map((action, index) => (
                    <li key={index}>
                      <span className={"who " + (action.side === "us" ? "us" : "them")}>
                        {action.side === "us" ? "Us" : clientName || "Client"}
                      </span>
                      {action.text}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        ) : null}
      </section>
      <SentDialog text={sentOpen} onClose={() => setSentOpen(null)} />
    </>
  );
}
