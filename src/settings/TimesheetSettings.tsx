import { useEffect, useRef, useState } from "react";
import { commands, TEMPO_DAILY_TARGET_DEFAULT } from "../bindings";
import { useUiState } from "../data/hooks";
import { WEEKDAY_SHORT } from "../timesheet/date";
import {
  normaliseRounding,
  normaliseWorkingDays,
  ROUNDING_KEY,
  ROUNDING_OPTIONS,
  WORKING_DAYS_KEY,
  type RoundingMinutes,
} from "../timesheet/settings";
import { hoursValue } from "../tempo/format";
import {
  ActivityRulesBlock,
  BrowsersBlock,
  TrackingSettingsBlock,
  TrackingSettingsProvider,
} from "./TrackingSettings";
import "../styles/timesheet.css";

function DailyTargetField() {
  const [text, setText] = useState(() => hoursValue(TEMPO_DAILY_TARGET_DEFAULT));
  const secondsRef = useRef<number>(TEMPO_DAILY_TARGET_DEFAULT);
  const dirtyRef = useRef(false);
  const liveRef = useRef(true);

  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);

  useEffect(() => {
    commands
      .tempoDailyTarget()
      .then((result) => {
        if (!liveRef.current || result.status !== "ok") return;
        secondsRef.current = result.data;
        if (!dirtyRef.current) setText(hoursValue(result.data));
      })
      .catch(() => {});
  }, []);

  const save = () => {
    const raw = text.trim();
    if (raw === "") {
      setText(hoursValue(secondsRef.current));
      return;
    }
    const hours = Number(raw);
    if (!Number.isFinite(hours)) {
      setText(hoursValue(secondsRef.current));
      return;
    }
    const clamped = Math.min(24, Math.max(0, hours));
    const seconds = Math.round(clamped * 3600);
    const previous = secondsRef.current;
    dirtyRef.current = false;
    setText(hoursValue(seconds));
    if (seconds === previous) return;
    secondsRef.current = seconds;
    const revert = () => {
      if (!liveRef.current) return;
      secondsRef.current = previous;
      if (!dirtyRef.current) setText(hoursValue(previous));
    };
    commands
      .setTempoDailyTarget(seconds)
      .then((result) => {
        if (result.status !== "ok") revert();
      })
      .catch(revert);
  };

  return (
    <div className="opt tempo-target">
      <div className="txt">
        <label htmlFor="tempo-daily-target">Daily target</label>
      </div>
      <span className="tempo-hours-wrap">
        <input
          id="tempo-daily-target"
          className="inp num tempo-hours"
          type="number"
          min={0}
          max={24}
          step={0.25}
          value={text}
          onChange={(event) => {
            dirtyRef.current = true;
            setText(event.target.value);
          }}
          onBlur={save}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              save();
            } else if (event.key === "Escape") {
              event.preventDefault();
              dirtyRef.current = false;
              setText(hoursValue(secondsRef.current));
            }
          }}
        />
        <span className="muted">hours</span>
      </span>
    </div>
  );
}

export function TimesheetSettings() {
  const [storedWorkingDays, setWorkingDays] = useUiState<unknown>(
    WORKING_DAYS_KEY,
    [0, 1, 2, 3, 4],
  );
  const [storedRounding, setRounding] = useUiState<unknown>(ROUNDING_KEY, 5);
  const workingDays = normaliseWorkingDays(storedWorkingDays);
  const rounding = normaliseRounding(storedRounding);

  const toggleDay = (index: number) => {
    const active = workingDays.includes(index);
    if (active && workingDays.length === 1) return;
    const next = active
      ? workingDays.filter((day) => day !== index)
      : [...workingDays, index].sort((a, b) => a - b);
    setWorkingDays(next);
  };

  const chooseRounding = (value: string) => {
    const parsed = Number(value);
    setRounding(normaliseRounding(parsed));
  };

  return (
    <>
      <header>
        <h2 id="tracking-title">Timesheet</h2>
      </header>
      <div className="box">
        <DailyTargetField />
        <div className="opt ts-setting-days">
          <div className="txt">
            <b id="ts-working-days-label">Working days</b>
          </div>
          <div className="seg" role="group" aria-labelledby="ts-working-days-label">
            {WEEKDAY_SHORT.map((label, index) => {
              const active = workingDays.includes(index);
              return (
                <button
                  key={label}
                  type="button"
                  aria-pressed={active}
                  disabled={active && workingDays.length === 1}
                  title={
                    active && workingDays.length === 1
                      ? "Keep at least one working day"
                      : undefined
                  }
                  onClick={() => toggleDay(index)}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>
        <div className="opt">
          <div className="txt">
            <b>Round to</b>
          </div>
          <select
            className="sel"
            aria-label="Round to"
            value={String(rounding)}
            onChange={(event) => chooseRounding(event.target.value)}
          >
            {ROUNDING_OPTIONS.map((option: RoundingMinutes) => (
              <option key={option} value={String(option)}>
                {option === 0 ? "Don't round" : `${option} min`}
              </option>
            ))}
          </select>
        </div>
      </div>
      <TrackingSettingsProvider>
        <TrackingSettingsBlock />
        <ActivityRulesBlock />
        <BrowsersBlock />
      </TrackingSettingsProvider>
    </>
  );
}
