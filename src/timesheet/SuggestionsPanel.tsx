import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import type {
  AiOverview,
  CachedTicket,
  ExternalItem,
  SpaceSummary,
  TempoWeek,
  TimesheetSuggestionCard,
  TimesheetSuggestionsInput,
  TimesheetSuggestionsResult,
  TimesheetTicketRef,
} from "../bindings";
import { Icon, Spinner } from "../ui/Icon";
import { spaceStyle } from "../ui/colour";
import {
  aiErrorText,
  callAi,
  isCancelled,
  newRequestId,
  useAiOverview,
} from "../ai/request";
import { formatDuration, spaceColourForKey } from "../tempo/format";
import { callCommand } from "./commands";
import {
  externalDurationSeconds,
  externalKindLabel,
  itemsForDay,
} from "./external";

export type SuggestionsPanelProps = {
  date: string;
  week: TempoWeek | null;
  calendarItems: ExternalItem[];
  githubItems: ExternalItem[];
  activityLoading: boolean;
  spaces: SpaceSummary[];
  onAdd: (card: TimesheetSuggestionCard) => void;
  onOpenSettings: () => void;
};

export function providerReady(overview: AiOverview): boolean {
  const settings = overview.settings;
  switch (settings.provider) {
    case "chatGpt":
      return overview.chatgpt.signedIn;
    case "openCodeGo":
      return overview.keys.opencodeGo;
    case "openCodeZen":
      return overview.keys.opencodeZen;
    case "other":
      return (
        overview.keys.other &&
        settings.other.baseUrl.trim() !== "" &&
        settings.other.model.trim() !== ""
      );
  }
}

async function buildInput(
  date: string,
  week: TempoWeek | null,
  calendarItems: ExternalItem[],
  githubItems: ExternalItem[],
): Promise<TimesheetSuggestionsInput> {
  const recent: TimesheetTicketRef[] = [];
  const seen = new Set<string>();
  const addTicket = (key: string | null | undefined, summary: string | null | undefined) => {
    const clean = key?.trim().toUpperCase();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    recent.push({ key: clean, summary: summary?.trim() || clean });
  };

  const day = week?.days.find((item) => item.date === date);
  for (const entry of day?.entries ?? []) {
    addTicket(entry.issueKey, entry.issueSummary || entry.description);
  }
  const cached = await callCommand<CachedTicket[]>("cachedTickets", "", 20);
  if (cached?.status === "ok") {
    for (const ticket of cached.data) addTicket(ticket.key, ticket.summary);
  }

  const calendar = itemsForDay(calendarItems, date).map((item) => ({
    label: item.title,
    detail: [item.location, item.calendar].filter(Boolean).join(", ") || null,
    seconds: externalDurationSeconds(item),
  }));
  const github = itemsForDay(githubItems, date).map((item) => ({
    label: `${item.repo ? `${item.repo} ` : ""}${item.title}`,
    detail: externalKindLabel(item.kind),
    seconds: null,
  }));

  return {
    day: date,
    tracked: [],
    calendar,
    github,
    recentTickets: recent,
  };
}

