import { useEffect, useRef, useState } from "react";
import {
  commands,
  type CommandError,
  type Ticket,
  type UserRef,
} from "../bindings";
import type { useOptionalToast } from "../shell/Toast";
import { commandErrorMessage, runCommand } from "./actions/errors";
import { publishTicketUpdate } from "./ticketUpdates";

export type Toast = ReturnType<typeof useOptionalToast>;

/** When an editor closes and focus was lost with it (Escape, or the focused
 * control went away), puts focus back on the field's value button. */
export function useFocusBack(editing: boolean) {
  const ref = useRef<HTMLElement>(null);
  const wasEditing = useRef(false);
  useEffect(() => {
    if (wasEditing.current && !editing) {
      const active = document.activeElement;
      if (active === null || active === document.body) {
        ref.current?.querySelector<HTMLElement>("button.dl-val")?.focus();
      }
    }
    wasEditing.current = editing;
  }, [editing]);
  return ref;
}

/** Keeps the value row at the height it had before an editor replaced its
 * contents, so a wrapped value never shifts the fields below while editing. */
export function useRowLock(editing: boolean) {
  const ref = useFocusBack(editing);
  const [height, setHeight] = useState<number | null>(null);
  const lock = () => {
    const measured = ref.current?.getBoundingClientRect().height ?? 0;
    setHeight(measured > 0 ? Math.ceil(measured) : null);
  };
  const clear = () => {
    setHeight(null);
  };
  const style = editing && height !== null ? { minHeight: `${height}px` } : undefined;
  return [ref, style, lock, clear] as const;
}

export function useAliveRef() {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  return alive;
}

export function showUndo(
  toast: Toast,
  key: string,
  message: string,
  undo: () => Promise<{ status: "ok"; data: Ticket } | { status: "error"; error: CommandError }>,
  alive: { current: boolean },
  onTicket: (ticket: Ticket) => void,
  mapError?: (error: unknown) => string,
): void {
  toast?.show(message, () => {
    void runCommand(undo).then((result) => {
      if (result.status === "ok") {
        publishTicketUpdate(result.data);
        if (alive.current) onTicket(result.data);
      } else {
        const reason = mapError ? mapError(result.error) : commandErrorMessage(result.error);
        toast.show(`Couldn't undo ${key}: ${reason}`);
      }
    });
  });
}

// ---- People search hooks ------------------------------------------------

type UserSearchState = {
  users: UserRef[] | null;
  loading: boolean;
  error: string | null;
  reset: () => void;
  start: () => void;
};

function useUserSearch(
  editing: boolean,
  query: string,
  alive: { current: boolean },
  search: (trimmed: string) => Promise<
    { status: "ok"; data: UserRef[] } | { status: "error"; error: CommandError }
  >,
): UserSearchState {
  const fetcher = useRef(search);
  useEffect(() => {
    fetcher.current = search;
  });
  const seq = useRef(0);
  const [users, setUsers] = useState<UserRef[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!editing) {
      seq.current += 1;
      return;
    }
    const trimmed = query.trim();
    // Find users needs a query; the list waits for typing.
    if (trimmed === "") {
      seq.current += 1;
      return;
    }
    const mine = ++seq.current;
    let live = true;
    const timer = window.setTimeout(() => {
      fetcher
        .current(trimmed)
        .then((result) => {
          if (!live || !alive.current || mine !== seq.current) return;
          setLoading(false);
          if (result.status === "ok") {
            setUsers(result.data);
            setError(null);
          } else {
            setUsers([]);
            setError(commandErrorMessage(result.error));
          }
        })
        .catch((reason: unknown) => {
          if (!live || !alive.current || mine !== seq.current) return;
          setLoading(false);
          setUsers([]);
          setError(commandErrorMessage(reason));
        });
    }, 250);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [editing, query, alive]);

  const reset = () => {
    seq.current += 1;
    setUsers(null);
    setLoading(false);
    setError(null);
  };

  const start = () => {
    seq.current += 1;
    setUsers(null);
    setLoading(true);
    setError(null);
  };

  return { users, loading, error, reset, start };
}

/** Find users (Atlassian accounts plus customers): the same search Approvers uses. */
export function usePeopleSearch(
  editing: boolean,
  query: string,
  alive: { current: boolean },
): UserSearchState {
  return useUserSearch(editing, query, alive, (trimmed) => commands.reporterUsers(trimmed));
}
