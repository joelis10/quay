import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import {
  commands,
  events,
  type IssueType,
  type SpaceTicketRow,
} from "../bindings";
import { statusColour } from "../dashboard/TicketPanel";
import { Avatar } from "../ui/Avatar";
import { formatInitials } from "./format";
import "../styles/childTickets.css";

/**
 * Child tickets of a parent work item (an Epic or any type above the normal
 * level), shown below the ticket's Description. Fetched only for parent types;
 * the section hides itself when there are no children or the fetch fails.
 */

export type ChildTicketsProps = {
  ticketKey: string;
  /** The issue's type; only hierarchyLevel >= 1 fetches children. */
  issueType?: IssueType | null;
  /** The ticket's last full fetch time; a change refetches the children. */
  fetchedAt?: number | null;
  /** Opens a child ticket inside Quay through the existing navigation. */
  onOpenTicket?: (key: string) => void;
};

type Children = { rows: SpaceTicketRow[]; total: number; done: number };

type ChildrenState =
  { phase: "loading" } | ({ phase: "ready" } & Children) | { phase: "hidden" };

/**
 * The last children seen per parent, so going back to an Epic shows them at
 * once while they refresh. Parents with none are remembered too, so the
 * section never appears for them. Oldest entries go first past the cap.
 */
const seen = new Map<string, Children | null>();
const SEEN_CAP = 50;