export function SuggestionsPanel({
  date,
  week,
  calendarItems,
  githubItems,
  activityLoading,
  spaces,
  onAdd,
  onOpenSettings,
}: SuggestionsPanelProps) {
  const { overview, loaded } = useAiOverview();
  const [cards, setCards] = useState<TimesheetSuggestionCard[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const activeRef = useRef<{ id: string; alive: boolean } | null>(null);
  const attemptedRef = useRef<string | null>(null);

  const settings = overview?.settings ?? null;
  const aiAvailable = Boolean(
    overview && settings && settings.timesheetEnabled && providerReady(overview),
  );
  const automatic = Boolean(
    settings && settings.runMode === "automatic" && settings.autoTimesheet,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const active = activeRef.current;
      activeRef.current = null;
      busyRef.current = false;
      attemptedRef.current = null;
      if (active) {
        active.alive = false;
        void callAi("aiCancel", active.id);
      }
    };
  }, []);

  const request = useCallback(
    async (auto: boolean) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      setError(null);
      const id = newRequestId("timesheet");
      const active = { id, alive: true };
      activeRef.current = active;
      try {
        const input = await buildInput(date, week, calendarItems, githubItems);
        if (!active.alive || activeRef.current !== active) return;
        const result = await callAi<TimesheetSuggestionsResult>(
          "aiTimesheetSuggestions",
          input,
          id,
          auto,
        );
        if (!active.alive || activeRef.current !== active) return;
        activeRef.current = null;
        busyRef.current = false;
        if (!mountedRef.current) return;
        setBusy(false);
        if (!result) {
          if (!auto) setError("AI isn't available in this build.");
          return;
        }
        if (result.status === "ok") {
          setCards(result.data.cards);
          setError(null);
        } else if (!isCancelled(result.error) && !auto) {
          setError(aiErrorText(result.error));
        }
      } catch (reason: unknown) {
        if (activeRef.current === active) activeRef.current = null;
        if (!mountedRef.current) return;
        busyRef.current = false;
        setBusy(false);
        if (!auto) {
          setError(
            reason instanceof Error && reason.message !== ""
              ? reason.message
              : "Something went wrong",
          );
        }
      }
    },
    [date, week, calendarItems, githubItems],
  );

  const activityKey = useMemo(
    () =>
      `${date}:${calendarItems.map((item) => item.id).join(",")}:${githubItems
        .map((item) => item.id)
        .join(",")}`,
    [date, calendarItems, githubItems],
  );

  useEffect(() => {
    if (!loaded || !overview || !aiAvailable || !automatic) return;
    if (activityLoading || busyRef.current) return;
    if (attemptedRef.current === activityKey) return;
    attemptedRef.current = activityKey;
    void request(true);
  }, [loaded, overview, aiAvailable, automatic, activityLoading, activityKey, request]);

  const suggest = () => {
    attemptedRef.current = activityKey;
    void request(false);
  };

  const dismiss = (index: number) => {
    setCards((current) => (current ? current.filter((_, itemIndex) => itemIndex !== index) : current));
  };

  const heading = (
    <div className="ts-sugg-h">
      <Icon name="spark" />
      <h2 id="ts-sugg-title">Suggestions</h2>
    </div>
  );

  if (!loaded) {
    return (
      <aside className="ts-sugg" aria-labelledby="ts-sugg-title" aria-busy="true">
        {heading}
      </aside>
    );
  }

  if (!overview || !settings) {
    return (
      <aside className="ts-sugg" aria-labelledby="ts-sugg-title">
        {heading}
        <p className="ts-sugg-quiet">
          AI isn't set up in{" "}
          <button type="button" className="linkbtn" onClick={onOpenSettings}>
            Settings › AI
          </button>
        </p>
      </aside>
    );
  }

  if (!settings.timesheetEnabled) {
    return (
      <aside className="ts-sugg" aria-labelledby="ts-sugg-title">
        {heading}
        <p className="ts-sugg-quiet">
          Timesheet suggestions are off in{" "}
          <button type="button" className="linkbtn" onClick={onOpenSettings}>
            Settings › AI
          </button>
        </p>
      </aside>
    );
  }

  if (!providerReady(overview)) {
    return (
      <aside className="ts-sugg" aria-labelledby="ts-sugg-title">
        {heading}
        <p className="ts-sugg-quiet">
          AI isn't set up in{" "}
          <button type="button" className="linkbtn" onClick={onOpenSettings}>
            Settings › AI
          </button>
        </p>
      </aside>
    );
  }

  return (
    <aside
      className="ts-sugg"
      aria-labelledby="ts-sugg-title"
      aria-busy={busy || undefined}
    >
      <div className="ts-sugg-h">
        <Icon name="spark" />
        <h2 id="ts-sugg-title">Suggestions</h2>
        <span className="spacer" />
        <button
          type="button"
          className="btn sm ts-sugg-btn"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={suggest}
        >
          {busy ? <Spinner /> : <Icon name="spark" />}
          {cards !== null ? "Redo" : "Suggest"}
        </button>
      </div>
      {error ? (
        <div className="ts-sugg-msg">
          <span className="tag danger" role="alert">
            {error}
          </span>
        </div>
      ) : null}
      {cards !== null && cards.length === 0 ? (
        <p className="ts-sugg-quiet">No suggestions for this day</p>
      ) : null}
      {cards !== null && cards.length > 0 ? (
        <ol className="ts-sugg-list" aria-label="Suggested time entries">
          {cards.map((card, index) => {
            const colour = spaceColourForKey(card.ticketKey, spaces);
            const summary = card.ticketSummary?.trim() ?? "";
            return (
              <li
                key={`${card.ticketKey}-${card.durationSeconds}-${card.description}-${index}`}
                className="ts-sugg-card"
              >
                <div className="ts-sugg-top">
                  <span
                    className="key"
                    style={colour ? spaceStyle(colour) : ({ "--c": "var(--text-3)" } as CSSProperties)}
                  >
                    {card.ticketKey}
                  </span>
                  {summary ? (
                    <span className="ts-sugg-summary" title={summary}>
                      {summary}
                    </span>
                  ) : null}
                  <span className="ts-sugg-dur">{formatDuration(card.durationSeconds)}</span>
                </div>
                <p className="ts-sugg-desc" title={card.description}>
                  {card.description}
                </p>
                <div className="ts-sugg-actions">
                  <button type="button" className="btn sm" onClick={() => onAdd(card)}>
                    Add
                  </button>
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={() => dismiss(index)}
                  >
                    Dismiss
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      ) : null}
    </aside>
  );
}
