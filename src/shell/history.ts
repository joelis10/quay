export const HISTORY_LIMIT = 50;

export type HistoryState = {
  current: string | null;
  back: string[];
  forward: string[];
};

export type LocationCheck = (id: string) => boolean;

const alwaysValid: LocationCheck = () => true;

export function createHistory(current: string | null = null): HistoryState {
  return { current, back: [], forward: [] };
}

function pushCapped(stack: string[], id: string): string[] {
  const cleaned: string[] = [];
  for (const entry of stack) {
    if (cleaned[cleaned.length - 1] !== entry) cleaned.push(entry);
  }
  if (cleaned[cleaned.length - 1] !== id) cleaned.push(id);
  return cleaned.length > HISTORY_LIMIT ? cleaned.slice(cleaned.length - HISTORY_LIMIT) : cleaned;
}

export function navigate(state: HistoryState, id: string): HistoryState {
  if (state.current === id) return state;
  const back =
    state.current === null ? [...state.back] : pushCapped(state.back, state.current);
  return { current: id, back, forward: [] };
}

export function back(state: HistoryState, isValid: LocationCheck = alwaysValid): HistoryState {
  const nextBack = [...state.back];
  let nextForward = [...state.forward];
  let current = state.current;

  while (nextBack.length > 0) {
    const target = nextBack.pop();
    if (target === undefined) break;
    if (target === current) continue;
    if (!isValid(target)) continue;
    if (current !== null) nextForward = pushCapped(nextForward, current);
    current = target;
    return { current, back: nextBack, forward: nextForward };
  }

  return { current, back: nextBack, forward: nextForward };
}

export function forward(state: HistoryState, isValid: LocationCheck = alwaysValid): HistoryState {
  const nextForward = [...state.forward];
  let nextBack = [...state.back];
  let current = state.current;

  while (nextForward.length > 0) {
    const target = nextForward.pop();
    if (target === undefined) break;
    if (target === current) continue;
    if (!isValid(target)) continue;
    if (current !== null) nextBack = pushCapped(nextBack, current);
    current = target;
    return { current, back: nextBack, forward: nextForward };
  }

  return { current, back: nextBack, forward: nextForward };
}

export function peekBack(state: HistoryState, isValid: LocationCheck = alwaysValid): string | null {
  for (let index = state.back.length - 1; index >= 0; index -= 1) {
    const id = state.back[index];
    if (id === undefined || id === state.current) continue;
    if (isValid(id)) return id;
  }
  return null;
}

export function peekForward(
  state: HistoryState,
  isValid: LocationCheck = alwaysValid,
): string | null {
  for (let index = state.forward.length - 1; index >= 0; index -= 1) {
    const id = state.forward[index];
    if (id === undefined || id === state.current) continue;
    if (isValid(id)) return id;
  }
  return null;
}