function remember(key: string, children: Children | null) {
  seen.delete(key);
  seen.set(key, children);
  while (seen.size > SEEN_CAP) {
    const oldest = seen.keys().next().value;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
}

function initialState(key: string): ChildrenState {
  const known = seen.get(key);
  if (known === undefined) return { phase: "loading" };
  return known ? { phase: "ready", ...known } : { phase: "hidden" };
}

/** Forgets the remembered children; for tests. */
export function forgetChildTickets() {
  seen.clear();
}

/** The page's gap between sections, which the section takes up as it opens. */
const FLOW_GAP = 12;
const OPEN_MS = 240;

export function ChildTickets({
  ticketKey,
  issueType,
  fetchedAt,
  onOpenTicket,
}: ChildTicketsProps) {
  const isParent = (issueType?.hierarchyLevel ?? 0) >= 1;
  // Remounted per ticket (keyed by TicketView), so this reads the right key.
  const [state, setState] = useState<ChildrenState>(() =>
    initialState(ticketKey),
  );
  // Shown at mount from what was seen before: no opening animation.
  const shownAtMount = useRef(state.phase === "ready");
  const sectionRef = useRef<HTMLElement | null>(null);

  const seq = useRef(0);
  const inFlight = useRef<string | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const [height, setHeight] = useState<number | null>(null);

  const load = useCallback(() => {
    // A refresh can fire both cacheChanged and the fetchedAt change; one
    // request is enough while the previous one is still in flight.
    if (inFlight.current === ticketKey) return;
    inFlight.current = ticketKey;
    const current = ++seq.current;
    commands
      .ticketChildren(ticketKey)
      .then((result) => {
        if (current !== seq.current) return;
        if (
          result.status === "ok" &&
          result.data &&
          result.data.rows.length > 0
        ) {
          const { rows, total, done } = result.data;
          remember(ticketKey, { rows, total, done });
          setState({ phase: "ready", rows, total, done });
        } else {
          if (result.status === "ok") remember(ticketKey, null);
          // A failed refresh keeps children already on screen.
          setState((previous) =>
            result.status === "ok" || previous.phase !== "ready"
              ? { phase: "hidden" }
              : previous,
          );
        }
      })
      .catch(() => {
        if (current !== seq.current) return;
        setState((previous) =>
          previous.phase === "ready" ? previous : { phase: "hidden" },
        );
      })
      .finally(() => {
        if (inFlight.current === ticketKey && current === seq.current) {
          inFlight.current = null;
        }
      });
  }, [ticketKey]);

  useEffect(() => {
    if (!isParent) {
      seq.current += 1;
      inFlight.current = null;
      return;
    }
    load();
  }, [isParent, ticketKey, fetchedAt, load]);

  // Refresh the children when the ticket changes in the cache (for example a
  // refresh or a sync). Unlistened and invalidated on unmount.
  useEffect(() => {
    if (!isParent) return;
    let live = true;
    let unlisten: (() => void) | null = null;
    events.cacheChanged
      .listen((event) => {
        if (!live) return;
        if (event.payload.keys.includes(ticketKey)) load();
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
  }, [isParent, ticketKey, load]);

  // Nothing shows until there are children, so a parent without any never
  // flashes an empty section.
  const visible = isParent && state.phase === "ready";

  // When children arrive after the page, the section opens from nothing:
  // height, the gap above it and opacity grow together, so the content below
  // slides down instead of jumping. Reduced motion shows it at once.
  useLayoutEffect(() => {
    const section = sectionRef.current;
    if (!visible || !section || shownAtMount.current) return;
    shownAtMount.current = true;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const target = section.getBoundingClientRect().height;
    if (!(target > 0) || typeof section.animate !== "function") return;
    const animation = section.animate(
      [
        { height: "0px", marginTop: `${-FLOW_GAP}px`, opacity: 0 },
        { height: `${target}px`, marginTop: "0px", opacity: 1 },
      ],
      { duration: OPEN_MS, easing: "cubic-bezier(.2, .7, .2, 1)" },
    );
    return () => animation.cancel();
  }, [visible]);

  // Keep the wrapper at the content's measured height so rows arriving animate
  // the section smoothly from the 2 outline rows to its real size. Reduced
  // motion turns the transition off in CSS.
  useLayoutEffect(() => {
    const inner = innerRef.current;
    if (!inner) return;
    const measure = () => {
      const next = inner.getBoundingClientRect().height;
      if (next > 0)
        setHeight((previous) => (previous === next ? previous : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(inner);
    return () => observer.disconnect();
  }, [visible, state]);

  if (!visible) return null;

  const rows = state.phase === "ready" ? state.rows : [];
  const total = state.phase === "ready" ? state.total : 0;
  // Across all children, not only the rows shown when capped.
  const done = state.phase === "ready" ? state.done : 0;

  const open = (key: string) => {
    onOpenTicket?.(key);
  };

  const onRowKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    key: string,
  ) => {
    if (event.key === "Enter") {
      event.preventDefault();
      open(key);
    }
  };

  return (
    <section className="ct" aria-labelledby="ct-h" ref={sectionRef}>
      <div className="ct-head">
        <h2 className="ct-h" id="ct-h">
          Child tickets
        </h2>
        {state.phase === "ready" ? (
          <span className="ct-count">
            {done} of {Math.max(total, rows.length)} done
          </span>
        ) : null}
      </div>
      <div className="ct-body" style={height != null ? { height } : undefined}>
        <div className="ct-inner" ref={innerRef}>
          <ul className="ct-list">
            {rows.map((row) => (
              <li key={row.key}>
                <button
                  type="button"
                  className="ct-row"
                  onClick={() => open(row.key)}
                  onKeyDown={(event) => onRowKeyDown(event, row.key)}
                >
                  <span className="ct-type" title={row.issueType ?? undefined}>
                    {row.issueType ?? "None"}
                  </span>
                  <span className="ct-key">{row.key}</span>
                  <span className="ct-summary" title={row.summary}>
                    {row.summary}
                  </span>
                  <span className="ct-status">
                    <span
                      className="ct-pill"
                      style={
                        { "--sc": statusColour(row.status) } as CSSProperties
                      }
                      title={row.status.name}
                    >
                      {row.status.name}
                    </span>
                  </span>
                  <span className="ct-assignee">
                    {row.assignee ? (
                      <Avatar
                        label={formatInitials(row.assignee.displayName)}
                        url={row.assignee.avatarUrl}
                        title={row.assignee.displayName}
                        named
                      />
                    ) : (
                      <span
                        className="av empty"
                        role="img"
                        aria-label="Unassigned"
                        title="Unassigned"
                      />
                    )}
                  </span>
                  <span className="ct-priority">
                    {row.priority ? (
                      row.priority.name
                    ) : (
                      <span className="ct-muted">None</span>
                    )}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      </div>
      {state.phase === "ready" && total > rows.length ? (
        <p className="ct-more">
          Showing {rows.length} of {total}
        </p>
      ) : null}
    </section>
  );
}
