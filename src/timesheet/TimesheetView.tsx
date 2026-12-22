import {
  useMemo,
  useState,
  type CSSProperties,
  type MouseEvent,
} from "react";
import {
  commands,
  TEMPO_DAILY_TARGET_DEFAULT,
  type ExternalItem,
  type SpaceSummary,
  type TempoEntry,
  type TimesheetSuggestionCard,
  type TrackingStatus,
} from "../bindings";
import { useUiState } from "../data/hooks";
import { settingsId } from "../settings/sections";
import { PageHeader } from "../shell/AppShell";
import { useOptionalToast } from "../shell/Toast";
import { Icon, Spinner } from "../ui/Icon";
import { spaceStyle } from "../ui/colour";
import { formatDuration, formatTimeRange, spaceColourForKey } from "../tempo/format";
import { formatClock } from "../ticket/tempo/schedule";
import {
  addDays,
  formatDay,
  formatLongDay,
  formatWeekRange,
  WEEKDAY_LONG,
  weekDates,
  weekStart,
  weekdayIndex,
} from "./date";
import {
  computeHourRange,
  HOUR_PX,
  layoutDayEntries,
  roundToQuarter,
} from "./layout";
import {
  externalDurationSeconds,
  externalEndMinutes,
  externalKindLabel,
  externalStartMinutes,
  itemsForDay,
  jiraKeyInItem,
  groupLines,
  layoutExternalItems,
  repoLabels,
  spanOfGroup,
  visibleGroupItems,
  visibleGroupLines,
  titleWithoutKey,
} from "./external";
import {
  activityBlockStartMinutes,
  activityBlockTooltip,
  activityDayBounds,
  activityGroupDurationSeconds,
  activityHourExtras,
  layoutActivityBlocks,
  mergeActivitySpans,
  type ActivityBlock,
  type ActivityDayBounds,
} from "./activity";
import { useExpandedGroup } from "./useExpandedGroup";
import { callCommand } from "./commands";
import { LogTimeDialog } from "./LogTimeDialog";
import { SuggestionsPanel } from "./SuggestionsPanel";
import { useIntegrationLane, useSpaceSummaries } from "./useIntegrationLane";
import { useActivityDay, useTrackingSettings, useTrackingStatus } from "./useActivity";
import {
  DEFAULT_ROUNDING,
  DEFAULT_WORKING_DAYS,
  isWorkingDay,
  normaliseRounding,
  normaliseWorkingDays,
  ROUNDING_KEY,
  WORKING_DAYS_KEY,
} from "./settings";
import { useNow } from "./useNow";
import { useTimesheetWeek } from "./useTimesheetWeek";
import "../styles/timesheet.css";

export type TimesheetViewProps = {
  onOpenItem: (id: string) => void;
  onOpenSettings: () => void;
  onOpenAccounts?: () => void;
};

type DialogState = {
  date: string;
  startMinutes?: number;
  ticket?: string;
  durationSeconds?: number;
  description?: string;
};

function sortedEntries(entries: TempoEntry[]): TempoEntry[] {
  return [...entries].sort(
    (a, b) => a.started - b.started || a.tempoId.localeCompare(b.tempoId),
  );
}

function barPercent(logged: number, target: number): number {
  if (!(target > 0)) return 0;
  return Math.round(Math.max(0, Math.min(100, (logged / target) * 100)) * 10) / 10;
}

function entryKey(entry: TempoEntry): string {
  return entry.issueKey?.trim() || entry.issueId;
}

function entryColour(entry: TempoEntry): string {
  return entry.spaceColour || "var(--text-3)";
}

function EntryKey({
  entry,
  onOpenItem,
}: {
  entry: TempoEntry;
  onOpenItem: (id: string) => void;
}) {
  const key = entry.issueKey?.trim();
  if (!key) return <span className="key ts-ev-key">{entry.issueId}</span>;
  return (
    <button
      type="button"
      className="key ts-ev-key"
      title={`Open ${key}`}
      onClick={(event) => {
        event.stopPropagation();
        onOpenItem(`ticket:${key}`);
      }}
    >
      {key}
    </button>
  );
}

function DayEvent({
  entry,
  style,
  tiny,
  onOpenItem,
}: {
  entry: TempoEntry;
  style: CSSProperties;
  tiny: boolean;
  onOpenItem: (id: string) => void;
}) {
  const summary = entry.issueSummary?.trim() ?? "";
  const description = entry.description.trim();
  const headline = summary || description;
  const showDescription = summary !== "" && description !== "" && description !== summary;
  const tooltip = [
    entryKey(entry),
    summary,
    description,
    `${formatTimeRange(entry.started, entry.durationSeconds)} ${formatDuration(entry.durationSeconds)}`,
  ]
    .filter((part) => part !== "")
    .join("\n");
  return (
    <article
      className={"ts-ev logged" + (tiny ? " tiny" : "")}
      style={{ ...style, ...spaceStyle(entryColour(entry)) } as CSSProperties}
      title={tooltip}
      onClick={(event) => event.stopPropagation()}
    >
      {tiny ? (
        <div className="ts-ev-head">
          <EntryKey entry={entry} onOpenItem={onOpenItem} />
          <span className="ts-ev-summary">{headline}</span>
          <span className="ts-ev-dur">{formatDuration(entry.durationSeconds)}</span>
        </div>
      ) : (
        <>
          <div className="ts-ev-head">
            <EntryKey entry={entry} onOpenItem={onOpenItem} />
            <span className="ts-ev-dur">{formatDuration(entry.durationSeconds)}</span>
          </div>
          <div className="ts-ev-summary">{headline}</div>
          {showDescription ? <div className="ts-ev-desc">{description}</div> : null}
        </>
      )}
    </article>
  );
}

