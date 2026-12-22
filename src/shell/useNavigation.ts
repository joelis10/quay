import { useCallback, useEffect, useRef, useState } from "react";
import {
  back as backHistory,
  createHistory,
  forward as forwardHistory,
  navigate as navigateHistory,
  peekBack,
  peekForward,
  type HistoryState,
  type LocationCheck,
} from "./history";

type UseNavigationOptions = {
  activeId: string;
  setActiveId: (next: string) => void;
  ready: boolean;
  exists?: LocationCheck;
};

const alwaysValid: LocationCheck = () => true;

export function useNavigation({
  activeId,
  setActiveId,
  ready,
  exists = alwaysValid,
}: UseNavigationOptions) {
  const [history, setHistory] = useState<HistoryState>(() => createHistory(activeId));
  const historyRef = useRef(history);
  const latest = useRef({ activeId, exists });
  const seeded = useRef(false);

  useEffect(() => {
    latest.current = { activeId, exists };
  });

  useEffect(() => {
    if (!ready || seeded.current) return;
    seeded.current = true;
    // Restoring the remembered location at startup does not create history.
    const restored = createHistory(latest.current.activeId);
    historyRef.current = restored;
    setHistory(restored);
  }, [ready]);

  const currentState = useCallback((): HistoryState => {
    const state = historyRef.current;
    const current = latest.current.activeId;
    return state.current === current ? state : { ...state, current };
  }, []);

  const commit = useCallback((next: HistoryState) => {
    historyRef.current = next;
    setHistory(next);
  }, []);

  const navigate = useCallback(
    (id: string) => {
      const state = currentState();
      if (state.current === id) return;
      commit(navigateHistory(state, id));
      setActiveId(id);
    },
    [commit, currentState, setActiveId],
  );

  const back = useCallback(() => {
    const state = currentState();
    const next = backHistory(state, latest.current.exists);
    commit(next);
    if (next.current !== null && next.current !== state.current) setActiveId(next.current);
  }, [commit, currentState, setActiveId]);

  const forward = useCallback(() => {
    const state = currentState();
    const next = forwardHistory(state, latest.current.exists);
    commit(next);
    if (next.current !== null && next.current !== state.current) setActiveId(next.current);
  }, [commit, currentState, setActiveId]);

  const live = history.current === activeId ? history : { ...history, current: activeId };
  const backTarget = peekBack(live, exists);
  const forwardTarget = peekForward(live, exists);

  return {
    navigate,
    back,
    forward,
    canBack: backTarget !== null,
    canForward: forwardTarget !== null,
    backTarget,
    forwardTarget,
  };
}
