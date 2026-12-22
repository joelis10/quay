import { useEffect, useRef, useState, type FormEvent } from "react";
import { commands, type CachedTicket, type TempoWeek } from "../bindings";
import { Icon, Spinner } from "../ui/Icon";
import { spaceStyle } from "../ui/colour";
import { commandErrorMessage, runCommand } from "../ticket/actions/errors";
import { formatDuration, parseDuration } from "../ticket/tempo/duration";
import { formatClock, parseClock } from "../ticket/tempo/schedule";
import { formatDayOption, weekDates } from "./date";
import { defaultStartMinutes } from "./layout";
import {
  roundDurationSeconds,
  roundingHint,
  type RoundingMinutes,
} from "./settings";

const QUICK = [
  { label: "15m", seconds: 900 },
  { label: "30m", seconds: 1800 },
  { label: "1h", seconds: 3600 },
  { label: "2h", seconds: 7200 },
] as const;
const DEFAULT_DURATION = "1h";

export type LogTimeDialogProps = {
  /** Selected day when the dialog opens (`YYYY-MM-DD`). */
  initialDate: string;
  /** Set when opened from an empty grid slot or a calendar/GitHub item. */
  initialStartMinutes?: number;
  initialTicket?: string;
  initialDurationSeconds?: number;
  initialDescription?: string;
  week: TempoWeek | null;
  rounding: RoundingMinutes;
  onClose: () => void;
  onLogged: (details: { key: string; seconds: number; date: string }) => void;
};

function entriesFor(week: TempoWeek | null, date: string) {
  return week?.days.find((day) => day.date === date)?.entries ?? [];
}