function openExternalUrl(url: string): void {
  if (url === "") return;
  const fn = (commands as unknown as { openExternal?: (value: string) => Promise<unknown> }).openExternal;
  if (typeof fn !== "function") return;
  void fn.call(commands, url).catch(() => {});
}

function externalTooltip(item: ExternalItem): string {
  const start = externalStartMinutes(item);
  const end = externalEndMinutes(item);
  const range =
    item.end != null && item.end > item.at && !item.allDay
      ? `${formatClock(Math.round(start))}-${formatClock(Math.round(end))}`
      : formatClock(Math.round(start));
  return [
    item.source === "calendar" ? "Calendar" : `GitHub ${externalKindLabel(item.kind)}`,
    item.repo ?? "",
    item.title,
    item.detail ?? "",
    [item.location, item.calendar].filter(Boolean).join(", "),
    range,
  ]
    .filter((part) => part !== "")
    .join("\n");
}

/** A run of close commits or pull requests, one line each. */
function GitHubGroupCard({
  items,
  rows,
  style,
  spaces,
  onOpenLog,
  onOpenExternal,
}: {
  items: ExternalItem[];
  rows: number;
  style: CSSProperties;
  spaces: SpaceSummary[];
  onOpenLog: (item: ExternalItem) => void;
  onOpenExternal: (url: string) => void;
}) {
  const { expanded, setExpanded, cardRef } = useExpandedGroup();
  const repos = [...new Set(items.map((item) => item.repo ?? "GitHub"))];
  const allCommits = items.every((item) => item.kind === "commit");
  const count = `${items.length} ${allCommits ? "commits" : "items"}`;
  const lines = groupLines(items);
  const labels = repoLabels(items);
  const { shown, hidden } = expanded ? { shown: lines, hidden: 0 } : visibleGroupLines(lines, rows);
  const first = items[0];
  const last = items[items.length - 1];
  const span =
    first && last
      ? `${formatClock(externalStartMinutes(first))}-${formatClock(externalStartMinutes(last))}`
      : "";
  return (
    <div
      ref={cardRef}
      className={"ts-ext github group" + (expanded ? " expanded" : "")}
      style={expanded ? { ...style, height: "auto", minHeight: style.height, left: 0, width: "100%" } : style}
    >
      <button
        type="button"
        className="ts-ext-group-head"
        title={`Log time for these ${count}, ${span}`}
        onClick={(event) => {
          event.stopPropagation();
          onOpenLog(spanOfGroup(items));
        }}
      >
        <Icon name="git" />
        <span className="ts-ext-repo">{repos.length === 1 ? repos[0] : `${repos.length} repositories`}</span>
        <span className="ts-ext-kind">{count}</span>
      </button>
      <ul className="ts-ext-rows">
        {shown.map((line) => {
          if (line.kind === "repo") {
            return (
              <li key={`repo-${line.repo}`} className="ts-ext-repo-line" title={line.repo}>
                <span className="ts-ext-repo">{labels.get(line.repo) ?? line.repo}</span>
              </li>
            );
          }
          const item = line.item;
          const keyText = jiraKeyInItem(item);
          const colour = spaceColourForKey(keyText, spaces);
          return (
            <li key={item.id} className={repos.length > 1 ? "nested" : undefined}>
              <button
                type="button"
                className="ts-ext-row"
                title={externalTooltip(item)}
                onClick={(event) => {
                  event.stopPropagation();
                  onOpenLog(item);
                }}
              >
                <span className="ts-ext-time">{formatClock(externalStartMinutes(item))}</span>
                {keyText ? (
                  <span className="key ts-ext-key" style={colour ? spaceStyle(colour) : undefined}>
                    {keyText}
                  </span>
                ) : null}
                <span className="ts-ext-title">{titleWithoutKey(item.title, keyText)}</span>
                {item.kind !== "commit" ? (
                  <span className="ts-ext-kind">{externalKindLabel(item.kind)}</span>
                ) : null}
              </button>
              {item.url ? (
                <button
                  type="button"
                  className="ts-ext-open"
                  aria-label="Open on GitHub"
                  title="Open on GitHub"
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenExternal(item.url ?? "");
                  }}
                >
                  <Icon name="out" />
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {hidden > 0 || expanded ? (
        <button
          type="button"
          className="ts-ext-more"
          onClick={(event) => {
            event.stopPropagation();
            setExpanded((value) => !value);
          }}
        >
          {expanded ? "Fewer" : shown.length === 0 ? `Show ${hidden}` : `${hidden} more`}
        </button>
      ) : null}
    </div>
  );
}

function ExternalCard({
  item,
  style,
  tiny,
  spaces,
  onOpenLog,
  onOpenExternal,
}: {
  item: ExternalItem;
  style: CSSProperties;
  tiny: boolean;
  spaces: SpaceSummary[];
  onOpenLog: (item: ExternalItem) => void;
  onOpenExternal: (url: string) => void;
}) {
  const keyText = jiraKeyInItem(item);
  const colour = spaceColourForKey(keyText, spaces) ?? "var(--text-3)";
  const tooltip = externalTooltip(item);
  const openLog = () => onOpenLog(item);
  if (item.source === "github") {
    return (
      <div
        className="ts-ext github"
        style={style}
        title={tooltip}
        onClick={openLog}
      >
        <button
          type="button"
          className="ts-ext-main"
          onClick={(event) => {
            event.stopPropagation();
            openLog();
          }}
        >
          <span className="ts-ext-head">
            <Icon name="git" />
            {keyText ? (
              <span
                className="key ts-ext-key"
                style={colour ? spaceStyle(colour) : undefined}
              >
                {keyText}
              </span>
            ) : null}
            <span className="ts-ext-repo">{item.repo ?? "GitHub"}</span>
            <span className="ts-ext-kind">{externalKindLabel(item.kind)}</span>
          </span>
          <span className="ts-ext-title">{titleWithoutKey(item.title, keyText)}</span>
        </button>
        {item.url ? (
          <button
            type="button"
            className="ts-ext-open"
            aria-label="Open on GitHub"
            title="Open on GitHub"
            onClick={(event) => {
              event.stopPropagation();
              onOpenExternal(item.url ?? "");
            }}
          >
            <Icon name="out" />
          </button>
        ) : null}
      </div>
    );
  }
  return (
    <button
      type="button"
      className={"ts-ext calendar" + (tiny ? " tiny" : "")}
      style={style}
      title={tooltip}
      onClick={openLog}
    >
      <span className="ts-ext-head">
        <Icon name="cal" />
        {keyText ? (
          <span
            className="key ts-ext-key"
            style={colour ? spaceStyle(colour) : undefined}
          >
            {keyText}
          </span>
        ) : null}
        <span className="ts-ext-title">{titleWithoutKey(item.title, keyText)}</span>
      </span>
      {!tiny && (item.location || item.calendar) ? (
        <span className="ts-ext-meta">
          {[item.location, item.calendar].filter(Boolean).join(", ")}
        </span>
      ) : null}
    </button>
  );
}

function ActivityCard({
  block,
  style,
  tiny,
  sliver = false,
  bounds,
  spaces,
  onOpenItem,
}: {
  block: ActivityBlock;
  style: CSSProperties;
  tiny: boolean;
  sliver?: boolean;
  bounds: ActivityDayBounds;
  spaces: SpaceSummary[];
  onOpenItem: (id: string) => void;
}) {
  const tooltip = activityBlockTooltip(block, bounds);
  if (block.ticketKey) {
    const key = block.ticketKey;
    const colour = spaceColourForKey(key, spaces) ?? "var(--text-3)";
    return (
      <button
        type="button"
        className={"ts-act ticket" + (tiny ? " tiny" : "") + (sliver ? " sliver" : "")}
        style={{ ...style, ...spaceStyle(colour) } as CSSProperties}
        title={tooltip}
        onClick={(event) => {
          event.stopPropagation();
          onOpenItem(`ticket:${key}`);
        }}
      >
        <span className="ts-act-line1">
          <span className="key ts-act-key">{key}</span>
          {block.ticketSummary ? (
            <span className="ts-act-title">{block.ticketSummary}</span>
          ) : null}
        </span>
      </button>
    );
  }
  const secondary = [block.site, block.title].filter(Boolean).join(" · ") || null;
  return (
    <article
      className={
        "ts-act" +
        (tiny ? " tiny" : "") +
        (sliver ? " sliver" : "") +
        (block.switching ? " mixed" : "")
      }
      style={style}
      title={tooltip}
      onClick={(event) => event.stopPropagation()}
    >
      {tiny ? (
        <div className="ts-act-line1">
          <span className="ts-act-app">{block.appName}</span>
          {secondary ? <span className="ts-act-title">{secondary}</span> : null}
        </div>
      ) : (
        <>
          <span className="ts-act-app">{block.appName}</span>
          {secondary ? <span className="ts-act-title">{secondary}</span> : null}
        </>
      )}
    </article>
  );
}

/** A run of short activity blocks, one line each. */
function ActivityGroupCard({
  blocks,
  rows,
  sliver = false,
  style,
  bounds,
  spaces,
  onOpenItem,
}: {
  blocks: ActivityBlock[];
  rows: number;
  sliver?: boolean;
  style: CSSProperties;
  bounds: ActivityDayBounds;
  spaces: SpaceSummary[];
  onOpenItem: (id: string) => void;
}) {
  const { expanded, setExpanded, cardRef } = useExpandedGroup();
  const count = blocks.length;
  const countLabel = `${count} ${count === 1 ? "activity" : "activities"}`;
  const durationLabel = formatDuration(activityGroupDurationSeconds(blocks, bounds));
  const { shown, hidden } = expanded
    ? { shown: blocks, hidden: 0 }
    : visibleGroupItems(blocks, rows);
  return (
    <div
      ref={cardRef}
      className={"ts-act group" + (expanded ? " expanded" : sliver ? " sliver" : "")}
      style={
        expanded
          ? { ...style, height: "auto", minHeight: style.height, left: 0, width: "100%" }
          : style
      }
    >
      <button
        type="button"
        className="ts-act-group-head"
        aria-expanded={expanded}
        title={`${countLabel} · ${durationLabel}`}
        onClick={(event) => {
          event.stopPropagation();
          setExpanded((value) => !value);
        }}
      >
        <Icon name="clock" />
        <span className="ts-act-group-label">{countLabel}</span>
        <span className="ts-act-group-dur">{durationLabel}</span>
      </button>
      <ul className="ts-act-rows">
        {shown.map((block) => {
          const tip = activityBlockTooltip(block, bounds);
          const time = formatClock(Math.round(activityBlockStartMinutes(block, bounds)));
          const key = block.ticketKey;
          if (key) {
            const colour = spaceColourForKey(key, spaces) ?? "var(--text-3)";
            const keyStyle = spaceStyle(colour);
            if (expanded) {
              return (
                <li key={block.id}>
                  <button
                    type="button"
                    className="ts-act-row"
                    title={tip}
                    style={keyStyle}
                    onClick={(event) => {
                      event.stopPropagation();
                      onOpenItem(`ticket:${key}`);
                    }}
                  >
                    <span className="ts-act-time">{time}</span>
                    <span className="key ts-act-key">{key}</span>
                  </button>
                </li>
              );
            }
            return (
              <li key={block.id}>
                <span className="ts-act-row" title={tip} style={keyStyle}>
                  <span className="ts-act-time">{time}</span>
                  <span className="key ts-act-key">{key}</span>
                </span>
              </li>
            );
          }
          return (
            <li key={block.id}>
              <span className="ts-act-row" title={tip}>
                <span className="ts-act-time">{time}</span>
                <span className="ts-act-label">{block.site ?? block.appName}</span>
              </span>
            </li>
          );
        })}
      </ul>
      {hidden > 0 || expanded ? (
        <button
          type="button"
          className="ts-act-more"
          onClick={(event) => {
            event.stopPropagation();
            setExpanded((value) => !value);
          }}
        >
          {expanded ? "Fewer" : shown.length === 0 ? `Show ${hidden}` : `${hidden} more`}
        </button>
      ) : null}
    </div>
  );
}

export function TimesheetView({
  onOpenItem,
  onOpenSettings,
  onOpenAccounts,
}: TimesheetViewProps) {
  const now = useNow(30_000);
  const today = useMemo(
    () =>
      `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`,
    [now],
  );
  const [selectedDate, setSelectedDate] = useState(today);
  const [view, setView] = useState<"day" | "week">("day");
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [storedWorkingDays] = useUiState<unknown>(WORKING_DAYS_KEY, DEFAULT_WORKING_DAYS);
  const [storedRounding] = useUiState<unknown>(ROUNDING_KEY, DEFAULT_ROUNDING);
  const workingDays = useMemo(() => normaliseWorkingDays(storedWorkingDays), [storedWorkingDays]);
  const rounding = normaliseRounding(storedRounding);
  const toast = useOptionalToast();
  const { connected, week, loading, error, reload } = useTimesheetWeek(weekStart(selectedDate));
  const lane = useIntegrationLane(selectedDate);
  const spaces = useSpaceSummaries();
  const tracking = useTrackingStatus();
  const trackingStatus = tracking.status;
  const trackingSettings = useTrackingSettings();
  const shortestActivityMs =
    (trackingSettings.settings?.shortestActivitySeconds ?? 60) * 1000;
  const activityDay = useActivityDay(selectedDate);
  const activityBlocks = useMemo(
    () => mergeActivitySpans(activityDay.spans, shortestActivityMs),
    [activityDay.spans, shortestActivityMs],
  );
  const activityBounds = useMemo(
    () =>
      activityDayBounds(selectedDate) ?? {
        dayStart: new Date(selectedDate).getTime() || 0,
        dayEnd: (new Date(selectedDate).getTime() || 0) + 86_400_000,
      },
    [selectedDate],
  );

  const allDates = useMemo(() => weekDates(selectedDate), [selectedDate]);
  const daysByDate = useMemo(
    () => new Map((week?.days ?? []).map((day) => [day.date, day])),
    [week],
  );
  const visibleDates = allDates.filter((date) => {
    const logged = daysByDate.get(date)?.loggedSeconds ?? 0;
    return isWorkingDay(workingDays, date) || logged > 0;
  });
  const shownDates = visibleDates.length > 0 ? visibleDates : allDates.slice(0, 5);
  const rangeLabel = formatWeekRange(shownDates[0] ?? allDates[0] ?? today, shownDates[shownDates.length - 1] ?? today);
  const dailyTarget = week
    ? Math.max(0, ...week.days.map((day) => day.targetSeconds))
    : TEMPO_DAILY_TARGET_DEFAULT;
  const weekdayToday = weekStart(selectedDate) === weekStart(today);

  const selectedDay = daysByDate.get(selectedDate);
  const selectedEntries = sortedEntries(selectedDay?.entries ?? []);
  const selectedLogged = selectedDay?.loggedSeconds ?? 0;
  const selectedTarget = isWorkingDay(workingDays, selectedDate) ? dailyTarget : 0;
  const isTodaySelected = selectedDate === today;
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const calendarItems = useMemo(
    () => itemsForDay(lane.calendarItems, selectedDate),
    [lane.calendarItems, selectedDate],
  );
  const githubItems = useMemo(
    () => itemsForDay(lane.githubItems, selectedDate),
    [lane.githubItems, selectedDate],
  );
  const allDayCalendar = calendarItems.filter((item) => item.allDay);
  const timedExternal = [...calendarItems.filter((item) => !item.allDay), ...githubItems]
    .filter((item) => !item.allDay)
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const externalExtras = timedExternal.map((item) => ({
    startMinutes: externalStartMinutes(item),
    endMinutes: externalEndMinutes(item),
  }));
  const hourRange = computeHourRange(
    selectedEntries,
    isTodaySelected ? { nowMinutes } : undefined,
    [...externalExtras, ...activityHourExtras(activityBlocks, activityBounds)],
  );
  const spanHours = hourRange.endHour - hourRange.startHour;
  const gridHeight = spanHours * HOUR_PX;
  const positioned = layoutDayEntries(selectedEntries, hourRange.startHour);
  const positionedExternal = layoutExternalItems(timedExternal, hourRange.startHour);
  const positionedActivity = layoutActivityBlocks(
    activityBlocks,
    hourRange.startHour,
    activityBounds,
  );
  const hours = Array.from(
    { length: spanHours + 1 },
    (_, index) => hourRange.startHour + index,
  );
  const weekLogged = week?.loggedSeconds ?? 0;
  const weekTarget = workingDays.length * dailyTarget;
  const canLog = connected === true && week !== null && error === null;
  const navDisabled = connected !== true;

  const shiftWeek = (days: number) => {
    setSelectedDate((date) => addDays(date, days));
    setDialog(null);
  };

  const chooseDay = (date: string) => {
    setSelectedDate(date);
    setDialog(null);
    if (view === "week") setView("day");
  };

  const handleConnect = () => {
    if (onOpenAccounts) onOpenAccounts();
    else onOpenItem(settingsId("accounts"));
  };

  const onLaneClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!canLog) return;
    const target = event.target as HTMLElement;
    if (target.closest(".ts-ev, .ts-act, .ts-ext, .ts-ext-empty, .ts-allday-ev")) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0;
    const raw =
      hourRange.startHour * 60 +
      Math.max(0, Math.min(1, ratio)) * spanHours * 60;
    setDialog({ date: selectedDate, startMinutes: roundToQuarter(raw) });
  };

  const onLogged = (details: { key: string; seconds: number; date: string }) => {
    setDialog(null);
    toast?.show(`${formatDuration(details.seconds)} logged on ${details.key}`);
    if (details.date !== selectedDate) setSelectedDate(details.date);
    reload();
  };

  const openLogForItem = (item: ExternalItem) => {
    if (connected !== true || error !== null) return;
    setDialog({
      date: selectedDate,
      startMinutes: item.allDay ? undefined : externalStartMinutes(item),
      durationSeconds: item.allDay
        ? undefined
        : (externalDurationSeconds(item) ?? undefined),
      ticket: jiraKeyInItem(item) ?? undefined,
      description: item.title,
    });
  };

  const openLogForSuggestion = (card: TimesheetSuggestionCard) => {
    if (connected !== true || error !== null) return;
    setDialog({
      date: selectedDate,
      ticket: card.ticketKey,
      durationSeconds: card.durationSeconds,
      description: card.description,
    });
  };

  const errorMessage =
    error && "message" in error && typeof error.message === "string" && error.message !== ""
      ? error.message
      : error
        ? "Could not load this week"
        : null;

  const recordingOn = trackingStatus?.recording === true;
  const recordingOff =
    trackingStatus !== null &&
    (trackingStatus.mode === "off" ||
      (trackingStatus.mode === "onDemand" && !trackingStatus.recording));
  let activityNote: string | null = null;
  if (trackingStatus && !trackingStatus.supported) {
    activityNote = "Activity tracking isn't supported";
  } else if (activityBlocks.length === 0) {
    if (!activityDay.loading && trackingStatus) {
      if (recordingOff) activityNote = "Tracking is off";
      else if (trackingStatus.accessibility === "notAllowed") {
        activityNote = "Allow Accessibility for titles";
      } else if (trackingStatus.accessibility === "unsupported" && trackingStatus.supported) {
        activityNote = "Window titles aren't available";
      } else {
        activityNote = "No activity recorded";
      }
    }
  } else if (trackingStatus?.accessibility === "notAllowed") {
    activityNote = "Allow Accessibility for titles";
  }

  const onTrackingClick = () => {
    if (trackingStatus?.mode !== "onDemand") {
      onOpenSettings();
      return;
    }
    void callCommand<TrackingStatus>("setTrackingRecording", !trackingStatus.recording).then(
      (result) => {
        if (result?.status === "ok") tracking.apply(result.data);
      },
    );
  };

  return (
    <>
      <PageHeader>
        <div className="ts-head">
          <div className="ts-nav" aria-busy={loading || undefined}>
            <button
              type="button"
              className="btn ghost icon sm"
              aria-label="Previous week"
              title="Previous week"
              disabled={navDisabled}
              onClick={() => shiftWeek(-7)}
            >
              <Icon name="left" />
            </button>
            <span className="ts-range">{rangeLabel}</span>
            <button
              type="button"
              className="btn ghost icon sm"
              aria-label="Next week"
              title="Next week"
              disabled={navDisabled}
              onClick={() => shiftWeek(7)}
            >
              <Icon name="right" />
            </button>
            <span className={"ts-nav-spin" + (loading ? " on" : "")} aria-hidden="true">
              {loading ? <Spinner /> : null}
            </span>
          </div>
          {!weekdayToday ? (
            <button
              type="button"
              className="btn ghost sm ts-today"
              onClick={() => {
                setSelectedDate(today);
                setDialog(null);
              }}
            >
              Today
            </button>
          ) : null}
          <div className="seg ts-viewseg" role="group" aria-label="View">
            <button
              type="button"
              aria-pressed={view === "day"}
              onClick={() => setView("day")}
            >
              Day
            </button>
            <button
              type="button"
              aria-pressed={view === "week"}
              onClick={() => setView("week")}
            >
              Week
            </button>
          </div>
          <button
            type="button"
            className="btn ghost sm ts-tracking-btn"
            aria-pressed={
              trackingStatus?.mode === "onDemand" ? recordingOn : undefined
            }
            title={
              trackingStatus?.mode === "onDemand"
                ? recordingOn
                  ? "Stop tracking"
                  : "Start tracking"
                : recordingOn
                  ? "Tracking on"
                  : "Tracking off"
            }
            onClick={onTrackingClick}
          >
            <span className={"rec" + (recordingOn ? "" : " off")} aria-hidden="true" />
            <span>Tracking</span>
          </button>
          <button
            type="button"
            className="btn ghost icon ts-settings-btn"
            aria-label="Timesheet settings"
            title="Timesheet settings"
            onClick={onOpenSettings}
          >
            <Icon name="gear" />
          </button>
          <button
            type="button"
            className="btn primary sm ts-log-btn"
            disabled={!canLog}
            title={connected === false ? "Connect Tempo to log time" : undefined}
            onClick={() => setDialog({ date: selectedDate })}
          >
            <Icon name="plus" />
            <span>Log time</span>
          </button>
        </div>
      </PageHeader>

      <div className={"content ts-content" + (view === "day" ? " day" : "")}>
        {connected === false ? (
          <div className="ts-off">
            <p>Not connected to Tempo</p>
            <button type="button" className="btn sm" onClick={handleConnect}>
              Connect Tempo
            </button>
          </div>
        ) : (
          <>
            {!loading && errorMessage ? (
              <div className="ts-error" role="alert">
                <span>{errorMessage}</span>
                <button type="button" className="btn sm" onClick={reload}>
                  Try again
                </button>
              </div>
            ) : null}

            {/* Week view has a header per day column, so the strip would repeat it. */}
            <div
              className="ts-week"
              hidden={view === "week"}
              aria-label="Week"
              style={{ "--ts-cols": Math.max(1, shownDates.length) } as CSSProperties}
            >
              {shownDates.map((date) => {
                const day = daysByDate.get(date);
                const logged = day?.loggedSeconds ?? 0;
                const target = isWorkingDay(workingDays, date) ? dailyTarget : 0;
                const over = target > 0 && logged > target;
                const full = target > 0 && logged >= target;
                const pct = barPercent(logged, target);
                return (
                  <button
                    key={date}
                    type="button"
                    className="ts-day"
                    aria-current={date === today ? "date" : undefined}
                    aria-pressed={date === selectedDate}
                    onClick={() => chooseDay(date)}
                  >
                    <span className="ts-day-date">{formatDay(date)}</span>
                    <span className="ts-day-h">
                      {formatDuration(logged)}
                      {target > 0 ? <small> / {formatDuration(target)}</small> : null}
                    </span>
                    <span
                      className={"ts-mini" + (over ? " over" : "")}
                      aria-hidden="true"
                    >
                      <span
                        className={full ? "full" : undefined}
                        style={{ width: `${pct}%` }}
                      />
                    </span>
                  </button>
                );
              })}
            </div>

            {view === "day" ? (
              <>
                <div className="ts-daybar">
                  <h2 id="ts-day-title">{formatLongDay(selectedDate)}</h2>
                  <span className="ts-daytot">
                    <b>{formatDuration(selectedLogged)}</b>
                    {selectedTarget > 0 ? (
                      <span> / {formatDuration(selectedTarget)}</span>
                    ) : null}
                  </span>
                  {selectedTarget > 0 ? (
                    <div
                      className={
                        "ts-bar" + (selectedLogged > selectedTarget ? " over" : "")
                      }
                      aria-hidden="true"
                    >
                      <span style={{ width: `${barPercent(selectedLogged, selectedTarget)}%` }} />
                    </div>
                  ) : null}
                </div>
                <div className="ts-day-layout">
                  <section
                    className="ts-cal"
                    aria-labelledby="ts-day-title"
                    aria-busy={loading || undefined}
                  >
                    <div className="ts-lanes">
                      <div />
                      <div>Tempo</div>
                      <div>Activity</div>
                      <div>Calendar and GitHub</div>
                    </div>
                    {allDayCalendar.length > 0 ? (
                      <div className="ts-allday">
                        <span className="ts-allday-label">All day</span>
                        <div className="ts-allday-list">
                          {allDayCalendar.map((item) => (
                            <button
                              key={item.id}
                              type="button"
                              className="ts-allday-ev"
                              title={externalTooltip(item)}
                              onClick={() => openLogForItem(item)}
                            >
                              <Icon name="cal" />
                              <span>{item.title}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : null}
                    <div
                      className="ts-grid"
                      style={{ height: `${gridHeight + 16}px` }}
                    >
                      <div className="ts-hours" style={{ height: `${gridHeight}px` }}>
                        {hours.map((hour) => (
                          <span
                            key={hour}
                            style={{ top: `${(hour - hourRange.startHour) * HOUR_PX}px` }}
                          >
                            {String(hour % 24).padStart(2, "0")}:00
                          </span>
                        ))}
                      </div>
                      <div
                        className="ts-lane ts-lane-tempo"
                        style={{ height: `${gridHeight}px` }}
                        onClick={onLaneClick}
                      >
                        {hours.map((hour) => (
                          <div
                            key={hour}
                            className="ts-hline"
                            style={{ top: `${(hour - hourRange.startHour) * HOUR_PX}px` }}
                          />
                        ))}
                        {!loading && !errorMessage && selectedEntries.length === 0 ? (
                          <p className="ts-day-empty">
                            Nothing logged on {WEEKDAY_LONG[weekdayIndex(selectedDate)]}
                          </p>
                        ) : null}
                        <div className="ts-lane-inner">
                          {positioned.map((item) => {
                            const width = 100 / item.columns;
                            const gap = item.columns > 1 ? 2 : 0;
                            const style: CSSProperties = {
                              top: `${item.top}px`,
                              height: `${item.height}px`,
                              left: `calc(${item.column * width}% + ${gap}px)`,
                              width: `calc(${width}% - ${gap * 2}px)`,
                            };
                            return (
                              <DayEvent
                                key={item.entry.tempoId}
                                entry={item.entry}
                                style={style}
                                tiny={item.tiny}
                                onOpenItem={onOpenItem}
                              />
                            );
                          })}
                        </div>
                      </div>
                      <div
                        className="ts-lane ts-lane-activity"
                        style={{ height: `${gridHeight}px` }}
                        onClick={onLaneClick}
                        aria-label="Activity"
                        aria-busy={activityDay.loading || undefined}
                      >
                        {hours.map((hour) => (
                          <div
                            key={hour}
                            className="ts-hline"
                            style={{ top: `${(hour - hourRange.startHour) * HOUR_PX}px` }}
                          />
                        ))}
                        {activityNote ? (
                          <p className="ts-act-note" title={activityNote}>
                            {activityNote}
                          </p>
                        ) : null}
                        <div className="ts-lane-inner">
                          {positionedActivity.map((item) => {
                            const width = 100 / item.columns;
                            const gap = item.columns > 1 ? 2 : 0;
                            const style: CSSProperties = {
                              top: `${item.top}px`,
                              height: `${item.height}px`,
                              left: `calc(${item.column * width}% + ${gap}px)`,
                              width: `calc(${width}% - ${gap * 2}px)`,
                            };
                            if (item.grouped) {
                              return (
                                <ActivityGroupCard
                                  key={`group-${item.blocks[0]?.id ?? item.block.id}`}
                                  blocks={item.blocks}
                                  rows={item.rows}
                                  sliver={item.sliver}
                                  style={style}
                                  bounds={activityBounds}
                                  spaces={spaces}
                                  onOpenItem={onOpenItem}
                                />
                              );
                            }
                            return (
                              <ActivityCard
                                key={item.block.id}
                                block={item.block}
                                style={style}
                                tiny={item.tiny}
                                sliver={item.sliver}
                                bounds={activityBounds}
                                spaces={spaces}
                                onOpenItem={onOpenItem}
                              />
                            );
                          })}
                        </div>
                      </div>
                      <div
                        className="ts-lane ts-lane-ext"
                        style={{ height: `${gridHeight}px` }}
                        onClick={onLaneClick}
                        aria-label="Calendar and GitHub"
                        aria-busy={lane.loading || undefined}
                      >
                        {hours.map((hour) => (
                          <div
                            key={hour}
                            className="ts-hline"
                            style={{ top: `${(hour - hourRange.startHour) * HOUR_PX}px` }}
                          />
                        ))}
                        {!lane.loading &&
                        lane.calendarConnected === false &&
                        lane.githubConnected === false ? (
                          <div className="ts-ext-empty">
                            <span>Calendar and GitHub aren't connected</span>
                            <button
                              type="button"
                              className="linkbtn"
                              onClick={(event) => {
                                event.stopPropagation();
                                handleConnect();
                              }}
                            >
                              Settings › Accounts
                            </button>
                          </div>
                        ) : null}
                        <div className="ts-lane-inner">
                          {positionedExternal.map((item) => {
                            const width = 100 / item.columns;
                            const gap = item.columns > 1 ? 2 : 0;
                            const style: CSSProperties = {
                              top: `${item.top}px`,
                              height: `${item.height}px`,
                              left: `calc(${item.column * width}% + ${gap}px)`,
                              width: `calc(${width}% - ${gap * 2}px)`,
                            };
                            if (item.items.length > 1) {
                              return (
                                <GitHubGroupCard
                                  key={item.item.id}
                                  items={item.items}
                                  rows={item.rows}
                                  style={style}
                                  spaces={spaces}
                                  onOpenLog={openLogForItem}
                                  onOpenExternal={openExternalUrl}
                                />
                              );
                            }
                            return (
                              <ExternalCard
                                key={item.item.id}
                                item={item.item}
                                style={style}
                                tiny={item.tiny}
                                spaces={spaces}
                                onOpenLog={openLogForItem}
                                onOpenExternal={openExternalUrl}
                              />
                            );
                          })}
                        </div>
                      </div>
                      {isTodaySelected &&
                      nowMinutes >= hourRange.startHour * 60 &&
                      nowMinutes <= hourRange.endHour * 60 ? (
                        <div
                          className="ts-now"
                          style={{
                            top: `${8 + ((nowMinutes - hourRange.startHour * 60) / 60) * HOUR_PX}px`,
                          }}
                        >
                          <span>{formatClock(nowMinutes)}</span>
                        </div>
                      ) : null}
                    </div>
                  </section>
                  <SuggestionsPanel
                    key={selectedDate}
                    date={selectedDate}
                    week={week}
                    calendarItems={calendarItems}
                    githubItems={githubItems}
                    activityLoading={lane.loading}
                    spaces={spaces}
                    onAdd={openLogForSuggestion}
                    onOpenSettings={() => onOpenItem(settingsId("ai"))}
                  />
                </div>
              </>
            ) : (
              <section className="ts-weekview" aria-label="Week view">
                <div className="ts-weekhead">
                  <h2>Week</h2>
                  <span className="ts-weektot">
                    <b>{formatDuration(weekLogged)}</b>
                    {weekTarget > 0 ? <span> / {formatDuration(weekTarget)}</span> : null}
                  </span>
                  {weekTarget > 0 ? (
                    <div
                      className={"ts-bar" + (weekLogged > weekTarget ? " over" : "")}
                      aria-hidden="true"
                    >
                      <span style={{ width: `${barPercent(weekLogged, weekTarget)}%` }} />
                    </div>
                  ) : null}
                </div>
                <div
                  className="ts-wcols"
                  style={
                    {
                      "--ts-cols": Math.max(1, shownDates.length),
                    } as CSSProperties
                  }
                >
                  {shownDates.map((date) => {
                    const day = daysByDate.get(date);
                    const entries = sortedEntries(day?.entries ?? []);
                    const logged = day?.loggedSeconds ?? 0;
                    const target = isWorkingDay(workingDays, date) ? dailyTarget : 0;
                    const over = target > 0 && logged > target;
                    const full = target > 0 && logged >= target;
                    return (
                      <div
                        key={date}
                        className="ts-wcol"
                        aria-current={date === today ? "date" : undefined}
                      >
                        <button
                          type="button"
                          className="ts-wcol-h"
                          onClick={() => chooseDay(date)}
                        >
                          <span className="ts-day-date">{formatDay(date)}</span>
                          <span className="ts-day-h">
                            {formatDuration(logged)}
                            {target > 0 ? (
                              <small> / {formatDuration(target)}</small>
                            ) : null}
                          </span>
                          <span
                            className={"ts-mini" + (over ? " over" : "")}
                            aria-hidden="true"
                          >
                            <span
                              className={full ? "full" : undefined}
                              style={{ width: `${barPercent(logged, target)}%` }}
                            />
                          </span>
                        </button>
                        {entries.length === 0 ? (
                          <p className="ts-wempty">Nothing logged</p>
                        ) : (
                          <ol className="ts-wlist">
                            {entries.map((entry) => {
                              const start = formatTimeRange(
                                entry.started,
                                entry.durationSeconds,
                              ).split("-")[0];
                              const summary =
                                entry.issueSummary?.trim() ||
                                entry.description.trim() ||
                                entryKey(entry);
                              const tooltip = [
                                entryKey(entry),
                                summary,
                                entry.description.trim(),
                                `${formatTimeRange(entry.started, entry.durationSeconds)} ${formatDuration(entry.durationSeconds)}`,
                              ]
                                .filter((part) => part !== "")
                                .join("\n");
                              return (
                                <li
                                  key={entry.tempoId}
                                  title={tooltip}
                                  style={spaceStyle(entryColour(entry))}
                                >
                                  <span className="ts-wtime">{start}</span>
                                  <span className="ts-what">
                                    <EntryKey entry={entry} onOpenItem={onOpenItem} />
                                    <span className="ts-wsummary">{summary}</span>
                                  </span>
                                  <span className="ts-wdur">
                                    {formatDuration(entry.durationSeconds)}
                                  </span>
                                </li>
                              );
                            })}
                          </ol>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </>
        )}
      </div>

      {dialog ? (
        <LogTimeDialog
          initialDate={dialog.date}
          initialStartMinutes={dialog.startMinutes}
          initialTicket={dialog.ticket}
          initialDurationSeconds={dialog.durationSeconds}
          initialDescription={dialog.description}
          week={week}
          rounding={rounding}
          onClose={() => setDialog(null)}
          onLogged={onLogged}
        />
      ) : null}
    </>
  );
}
