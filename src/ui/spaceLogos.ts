import { useSyncExternalStore } from "react";
import { commands, events } from "../bindings";

export type SpaceLogoMap = Readonly<Record<string, string>>;

const EMPTY: SpaceLogoMap = {};
const RELOAD_DELAY_MS = 300;

let logos: SpaceLogoMap = EMPTY;
const listeners = new Set<() => void>();
let generation = 0;
let live = false;
let loaded = false;
let loading = false;
let pendingReload = false;
let reloadTimer: ReturnType<typeof setTimeout> | null = null;
let unlisten: (() => void) | null = null;

function emit(): void {
  for (const listener of [...listeners]) listener();
}

async function load(force = false): Promise<void> {
  if (loading) {
    if (force) pendingReload = true;
    return;
  }
  if (loaded && !force) return;
  loading = true;
  const requestGeneration = generation;
  try {
    const result = await commands.spaceLogos();
    if (requestGeneration !== generation) return;
    if (result.status === "ok") {
      const next: Record<string, string> = {};
      for (const logo of result.data) {
        if (logo.key && logo.dataUrl) next[logo.key] = logo.dataUrl;
      }
      logos = next;
      loaded = true;
      emit();
    }
  } catch {
    // Keep the letter tiles; a later CacheChanged event can try again.
  } finally {
    if (requestGeneration === generation) {
      loading = false;
      if (pendingReload) {
        pendingReload = false;
        void load(true);
      }
    }
  }
}

async function attach(attachGeneration: number): Promise<void> {
  try {
    const off = await events.cacheChanged.listen((event) => {
      if (attachGeneration !== generation || !live || !event.payload.spaces) return;
      if (reloadTimer !== null) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        reloadTimer = null;
        void load(true);
      }, RELOAD_DELAY_MS);
    });
    if (typeof off !== "function") return;
    if (attachGeneration === generation && live) unlisten = off;
    else off();
  } catch {
    // No event bridge (for example a partial test mock): the initial load still works.
  }
}

function start(): void {
  generation += 1;
  const startGeneration = generation;
  live = true;
  loaded = false;
  loading = false;
  pendingReload = false;
  void load();
  void attach(startGeneration);
}

function stop(): void {
  generation += 1;
  live = false;
  loaded = false;
  loading = false;
  pendingReload = false;
  if (reloadTimer !== null) {
    clearTimeout(reloadTimer);
    reloadTimer = null;
  }
  if (unlisten) {
    unlisten();
    unlisten = null;
  }
  logos = EMPTY;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) start();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) stop();
  };
}

function getSnapshot(): SpaceLogoMap {
  return logos;
}

/**
 * One shared cache of Space logo data URLs. Mounting any number of components
 * makes one command call and one `CacheChanged` listener; the last unmount
 * removes the listener, clears timers and forgets the cache so a different
 * site never sees old logos.
 */
export function useSpaceLogos(): SpaceLogoMap {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Clears the shared cache and listeners between tests. */
export function resetSpaceLogosForTests(): void {
  stop();
  listeners.clear();
}
