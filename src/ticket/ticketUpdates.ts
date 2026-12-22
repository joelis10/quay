import type { Ticket } from "../bindings";

type Listener = (ticket: Ticket) => void;

const listeners = new Map<string, Set<Listener>>();

function normaliseKey(key: string): string {
  return key.trim().toUpperCase();
}

/** Delivers a written or undone ticket to the open ticket view for that key,
 * even when the component that started the write has unmounted. */
export function publishTicketUpdate(ticket: Ticket): void {
  const key = normaliseKey(ticket.issue.key);
  for (const listener of listeners.get(key) ?? []) listener(ticket);
}

export function subscribeTicketUpdates(key: string, listener: Listener): () => void {
  const normalised = normaliseKey(key);
  const current = listeners.get(normalised) ?? new Set<Listener>();
  current.add(listener);
  listeners.set(normalised, current);
  return () => {
    current.delete(listener);
    // Only drop the key's set if it is still this one; a second call after
    // the key was subscribed again must not remove the new listeners.
    if (current.size === 0 && listeners.get(normalised) === current) listeners.delete(normalised);
  };
}
