import { useEffect, useRef, useState } from "react";
import type {
  CalendarConnection,
  ExternalItem,
  GitHubConnection,
  SpaceSummary,
} from "../bindings";
import { useCacheChanged } from "../data/hooks";
import { callCommand } from "./commands";

export type IntegrationLaneState = {
  calendarConnected: boolean | null;
  githubConnected: boolean | null;
  calendarItems: ExternalItem[];
  githubItems: ExternalItem[];
  loading: boolean;
};

type State = IntegrationLaneState & { date: string };

const INITIAL: State = {
  date: "",
  calendarConnected: null,
  githubConnected: null,
  calendarItems: [],
  githubItems: [],
  loading: true,
};

export function useIntegrationLane(date: string): IntegrationLaneState {
  const [state, setState] = useState<State>(INITIAL);
  const [tick, setTick] = useState(0);
  const seqRef = useRef(0);

  useCacheChanged((change) => {
    if (change.integrations === true) setTick((value) => value + 1);
  });

  useEffect(() => {
    let live = true;
    const seq = ++seqRef.current;
    const current = () => live && seq === seqRef.current;

    void (async () => {
      const [calendarConnection, githubConnection] = await Promise.all([
        callCommand<CalendarConnection | null>("calendarConnection"),
        callCommand<GitHubConnection | null>("githubConnection"),
      ]);
      if (!current()) return;
      const calendarConnected = Boolean(
        calendarConnection?.status === "ok" && calendarConnection.data !== null,
      );
      const githubConnected = Boolean(
        githubConnection?.status === "ok" && githubConnection.data !== null,
      );

      const [calendarResult, githubResult] = await Promise.all([
        calendarConnected
          ? callCommand<ExternalItem[]>("calendarEvents", date, date)
          : Promise.resolve(null),
        githubConnected
          ? callCommand<ExternalItem[]>("githubActivity", date, date)
          : Promise.resolve(null),
      ]);
      if (!current()) return;
      setState({
        date,
        calendarConnected,
        githubConnected,
        calendarItems: calendarResult?.status === "ok" ? calendarResult.data : [],
        githubItems: githubResult?.status === "ok" ? githubResult.data : [],
        loading: false,
      });
    })();

    return () => {
      live = false;
    };
  }, [date, tick]);

  if (state.date !== date) {
    return {
      calendarConnected: null,
      githubConnected: null,
      calendarItems: [],
      githubItems: [],
      loading: true,
    };
  }
  return {
    calendarConnected: state.calendarConnected,
    githubConnected: state.githubConnected,
    calendarItems: state.calendarItems,
    githubItems: state.githubItems,
    loading: state.loading,
  };
}

/** Space summaries for key colours, tolerant of minimal test mocks. */
export function useSpaceSummaries(): SpaceSummary[] {
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [tick, setTick] = useState(0);

  useCacheChanged((change) => {
    if (change.spaces === true) setTick((value) => value + 1);
  });

  useEffect(() => {
    let live = true;
    void callCommand<SpaceSummary[]>("spaces").then((result) => {
      if (!live) return;
      if (result?.status === "ok" && Array.isArray(result.data)) setSpaces(result.data);
    });
    return () => {
      live = false;
    };
  }, [tick]);

  return spaces;
}
