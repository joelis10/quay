import type { ReactNode } from "react";
import type { Panel, SpaceSummary, TempoWeek } from "../bindings";
import { framedClassName, panelHeadingId, panelStyle, type PanelFrame } from "../dashboard/layout";
import { spaceStyle } from "../ui/colour";
import {
  dayFor,
  formatDuration,
  formatTimeRange,
  spaceColourForKey,
  weekdayLabel,
} from "./format";
import { useTempoConnection, useTempoWeek } from "./useTempoWeek";
import "../styles/dashboard.css";

type PanelProps = {
  panel: Panel;
  frame?: PanelFrame;
  onOpenItem?: (id: string) => void;
};

function panelHeading(panel: Panel, frame?: PanelFrame) {
  return {
    className: framedClassName(panel, frame),
    style: panelStyle(panel),
    headingId: panelHeadingId(panel),
    panelId: frame?.panelId,
    editBar: frame?.editBar,
    onDragOver: frame?.onDragOver,
    onDrop: frame?.onDrop,
    resizeHandles: frame?.resizeHandles,
  };
}

function NotConnected({ onOpenItem }: { onOpenItem?: (id: string) => void }) {
  return (
    <div className="tempo-body tempo-off">
      <span>Not connected</span>
      <button
        type="button"
        className="btn sm"
        disabled={!onOpenItem}
        onClick={() => onOpenItem?.("settings")}
      >
        Connect Tempo
      </button>
    </div>
  );
}

