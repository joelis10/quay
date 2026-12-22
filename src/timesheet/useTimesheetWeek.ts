import { useCallback, useEffect, useRef, useState } from "react";
import { commands, type CommandError, type TempoWeek } from "../bindings";
import { useCacheChanged } from "../data/hooks";
import { asCommandError } from "../ticket/actions/errors";

export type TimesheetWeekState = {
  /** `null` until the Tempo connection is known. */
  connected: boolean | null;
  week: TempoWeek | null;
  loading: boolean;
  error: CommandError | null;
  reload: () => void;
};

type State = {
  date: string;
  connected: boolean | null;
  week: TempoWeek | null;
  loading: boolean;
  error: CommandError | null;
};

export function useTimesheetWeek(date: string): TimesheetWeekState {
  const [state, setState] = useState<State>({
    date,
    connected: null,
    week: null,
    loading: true,
    error: null,
  });
  const [tick, setTick] = useState(0);
  const loadSeq = useRef(0);

  useCacheChanged((change) => {
    if (change.worklogs === true) setTick((value) => value + 1);
  });

  useEffect(() => {
    let live = true;
    const seq = ++loadSeq.current;

    const current = () => live && seq === loadSeq.current;

    void (async () => {
      let connectionResult;
      try {
        connectionResult = await commands.tempoConnection();
      } catch (reason: unknown) {
        if (current()) {
          setState({
            date,
            connected: null,
            week: null,
            loading: false,
            error: asCommandError(reason),
          });
        }
        return;
      }
      if (!current()) return;
      if (connectionResult.status !== "ok") {
        setState({
          date,
          connected: null,
          week: null,
          loading: false,
          error: connectionResult.error,
        });
        return;
      }
      if (connectionResult.data === null) {
        setState({ date, connected: false, week: null, loading: false, error: null });
        return;
      }
      setState((previous) => ({
        ...previous,
        date,
        connected: true,
        loading: true,
        error: null,
      }));

      let weekResult;
      try {
        weekResult = await commands.tempoWeek(date);
      } catch (reason: unknown) {
        if (current()) {
          setState({
            date,
            connected: true,
            week: null,
            loading: false,
            error: asCommandError(reason),
          });
        }
        return;
      }
      if (!current()) return;
      if (weekResult.status === "ok") {
        setState({
          date,
          connected: true,
          week: weekResult.data,
          loading: false,
          error: null,
        });
      } else {
        setState({
          date,
          connected: true,
          week: null,
          loading: false,
          error: weekResult.error,
        });
      }
    })();

    return () => {
      live = false;
    };
  }, [date, tick]);

  const reload = useCallback(() => {
    setState((previous) => ({ ...previous, loading: true, error: null }));
    setTick((value) => value + 1);
  }, []);

  return {
    connected: state.date === date ? state.connected : null,
    week: state.date === date ? state.week : null,
    loading: state.loading || state.date !== date,
    error: state.date === date ? state.error : null,
    reload,
  };
}
