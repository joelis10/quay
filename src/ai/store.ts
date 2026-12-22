import { useSyncExternalStore } from "react";

export type Store<T extends object> = {
  get: () => T;
  set: (next: Partial<T> | ((current: T) => T)) => void;
  subscribe: (listener: () => void) => () => void;
};

export function createStore<T extends object>(initial: T): Store<T> {
  let state = initial;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    get: () => state,
    set: (next) => {
      state = typeof next === "function" ? (next as (current: T) => T)(state) : { ...state, ...next };
      notify();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function useStore<T extends object>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