function TodayBody({
  week,
  today,
  lastError,
  spaces,
  onOpenItem,
}: {
  week: TempoWeek;
  today: string;
  lastError: string | null;
  spaces: SpaceSummary[];
  onOpenItem?: (id: string) => void;
}) {
  const day = dayFor(week, today);
  const logged = day?.loggedSeconds ?? 0;
  const target = day?.targetSeconds ?? 0;
  const entries = day ? [...day.entries].sort((a, b) => a.started - b.started) : [];
  const hasTarget = target > 0;
  const over = hasTarget && logged > target;
  const percent = hasTarget
    ? Math.round(Math.min(100, (logged / target) * 100) * 10) / 10
    : 0;
  const barWidth = Math.max(0, percent);

  return (
    <div className="tempo-body">
      <div className="tempo-sum">
        <strong>{formatDuration(logged)}</strong>
        {hasTarget ? <span>/ {formatDuration(target)}</span> : null}
      </div>
      {lastError ? (
        <div className="tempo-err">
          <span className="tag warn" title={lastError}>
            Tempo sync failed
          </span>
        </div>
      ) : null}
      {hasTarget ? (
        <div className={over ? "bar over" : "bar"}>
          <span style={{ width: `${barWidth}%` }} />
        </div>
      ) : null}
      {entries.length === 0 ? (
        <p className="wl-empty">Nothing logged yet</p>
      ) : (
        <ol className="wl-list">
          {entries.map((entry) => {
            const keyText = entry.issueKey ?? "";
            const colour = spaceColourForKey(entry.issueKey, spaces);
            const what = entry.issueSummary || entry.description || keyText || entry.issueId;
            return (
              <li key={entry.tempoId}>
                <span className="when">{formatTimeRange(entry.started, entry.durationSeconds)}</span>
                <span
                  className="key"
                  style={spaceStyle(colour ?? "var(--text-3)")}
                  role={onOpenItem && keyText ? "button" : undefined}
                  tabIndex={onOpenItem && keyText ? 0 : undefined}
                  onClick={
                    onOpenItem && keyText ? () => onOpenItem(`ticket:${keyText}`) : undefined
                  }
                  onKeyDown={
                    onOpenItem && keyText
                      ? (event) => {
                          if (event.key !== "Enter" && event.key !== " ") return;
                          event.preventDefault();
                          onOpenItem(`ticket:${keyText}`);
                        }
                      : undefined
                  }
                >
                  {keyText || entry.issueId}
                </span>
                <span className="what" title={what}>
                  {what}
                </span>
                <span className="dur">{formatDuration(entry.durationSeconds)}</span>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

export function TempoTodayPanel({
  panel,
  frame,
  spaces = [],
  onOpenItem,
}: PanelProps & { spaces?: SpaceSummary[] }) {
  const { connected, week, today } = useTempoWeek();
  const connection = useTempoConnection();
  const { className, style, headingId, panelId, editBar, resizeHandles, onDragOver, onDrop } = panelHeading(panel, frame);

  let body: ReactNode = null;
  if (connected === null || (connected && week === null)) {
    body = <div className="tempo-body is-loading" aria-busy="true" style={{ minHeight: 230 }} />;
  } else if (!connected) {
    body = <NotConnected onOpenItem={onOpenItem} />;
  } else if (week) {
    body = (
      <TodayBody
        week={week}
        today={today}
        lastError={connection?.lastError ?? null}
        spaces={spaces}
        onOpenItem={onOpenItem}
      />
    );
  }

  return (
    <section
      className={className}
      style={style}
      aria-labelledby={headingId}
      data-panel-id={panelId}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      {editBar}
      <div className="panel-h">
        <h2 id={headingId}>{panel.title}</h2>
        <div className="panel-tools">
          <button
            type="button"
            className="btn ghost sm"
            disabled={!onOpenItem}
            onClick={() => onOpenItem?.("timesheet")}
          >
            Timesheet
          </button>
        </div>
      </div>
      {body}
      {resizeHandles}
    </section>
  );
}

function WeekBody({ week, today }: { week: TempoWeek; today: string }) {
  const days = week.days.map((day, index) => ({ day, index }));
  const visible = days.filter(({ day, index }) => index < 5 || day.loggedSeconds > 0);
  const largest = Math.max(
    0,
    ...days.slice(0, 5).map(({ day }) => day.targetSeconds),
    ...days.map(({ day }) => day.loggedSeconds),
  );

  return (
    <>
      <div
        className="week-bars"
        style={{ gridTemplateColumns: `repeat(${visible.length}, 1fr)` }}
      >
        {visible.map(({ day, index }) => {
          const label = weekdayLabel(index);
          const logged = day.loggedSeconds;
          const height =
            largest > 0 && logged > 0
              ? Math.max(2, Math.min(90, Math.round((logged / largest) * 90)))
              : 0;
          const part = logged < day.targetSeconds;
          const isToday = day.date === today;
          return (
            <div key={day.date}>
              <i
                className={part ? "part" : undefined}
                style={{ height: `${height}px` }}
                title={`${label} ${formatDuration(logged)}`}
              />
              {isToday ? <b>{label}</b> : label}
            </div>
          );
        })}
      </div>
      <div className="week-foot">
        <span>This week</span>
        <b>
          {formatDuration(week.loggedSeconds)} / {formatDuration(week.targetSeconds)}
        </b>
      </div>
    </>
  );
}

export function TempoWeekPanel({ panel, frame, onOpenItem }: PanelProps) {
  const { connected, week, today } = useTempoWeek();
  const { className, style, headingId, panelId, editBar, resizeHandles, onDragOver, onDrop } = panelHeading(panel, frame);

  let body: ReactNode = null;
  if (connected === null || (connected && week === null)) {
    body = (
      <>
        <div
          className="week-bars is-loading"
          aria-busy="true"
          style={{ minHeight: 120 }}
        />
        <div className="week-foot is-loading" style={{ minHeight: 39 }} />
      </>
    );
  } else if (!connected) {
    body = <NotConnected onOpenItem={onOpenItem} />;
  } else if (week) {
    body = <WeekBody week={week} today={today} />;
  }

  return (
    <section
      className={className}
      style={style}
      aria-labelledby={headingId}
      data-panel-id={panelId}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      {editBar}
      <div className="panel-h">
        <h2 id={headingId}>{panel.title}</h2>
      </div>
      {body}
      {resizeHandles}
    </section>
  );
}
