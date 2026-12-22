import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { commands, events, type Ticket, type TicketTempo } from "../../bindings";
import { Icon, Spinner } from "../../ui/Icon";
import { commandErrorMessage, runCommand } from "../actions/errors";
import { formatDuration, parseDuration } from "./duration";
import {
  dayOptions,
  defaultStartMinutes,
  formatClock,
  formatEntryWhen,
  localDateString,
  parseClock,
} from "./schedule";
import "../../styles/tempoLog.css";

export type TempoLogProps = {
  ticket: Ticket;
  /** Wired by the app shell when Tempo setup is available. */
  onConnect?: () => void;
};

const QUICK = [
  { label: "15m", seconds: 900 },
  { label: "30m", seconds: 1800 },
  { label: "1h", seconds: 3600 },
  { label: "2h", seconds: 7200 },
] as const;
const DEFAULT_DURATION = "1h";
const VISIBLE_ENTRIES = 5;

export function TempoLog({ ticket, onConnect }: TempoLogProps) {
  const key = ticket.issue.key;
  const [now] = useState(() => new Date());
  const days = dayOptions(now);
  const initialSeconds = parseDuration(DEFAULT_DURATION) ?? 3600;

  const [durationText, setDurationText] = useState(DEFAULT_DURATION);
  const [date, setDate] = useState(() => days[0]?.value ?? localDateString(now));
  const [startMinutes, setStartMinutes] = useState(() =>
    defaultStartMinutes(now, initialSeconds),
  );
  const [timeEdited, setTimeEdited] = useState(false);
  const [description, setDescription] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [tempo, setTempo] = useState<TicketTempo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  const aliveRef = useRef(true);
  const sendingRef = useRef(false);

  const durationSeconds = parseDuration(durationText);
  const durationInvalid = durationSeconds === null;
  const durationMinutes = durationSeconds === null ? null : Math.round(durationSeconds / 60);
  const until =
    durationMinutes === null ? null : formatClock((startMinutes + durationMinutes) % 1440);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    let seq = 0;
    let unlisten: (() => void) | null = null;

    const load = () => {
      const current = ++seq;
      void (async () => {
        try {
          const result = await commands.ticketTempo(key);
          if (!live || current !== seq) return;
          if (result.status === "ok") {
            setTempo(result.data);
            setLoadError(null);
          } else {
            setLoadError(commandErrorMessage(result.error));
          }
        } catch (reason: unknown) {
          if (!live || current !== seq) return;
          setLoadError(commandErrorMessage(reason));
        }
      })();
    };

    load();
    events.cacheChanged
      .listen((event) => {
        if (!live) return;
        const payload = event.payload;
        if (payload.worklogs === true || payload.spaces === true || payload.keys.includes(key)) load();
      })
      .then((fn) => {
        if (live) {
          unlisten = fn;
        } else {
          try {
            fn();
          } catch {
            // Already unlistened.
          }
        }
      })
      .catch(() => {});

    return () => {
      live = false;
      seq += 1;
      if (unlisten) {
        const fn = unlisten;
        unlisten = null;
        try {
          fn();
        } catch {
          // Already unlistened.
        }
      }
    };
  }, [key]);

  const updateDuration = (value: string) => {
    setDurationText(value);
    const seconds = parseDuration(value);
    if (seconds !== null && !timeEdited) {
      setStartMinutes(defaultStartMinutes(now, seconds));
    }
  };

  const changeStart = (value: string) => {
    const parsed = parseClock(value);
    if (parsed === null) return;
    setTimeEdited(true);
    setStartMinutes(parsed);
  };

  const logTime = async () => {
    if (sendingRef.current || durationSeconds === null) return;
    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    const input = {
      date,
      startTime: formatClock(startMinutes),
      seconds: durationSeconds,
      description,
    };
    const result = await runCommand(() => commands.logTime(key, input));
    if (!aliveRef.current) return;
    sendingRef.current = false;
    setSending(false);
    if (result.status === "ok") {
      setTempo(result.data);
      setLoadError(null);
      if (result.data.connected) {
        setDescription("");
        setSendError(null);
      }
    } else if (result.error.kind === "notConnected") {
      setTempo({ connected: false, totalSeconds: 0, entries: [] });
      setSendError(null);
    } else {
      setSendError(commandErrorMessage(result.error));
    }
  };

  const onDescriptionKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void logTime();
    }
  };

  const pending = tempo === null && loadError === null;

  return (
    <section className="tl" aria-labelledby="tl-h" aria-busy={pending || undefined}>
      <div className="tl-head">
        <h2 id="tl-h">
          <Icon name="clock" />
          Tempo
        </h2>
        {tempo?.connected ? (
          <span className="tl-total" title="Your time on this ticket">
            <b>{formatDuration(tempo.totalSeconds)}</b> logged
          </span>
        ) : null}
      </div>

      {pending ? <div className="tl-card tl-pending" aria-hidden="true" /> : null}

      {tempo === null && loadError !== null ? (
        <div className="tl-off">
          <span className="tag warn tl-err" role="alert">
            {loadError}
          </span>
        </div>
      ) : null}

      {tempo !== null && !tempo.connected ? (
        <div className="tl-off">
          <p className="tl-note muted">Not connected</p>
          <button
            type="button"
            className="btn sm"
            disabled={!onConnect}
            onClick={() => onConnect?.()}
          >
            Connect Tempo
          </button>
        </div>
      ) : null}

      {tempo !== null && tempo.connected ? (
        <>
          <div className="tl-card">
            <div className="tl-row">
              <input
                className="inp tl-dur"
                value={durationText}
                aria-label="Time spent"
                aria-invalid={durationInvalid ? "true" : undefined}
                spellCheck={false}
                readOnly={sending}
                onChange={(event) => updateDuration(event.target.value)}
              />
              <div className="tl-quick" role="group" aria-label="Quick durations">
                {QUICK.map((chip) => (
                  <button
                    key={chip.label}
                    type="button"
                    aria-pressed={durationSeconds === chip.seconds}
                    disabled={sending}
                    onClick={() => updateDuration(chip.label)}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="tl-row">
              <select
                className="inp tl-day"
                aria-label="Day"
                value={date}
                disabled={sending}
                onChange={(event) => setDate(event.target.value)}
              >
                {days.map((day) => (
                  <option key={day.value} value={day.value}>
                    {day.label}
                  </option>
                ))}
              </select>
              <input
                className="inp tl-at"
                type="time"
                aria-label="Start time"
                value={formatClock(startMinutes)}
                readOnly={sending}
                onChange={(event) => changeStart(event.target.value)}
              />
              <span className="tl-until">{until === null ? "" : `until ${until}`}</span>
            </div>
            <input
              className="inp tl-desc"
              placeholder="Description"
              aria-label="Description"
              value={description}
              readOnly={sending}
              onChange={(event) => setDescription(event.target.value)}
              onKeyDown={onDescriptionKeyDown}
            />
            <button
              type="button"
              className="btn primary sm tl-log"
              disabled={sending || durationInvalid}
              aria-busy={sending || undefined}
              onClick={() => void logTime()}
            >
              {sending ? <Spinner /> : <Icon name="clock" />}
              {durationSeconds === null ? "Log" : `Log ${formatDuration(durationSeconds)}`}
            </button>
            {sendError !== null ? (
              <span className="tag warn tl-err" role="alert">
                {sendError}
              </span>
            ) : null}
          </div>

          {tempo.entries.length > 0 ? (
            <>
              <ol className="tl-list" aria-label="Your recent time on this ticket">
                {(expanded ? tempo.entries : tempo.entries.slice(0, VISIBLE_ENTRIES)).map(
                  (entry) => (
                    <li key={entry.tempoId}>
                      <span className="tl-when">{formatEntryWhen(entry.started, now)}</span>
                      <span className="tl-what" title={entry.description}>
                        {entry.description || "No description"}
                      </span>
                      <b>{formatDuration(entry.durationSeconds)}</b>
                    </li>
                  ),
                )}
              </ol>
              {tempo.entries.length > VISIBLE_ENTRIES ? (
                <button
                  type="button"
                  className="linkbtn tl-more"
                  onClick={() => setExpanded((value) => !value)}
                >
                  {expanded ? "Show less" : "Show all"}
                </button>
              ) : null}
            </>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
