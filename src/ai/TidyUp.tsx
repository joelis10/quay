import { useEffect, useRef, useState } from "react";
import type { TidyTone, TidyUpResult } from "../bindings";
import { Icon, Spinner } from "../ui/Icon";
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
import { createStore, useStore, type Store } from "./store";

type TidyState = {
  busy: boolean;
  live: string;
  error: string | null;
  result: TidyUpResult | null;
  tones: TidyTone[] | null;
  tone: TidyTone | null;
  show: boolean;
  draft: string;
};

type Active = { id: string; unlisten: (() => void) | null; alive: boolean };

const stores = new Map<string, Store<TidyState>>();
const active = new Map<string, Active>();

const TONE_LABELS: Record<TidyTone, string> = {
  likeMe: "Like me",
  friendly: "Friendly",
  formal: "Formal",
  brief: "Brief",
};

function storeFor(ticketKey: string): Store<TidyState> {
  let store = stores.get(ticketKey);
  if (!store) {
    store = createStore<TidyState>({
      busy: false,
      live: "",
      error: null,
      result: null,
      tones: null,
      tone: null,
      show: false,
      draft: "",
    });
    stores.set(ticketKey, store);
  }
  return store;
}

function cancelActive(ticketKey: string): Active | null {
  const entry = active.get(ticketKey);
  if (!entry) return null;
  entry.alive = false;
  entry.unlisten?.();
  entry.unlisten = null;
  active.delete(ticketKey);
  void callAi("aiCancel", entry.id);
  return entry;
}

async function runTone(ticketKey: string, tone: TidyTone): Promise<void> {
  const store = storeFor(ticketKey);
  cancelActive(ticketKey);
  const id = newRequestId("tidy");
  const entry: Active = { id, unlisten: null, alive: true };
  active.set(ticketKey, entry);
  const draft = store.get().draft;
  store.set({ busy: true, live: "", error: null, result: null, tone, show: true });
  entry.unlisten = await listenAiStream(id, (delta) => {
    if (!entry.alive || active.get(ticketKey) !== entry) return;
    store.set((current) => ({ ...current, live: current.live + delta }));
  });
  if (!entry.alive) {
    entry.unlisten?.();
    return;
  }
  const result = await callAi<TidyUpResult>("aiTidy", ticketKey, draft, tone, id);
  entry.unlisten?.();
  entry.unlisten = null;
  if (!entry.alive || active.get(ticketKey) !== entry) return;
  active.delete(ticketKey);
  if (!result) {
    store.set({ busy: false, live: "", show: false });
    return;
  }
  if (result.status === "ok") {
    store.set({ busy: false, live: "", result: result.data, error: null, show: true });
  } else if (isCancelled(result.error)) {
    store.set({ busy: false, live: "", show: false });
  } else {
    store.set({ busy: false, live: "", error: aiErrorText(result.error), show: true });
  }
}

export async function startTidy(ticketKey: string): Promise<void> {
  const store = storeFor(ticketKey);
  if (store.get().busy) return;
  const draft = store.get().draft;
  if (draft.trim() === "") return;
  store.set({ busy: true, live: "", error: null, result: null, show: true });
  let tones = store.get().tones;
  if (!tones) {
    const result = await callAi<TidyTone[]>("aiTidyTones", ticketKey);
    if (!store.get().busy) return;
    if (!result) {
      store.set({ busy: false, show: false });
      return;
    }
    if (result.status === "error") {
      store.set({ busy: false, error: aiErrorText(result.error), show: true });
      return;
    }
    tones = result.data.length > 0 ? result.data : ["friendly"];
    store.set({ tones });
  }
  const preferred = store.get().tone;
  const tone = preferred && tones.includes(preferred) ? preferred : (tones[0] ?? "friendly");
  await runTone(ticketKey, tone);
}

export function chooseTone(ticketKey: string, tone: TidyTone): void {
  void runTone(ticketKey, tone);
}

export function cancelTidy(ticketKey: string): void {
  cancelActive(ticketKey);
  storeFor(ticketKey).set({ busy: false, live: "", error: null, show: false });
}

