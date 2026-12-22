import type { QuickActionPlan, QuickActionPreset } from "../bindings";

/**
 * Remembers what a preset would do, so pots and the Quick actions menu can
 * show it at once the next time.
 *
 * - Per ticket: the whole plan, for a few minutes (a ticket's status and
 *   fields can change, so it doesn't live long).
 * - Per Space: a blocked reason ("No Resolved status in ..."), which usually
 *   holds for every ticket in that Space. It only greys a pot until the
 *   ticket's own plan arrives; drops always wait for the real plan.
 *
 * Both are in memory and bounded. A preset edit changes its fingerprint, so
 * old entries stop matching.
 */

export const TICKET_PLAN_TTL_MS = 5 * 60_000;
export const SPACE_BLOCK_TTL_MS = 30 * 60_000;
const MAX_ENTRIES = 300;

type Stamped<T> = { value: T; at: number };

const ticketPlans = new Map<string, Stamped<QuickActionPlan>>();
const spaceBlocks = new Map<string, Stamped<string>>();

/** Changes whenever the preset's behaviour changes. */
export function presetFingerprint(preset: QuickActionPreset): string {
  return JSON.stringify([preset.id, preset.changes, preset.spaces]);
}

function ticketKey(ticket: string, preset: QuickActionPreset): string {
  return `${ticket.toUpperCase()}|${presetFingerprint(preset)}`;
}

function spaceKey(space: string, preset: QuickActionPreset): string {
  return `${space.toUpperCase()}|${presetFingerprint(preset)}`;
}

function put<T>(map: Map<string, Stamped<T>>, key: string, value: T, now: number) {
  map.delete(key);
  map.set(key, { value, at: now });
  while (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function get<T>(map: Map<string, Stamped<T>>, key: string, ttl: number, now: number): T | null {
  const entry = map.get(key);
  if (!entry) return null;
  if (now - entry.at > ttl) {
    map.delete(key);
    return null;
  }
  return entry.value;
}

export function rememberPlan(
  ticket: string,
  space: string | null | undefined,
  preset: QuickActionPreset,
  plan: QuickActionPlan,
  now = Date.now(),
) {
  put(ticketPlans, ticketKey(ticket, preset), plan, now);
  if (!space) return;
  if (plan.blockedReason) put(spaceBlocks, spaceKey(space, preset), plan.blockedReason, now);
  else spaceBlocks.delete(spaceKey(space, preset));
}

export function cachedPlan(ticket: string, preset: QuickActionPreset, now = Date.now()) {
  return get(ticketPlans, ticketKey(ticket, preset), TICKET_PLAN_TTL_MS, now);
}

export function cachedSpaceBlock(
  space: string | null | undefined,
  preset: QuickActionPreset,
  now = Date.now(),
): string | null {
  if (!space) return null;
  return get(spaceBlocks, spaceKey(space, preset), SPACE_BLOCK_TTL_MS, now);
}

/** After a run or undo the ticket has changed, so its plans are stale. */
export function forgetTicket(ticket: string) {
  const prefix = `${ticket.toUpperCase()}|`;
  for (const key of [...ticketPlans.keys()]) if (key.startsWith(prefix)) ticketPlans.delete(key);
}

/** Tests only. */
export function clearPlanCache() {
  ticketPlans.clear();
  spaceBlocks.clear();
}
