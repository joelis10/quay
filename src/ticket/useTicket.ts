import { useCallback, useEffect, useRef, useState } from "react";
import { commands, events, type CommandError, type Ticket } from "../bindings";
import { errorText } from "../data/hooks";
import { subscribeTicketUpdates } from "./ticketUpdates";

function messageFor(reason: unknown): string {
  if (reason && typeof reason === "object" && "kind" in reason) {
    return errorText(reason as CommandError);
  }
  // Not a command error: an invoke or JS failure. Show it so it can be fixed.
  console.error("ticket", reason);
  return reason instanceof Error ? reason.message : String(reason ?? "Something went wrong");
}

type TicketState = {
  key: string;
  ticket: Ticket | null;
  refreshing: boolean;
  error: string | null;
};

export type TicketData = {
  ticket: Ticket | null;
  setTicket: (ticket: Ticket | null) => void;
  refreshing: boolean;
  error: string | null;
  refresh: () => void;
};

/** A returned ticket older than the one already shown is ignored. The issue's
 * `updated` decides; `fetchedAt` breaks ties. */
export function isFresherTicket(candidate: Ticket, current: Ticket): boolean {
  if (candidate.issue.updated !== current.issue.updated) {
    return candidate.issue.updated > current.issue.updated;
  }
  return (candidate.fetchedAt ?? -1) >= (current.fetchedAt ?? -1);
}

export function applyTicket(current: Ticket | null, next: Ticket | null): Ticket | null {
  if (!next) return current;
  if (!current || current.issue.key !== next.issue.key) return next;
  return isFresherTicket(next, current) ? next : current;
}

export function useTicket(key: string): TicketData {
  const [state, setState] = useState<TicketState>(() => ({
    key,
    ticket: null,
    refreshing: true,
    error: null,
  }));
  const seq = useRef(0);

  if (state.key !== key) {
    setState({ key, ticket: null, refreshing: true, error: null });
  }

  const setTicket = useCallback((next: Ticket | null) => {
    setState((current) => ({ ...current, ticket: applyTicket(current.ticket, next) }));
  }, []);

  const refresh = useCallback(() => {
    const current = ++seq.current;
    setState((previous) => ({ ...previous, refreshing: true }));
    commands
      .refreshTicket(key)
      .then((result) => {
        if (current !== seq.current) return;
        if (result.status === "ok") {
          if (result.data) {
            const data = result.data;
            setState((previous) => ({
              ...previous,
              ticket: applyTicket(previous.ticket, data),
              error: null,
            }));
          } else {
            setState((previous) => ({ ...previous, error: "Ticket not found" }));
          }
        } else {
          setState((previous) => ({ ...previous, error: messageFor(result.error) }));
        }
      })
      .catch((reason: unknown) => {
        if (current !== seq.current) return;
        setState((previous) => ({ ...previous, error: messageFor(reason) }));
      })
      .finally(() => {
        if (current === seq.current) {
          setState((previous) => ({ ...previous, refreshing: false }));
        }
      });
  }, [key]);

  useEffect(() => {
    let live = true;
    const current = ++seq.current;

    const open = async () => {
      try {
        const cached = await commands.ticket(key);
        if (!live || current !== seq.current) return;
        if (cached.status === "ok") {
          if (cached.data) {
            const data = cached.data;
            setState((previous) => ({ ...previous, ticket: applyTicket(previous.ticket, data) }));
          }
        } else {
          setState((previous) => ({ ...previous, error: messageFor(cached.error) }));
        }
      } catch (reason) {
        if (live && current === seq.current) {
          setState((previous) => ({ ...previous, error: messageFor(reason) }));
        }
      }
      if (!live || current !== seq.current) return;

      try {
        const fresh = await commands.refreshTicket(key);
        if (!live || current !== seq.current) return;
        if (fresh.status === "ok") {
          if (fresh.data) {
            const data = fresh.data;
            setState((previous) => ({
              ...previous,
              ticket: applyTicket(previous.ticket, data),
              error: null,
            }));
          } else {
            setState((previous) => ({ ...previous, error: "Ticket not found" }));
          }
        } else {
          setState((previous) => ({ ...previous, error: messageFor(fresh.error) }));
        }
      } catch (reason) {
        if (live && current === seq.current) {
          setState((previous) => ({ ...previous, error: messageFor(reason) }));
        }
      } finally {
        if (live && current === seq.current) {
          setState((previous) => ({ ...previous, refreshing: false }));
        }
      }
    };
    void open();

    return () => {
      live = false;
    };
  }, [key]);

  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | null = null;
    events.cacheChanged
      .listen((event) => {
        if (!live || (!event.payload.keys.includes(key) && !event.payload.spaces)) return;
        commands
          .ticket(key)
          .then((result) => {
            if (!live) return;
            if (result.status === "ok") {
              if (result.data) {
                const data = result.data;
                setState((previous) => ({ ...previous, ticket: applyTicket(previous.ticket, data) }));
              }
            } else {
              setState((previous) => ({ ...previous, error: messageFor(result.error) }));
            }
          })
          .catch(() => {});
      })
      .then((fn) => {
        if (live) unlisten = fn;
        else {
          try {
            fn();
          } catch {
            // Already unlistened.
          }
        }
      })
      .catch(() => {});
    return () => {
      live = false;
      if (unlisten) {
        const fn = unlisten;
        unlisten = null;
        try {
          fn();
        } catch {
          // Already unlistened.
        }
      }
    };
  }, [key]);

  useEffect(() => {
    let live = true;
    const unsubscribe = subscribeTicketUpdates(key, (next) => {
      if (!live) return;
      setState((previous) => ({ ...previous, ticket: applyTicket(previous.ticket, next) }));
    });
    return () => {
      live = false;
      unsubscribe();
    };
  }, [key]);

  return {
    ticket: state.ticket,
    setTicket,
    refreshing: state.refreshing,
    error: state.error,
    refresh,
  };
}