export function LogTimeDialog({
  initialDate,
  initialStartMinutes,
  initialTicket,
  initialDurationSeconds,
  initialDescription,
  week,
  rounding,
  onClose,
  onLogged,
}: LogTimeDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [ticket, setTicket] = useState(() => initialTicket?.trim() ?? "");
  const [choices, setChoices] = useState<CachedTicket[]>([]);
  const [listOpen, setListOpen] = useState(() => !(initialTicket?.trim() ?? ""));
  const [durationText, setDurationText] = useState(() =>
    initialDurationSeconds != null && initialDurationSeconds >= 60
      ? formatDuration(initialDurationSeconds)
      : DEFAULT_DURATION,
  );
  const [date, setDate] = useState(initialDate);
  const [startMinutes, setStartMinutes] = useState(() =>
    initialStartMinutes ?? defaultStartMinutes(entriesFor(week, initialDate)),
  );
  const [startEdited, setStartEdited] = useState(initialStartMinutes !== undefined);
  const [description, setDescription] = useState(() => initialDescription ?? "");
  const [notice, setNotice] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const aliveRef = useRef(true);
  const sendingRef = useRef(false);

  const days = weekDates(initialDate);
  const rawSeconds = parseDuration(durationText);
  const durationSeconds =
    rawSeconds === null ? null : roundDurationSeconds(rawSeconds, rounding);
  const until =
    durationSeconds === null
      ? null
      : formatClock((startMinutes + Math.floor(durationSeconds / 60)) % 1440);
  const hint = rounding === 0 ? null : (notice ?? roundingHint(rounding));
  const normalisedTicket = ticket.trim().toUpperCase();

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") {
      try {
        if (!dialog.open) dialog.showModal();
      } catch {
        dialog.setAttribute("open", "");
      }
    }
    if (!dialog.open) dialog.setAttribute("open", "");
    return () => {
      try {
        if (dialog.open && typeof dialog.close === "function") dialog.close();
      } catch {
        // Already closed.
      }
      dialog.removeAttribute("open");
    };
  }, []);

  useEffect(() => {
    let live = true;
    commands
      .cachedTickets(ticket.trim(), 8)
      .then((result) => {
        if (!live) return;
        if (result.status === "ok") setChoices(result.data);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [ticket]);

  const close = () => {
    if (sendingRef.current) return;
    onClose();
  };

  const commitDuration = () => {
    if (rawSeconds === null) return;
    const rounded = roundDurationSeconds(rawSeconds, rounding);
    if (rounded !== rawSeconds) {
      const label = formatDuration(rounded);
      setDurationText(label);
      setNotice(`Rounded to ${label}`);
    } else {
      setNotice(null);
    }
  };

  const chooseDuration = (label: string) => {
    setDurationText(label);
    setNotice(null);
  };

  const chooseDay = (next: string) => {
    setDate(next);
    if (!startEdited) {
      setStartMinutes(defaultStartMinutes(entriesFor(week, next)));
    }
  };

  const changeStart = (value: string) => {
    const parsed = parseClock(value);
    if (parsed === null) return;
    setStartEdited(true);
    setStartMinutes(parsed);
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (sendingRef.current) return;
    if (!normalisedTicket) {
      setSendError("Enter a ticket key");
      return;
    }
    if (durationSeconds === null) {
      setSendError("Duration must be between 1 minute and 24 hours");
      return;
    }
    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    const result = await runCommand(() =>
      commands.logTime(normalisedTicket, {
        date,
        startTime: formatClock(startMinutes),
        seconds: durationSeconds,
        description,
      }),
    );
    if (!aliveRef.current) return;
    sendingRef.current = false;
    setSending(false);
    if (result.status === "ok") {
      onLogged({ key: normalisedTicket, seconds: durationSeconds, date });
    } else {
      setSendError(commandErrorMessage(result.error));
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="ts-dlg"
      aria-labelledby="ts-log-title"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          close();
        }
      }}
    >
      <form onSubmit={(event) => void submit(event)}>
        <div className="dlg-h">
          <h2 id="ts-log-title">Log time</h2>
        </div>
        <div className="dlg-b ts-dlg-b">
          <div className="field ts-picker">
            <label htmlFor="ts-log-ticket">Ticket</label>
            <input
              id="ts-log-ticket"
              className="inp"
              autoComplete="off"
              spellCheck={false}
              autoFocus
              placeholder="Key or summary"
              value={ticket}
              disabled={sending}
              onChange={(event) => {
                setTicket(event.target.value);
                setListOpen(true);
                setSendError(null);
              }}
              onFocus={() => setListOpen(true)}
            />
            {listOpen && choices.length > 0 ? (
              <ul className="ts-choices" aria-label="Cached tickets">
                {choices.map((choice) => (
                  <li key={choice.key}>
                    <button
                      type="button"
                      disabled={sending}
                      onClick={() => {
                        setTicket(choice.key);
                        setListOpen(false);
                        setSendError(null);
                      }}
                    >
                      <span
                        className="key"
                        style={spaceStyle(choice.spaceColour ?? "var(--text-3)")}
                      >
                        {choice.key}
                      </span>
                      <span className="ts-choice-summary">{choice.summary}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          <div className="field">
            <label htmlFor="ts-log-duration">Duration</label>
            <div className="ts-dlg-row">
              <input
                id="ts-log-duration"
                className="inp mono ts-dlg-dur"
                value={durationText}
                aria-invalid={durationSeconds === null ? "true" : undefined}
                spellCheck={false}
                readOnly={sending}
                onChange={(event) => {
                  setDurationText(event.target.value);
                  setNotice(null);
                  setSendError(null);
                }}
                onBlur={commitDuration}
              />
              <div className="tl-quick" role="group" aria-label="Quick durations">
                {QUICK.map((chip) => (
                  <button
                    key={chip.label}
                    type="button"
                    aria-pressed={durationSeconds === chip.seconds}
                    disabled={sending}
                    onClick={() => chooseDuration(chip.label)}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            </div>
            {hint ? <span className="muted ts-dlg-hint">{hint}</span> : null}
          </div>

          <div className="ts-dlg-row">
            <div className="field ts-dlg-day">
              <label htmlFor="ts-log-day">Day</label>
              <select
                id="ts-log-day"
                className="sel"
                value={date}
                disabled={sending}
                onChange={(event) => chooseDay(event.target.value)}
              >
                {days.map((day) => (
                  <option key={day} value={day}>
                    {formatDayOption(day)}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="ts-log-start">Start time</label>
              <input
                id="ts-log-start"
                className="inp mono ts-dlg-start"
                type="time"
                value={formatClock(startMinutes)}
                readOnly={sending}
                onChange={(event) => changeStart(event.target.value)}
              />
            </div>
            <span className="tl-until ts-dlg-until">
              {until === null ? "" : `until ${until}`}
            </span>
          </div>

          <div className="field">
            <label htmlFor="ts-log-description">Description</label>
            <input
              id="ts-log-description"
              className="inp"
              placeholder="What did you work on?"
              value={description}
              readOnly={sending}
              onChange={(event) => setDescription(event.target.value)}
            />
          </div>
        </div>
        <div className="dlg-f">
          <p className={sendError ? "ts-dlg-err" : undefined} role={sendError ? "alert" : undefined}>
            {sendError ?? ""}
          </p>
          <button type="button" className="btn" disabled={sending} onClick={close}>
            Cancel
          </button>
          <button
            type="submit"
            className="btn primary"
            disabled={sending || normalisedTicket === "" || durationSeconds === null}
            aria-busy={sending || undefined}
          >
            {sending ? <Spinner /> : <Icon name="clock" />}
            {durationSeconds === null ? "Log time" : `Log ${formatDuration(durationSeconds)}`}
          </button>
        </div>
      </form>
    </dialog>
  );
}