export function disposeTidy(ticketKey: string): void {
  cancelActive(ticketKey);
  stores.delete(ticketKey);
}

export function TidyButton({ ticketKey, draft }: { ticketKey: string; draft: string }) {
  const { overview } = useAiOverview();
  const { state: access } = useTicketAiState(ticketKey);
  const store = storeFor(ticketKey);
  const state = useStore(store);
  const likeMeRef = useRef<boolean | undefined>(overview?.settings.likeMe);

  useEffect(() => {
    if (store.get().draft !== draft) store.set({ draft });
  }, [draft, store]);

  useEffect(() => {
    if (!overview) return;
    if (likeMeRef.current !== overview.settings.likeMe) {
      likeMeRef.current = overview.settings.likeMe;
      store.set({ tones: null });
    }
  }, [overview, store]);

  if (!overview) return null;
  const allowed = access?.allowed ?? false;
  const lockedReason = access?.reason ?? "AI is off for this ticket";
  const disabled = !allowed || state.busy || draft.trim() === "";

  return (
    <button
      type="button"
      className="btn sm ai-tidy-btn"
      disabled={disabled}
      aria-busy={state.busy || undefined}
      aria-label="Tidy up"
      title={allowed ? "Tidy up this draft" : lockedReason}
      onClick={() => void startTidy(ticketKey)}
    >
      {state.busy ? <Spinner steady /> : <Icon name="spark" />}
      <span className="ai-tidy-label">Tidy up</span>
    </button>
  );
}

export function TidyPanel({
  ticketKey,
  onReplace,
}: {
  ticketKey: string;
  onReplace: (next: string) => void;
}) {
  const { overview } = useAiOverview();
  const store = storeFor(ticketKey);
  const state = useStore(store);
  const [sentOpen, setSentOpen] = useState<string | null>(null);

  useEffect(() => {
    return () => disposeTidy(ticketKey);
  }, [ticketKey]);

  if (!overview || !state.show) return null;
  if (!state.busy && !state.error && !state.result) return null;

  const settings = overview.settings;
  return (
    <>
      <div className="tidy ai-tidy" aria-label="Tidy up">
        <div className="tidy-h">
          <Icon name="spark" />
          {state.tones ? (
            <div className="seg" role="group" aria-label="Tone">
              {state.tones.map((tone) => (
                <button
                  key={tone}
                  type="button"
                  aria-pressed={state.tone === tone}
                  title={tone === "likeMe" ? "Based on your last 3 replies" : undefined}
                  onClick={() => chooseTone(ticketKey, tone)}
                >
                  {TONE_LABELS[tone]}
                </button>
              ))}
            </div>
          ) : (
            <div className="seg ai-seg-loading" aria-hidden="true" />
          )}
          {state.result?.cached ? <span className="tag ai-cached">Cached</span> : null}
          <span className="spacer" />
          {state.result && settings.privacy.showSent ? (
            <button type="button" className="linkbtn" onClick={() => setSentOpen(state.result?.sent ?? null)}>
              What was sent
            </button>
          ) : null}
        </div>
        {state.busy ? (
          <>
            <p className="tidy-text">{state.live || "Tidying your draft..."}</p>
            <div className="tidy-actions">
              <button type="button" className="btn sm" onClick={() => cancelTidy(ticketKey)}>
                Cancel
              </button>
            </div>
          </>
        ) : state.error ? (
          <span className="tag danger" role="alert">
            {state.error}
          </span>
        ) : state.result ? (
          <>
            <p className="tidy-text">{state.result.text}</p>
            <div className="tidy-actions">
              <button
                type="button"
                className="btn primary sm"
                onClick={() => {
                  if (state.result) onReplace(state.result.text);
                  store.set({ show: false });
                }}
              >
                Replace
              </button>
              <button type="button" className="btn sm" onClick={() => store.set({ show: false })}>
                Keep mine
              </button>
            </div>
          </>
        ) : null}
      </div>
      <SentDialog text={sentOpen} onClose={() => setSentOpen(null)} />
    </>
  );
}
