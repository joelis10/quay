import { Avatar } from "../ui/Avatar";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  commands,
  events,
  PANEL_ROWS_DEFAULT,
  type Panel,
  type PanelRow,
  type PanelRows,
  type Status,
} from "../bindings";
import { describeFilter } from "./chips";
import { framedClassName, panelHeadingId, panelStyle, type PanelFrame } from "./layout";
import { commandErrorText } from "./errors";
import { FilterEditor } from "./FilterEditor";
import { clampRows, type TicketsKind } from "./editorModel";
import { usePotDrag } from "../actions/PotsHost";
import { Icon, Spinner } from "../ui/Icon";
import { SkeletonBar, skeletonWidth } from "../ui/Skeleton";
import { spaceStyle } from "../ui/colour";
import { capCount } from "../ui/format";
import "../styles/dashboard.css";
import { prefersReducedMotion } from "../ui/motion";
import { swapClass, useSwapFade } from "../ui/useSwapFade";

export { describeFilter } from "./chips";
export type { FilterChip } from "./chips";

/** How long loading must take before the skeleton fades in (matches CSS). */
export const PANEL_SKELETON_DELAY_MS = 100;
/** How long the list takes to reveal its real height after the skeleton. */
export const PANEL_REVEAL_MS = 220;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function ageLabel(at: number, now: number): string {
  const delta = Math.max(0, now - at);
  if (delta < MINUTE) return "now";
  if (delta < HOUR) return `${Math.floor(delta / MINUTE)}m`;
  if (delta < DAY) return `${Math.floor(delta / HOUR)}h`;
  const days = Math.floor(delta / DAY);
  if (days < 7) return `${days}d`;
  if (days < 42) return `${Math.floor(days / 7)}w`;
  if (days < 365) return `${Math.min(11, Math.floor(days / 30))}mo`;
  return `${Math.floor(days / 365)}y`;
}

export function statusColour(status: Status): string {
  if (status.category === "done") return "#2f9a5c";
  if (status.name.toLowerCase().includes("customer")) return "#7a8aa3";
  if (status.category === "inProgress") return "#2e6fd1";
  return "#d39012";
}

export function assigneeInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter((word) => word.length > 0);
  if (words.length === 0) return "";
  const first = words[0] ?? "";
  if (words.length === 1) return (first[0] ?? "").toUpperCase();
  const last = words[words.length - 1] ?? "";
  return ((first[0] ?? "") + (last[0] ?? "")).toUpperCase().slice(0, 2);
}

export function whoLabel(row: Pick<PanelRow, "lastReply" | "reporter">): string {
  const reporterName = row.reporter?.displayName ?? "";
  const reply = row.lastReply;
  if (!reply) return reporterName;
  if (reply.party === "client") return reply.author.displayName;
  if (reply.party === "me") {
    return ["You asked", reporterName].filter((part) => part.length > 0).join(" ");
  }
  const teammate =
    reply.author.displayName.trim().split(/\s+/).filter((word) => word.length > 0)[0] ?? "";
  if (teammate === "") return reporterName;
  return [`${teammate} asked`, reporterName]
    .filter((part) => part.length > 0)
    .join(" ");
}

function AssigneeAvatar({
  assignee,
  me,
  extra = "",
}: {
  assignee: PanelRow["assignee"];
  me: string;
  /** Extra classes, such as the fade when the assignee changes. */
  extra?: string;
}) {
  if (!assignee) {
    return <span className={"av empty" + extra} title="Unassigned" />;
  }
  if (assignee.accountId === me) {
    return (
      <Avatar className={"av me" + extra} label="ME" title="You" named url={assignee.avatarUrl} />
    );
  }
  return (
    <Avatar
      className={"av" + extra}
      label={assigneeInitials(assignee.displayName)}
      title={assignee.displayName}
      named
      url={assignee.avatarUrl}
    />
  );
}

/** Placeholder row matching a real panel row's shape and height. */
function PanelSkeletonRow({ index, compact }: { index: number; compact: boolean }) {
  const keyWidth = 42 + (skeletonWidth(index) % 14);
  const titleWidth = skeletonWidth(index + 1);
  const subWidth = 30 + (skeletonWidth(index + 2) % 34);
  const statusWidth = 54 + (skeletonWidth(index + 3) % 42);
  return (
    <li
      className="row row-skel skel-show"
      aria-hidden="true"
      style={{ "--r": index } as CSSProperties}
    >
      <span className="key">
        <SkeletonBar col={0} width={`${keyWidth}px`} />
      </span>
      <span className="t">
        <span className="skel-line skel-title-line">
          <SkeletonBar col={1} width={`${titleWidth}%`} />
        </span>
        <span className="skel-line skel-sub-line">
          <SkeletonBar col={2} width={`${subWidth}%`} />
        </span>
      </span>
      {compact ? (
        <span className="age">
          <SkeletonBar col={3} width="24px" />
        </span>
      ) : (
        <>
          <span className="skel-status">
            <SkeletonBar col={3} width={`${statusWidth}px`} />
          </span>
          <span className="skel-av">
            <SkeletonBar col={4} className="skel-av-bar" />
          </span>
        </>
      )}
    </li>
  );
}

function TicketRow({
  row,
  me,
  compact,
  now,
  onOpen,
  reveal,
}: {
  row: PanelRow;
  me: string;
  compact: boolean;
  now: number;
  onOpen?: () => void;
  /** Position in the first batch after a skeleton; those rows rise in one by one. */
  reveal: number | null;
}) {
  const [revealIndex] = useState(() => reveal);
  // After a quick action or a status change, changed parts fade from old to new.
  const summary = useSwapFade(row.summary, row.summary);
  const status = useSwapFade(row.status, `${row.status.id}:${row.status.name}`);
  const assignee = useSwapFade(row.assignee, row.assignee?.accountId ?? "");
  const whoNow = whoLabel(row);
  const atNow = row.lastReply ? row.lastReply.at : row.updated;
  const sub = useSwapFade({ who: whoNow, at: atNow }, `${whoNow}|${atNow}`);
  const who = sub.shown.who;
  const age = ageLabel(sub.shown.at, now);
  const rowStyle = spaceStyle(row.colour);
  const style =
    revealIndex !== null
      ? ({ ...rowStyle, "--i": revealIndex } as CSSProperties)
      : rowStyle;
  const { rowProps, isDragging } = usePotDrag({
    key: row.key,
    summary: row.summary,
    spaceKey: row.spaceKey,
    spaceName: row.spaceName,
    colour: row.colour,
  });
  const className =
    (row.prioritised ? "row prio" : "row") +
    (revealIndex !== null ? " row-in" : "") +
    (isDragging ? " dragging" : "");
  const interactive = onOpen ? { role: "button" as const, tabIndex: 0 } : {};
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLLIElement>) => {
    rowProps.onKeyDown(event);
    if (event.defaultPrevented || !onOpen) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onOpen();
  };

  if (compact) {
    return (
      <li
        className={className}
        data-key={row.key}
        style={style}
        {...rowProps}
        {...interactive}
        onClick={onOpen}
        onKeyDown={handleKeyDown}
      >
        <span className="key">{row.key}</span>
        <span className="t">
          <span className={"title swap-el" + swapClass(summary.phase)} title={summary.shown}>
            {summary.shown}
          </span>
          <span className={"sub swap-el" + swapClass(sub.phase)}>
            <span className="client" style={rowStyle} title={row.spaceName}>
              {row.spaceName}
            </span>
            <span className="who" title={who}>
              {who}
            </span>
          </span>
        </span>
        <span className={"age swap-el" + swapClass(sub.phase)}>{age}</span>
      </li>
    );
  }

  return (
    <li
      className={className}
      data-key={row.key}
      style={style}
      {...rowProps}
      {...interactive}
      onClick={onOpen}
      onKeyDown={handleKeyDown}
    >
      <span className="key">{row.key}</span>
      <span className="t">
        <span className={"title swap-el" + swapClass(summary.phase)} title={summary.shown}>
          {summary.shown}
        </span>
        <span className={"sub swap-el" + swapClass(sub.phase)}>
          <span className="client" style={rowStyle} title={row.spaceName}>
            {row.spaceName}
          </span>
          <span className="who" title={who}>
            {who}
          </span>
          <span>·</span>
          <span className="num">{age} ago</span>
        </span>
      </span>
      <span
        className={"status swap-el" + swapClass(status.phase)}
        style={{ "--sc": statusColour(status.shown) } as CSSProperties}
      >
        {status.shown.name}
      </span>
      <AssigneeAvatar assignee={assignee.shown} me={me} extra={" swap-el" + swapClass(assignee.phase)} />
    </li>
  );
}

export type TicketPanelProps = {
  panel: Panel;
  me: string;
  editing?: boolean;
  frame?: PanelFrame;
  onOpenItem?: (id: string) => void;
  onSave?: (panel: Panel) => void;
};

export function TicketPanel(props: TicketPanelProps) {
  if (props.panel.kind.type !== "tickets") return null;
  return (
    <TicketPanelBody
      panel={props.panel}
      kind={props.panel.kind}
      me={props.me}
      editing={props.editing ?? false}
      frame={props.frame}
      onOpenItem={props.onOpenItem}
      onSave={props.onSave}
    />
  );
}

function TicketPanelBody({
  panel,
  kind,
  me,
  editing: editingMode,
  frame,
  onOpenItem,
  onSave,
}: {
  panel: Panel;
  kind: TicketsKind;
  me: string;
  editing: boolean;
  frame?: PanelFrame;
  onOpenItem?: (id: string) => void;
  onSave?: (panel: Panel) => void;
}) {
  const filter = kind.filter;
  const rowsLimit = clampRows(panel.rows ?? PANEL_ROWS_DEFAULT);
  const [data, setData] = useState<PanelRows | null>(null);
  // Whether the skeleton stayed up long enough to fade in, and which batch of
  // rows arrived from it (those rows rise in once, later refreshes do not).
  const [skeleton, setSkeleton] = useState<{ shown: boolean; revealFor: PanelRows | null }>({
    shown: false,
    revealFor: null,
  });
  const [error, setError] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [chipsOpen, setChipsOpen] = useState(editingMode);
  const [lastEditingMode, setLastEditingMode] = useState(editingMode);
  const [now, setNow] = useState(0);
  const chipsId = useId();
  const filterRef = useRef(filter);
  const seqRef = useRef(0);
  const aliveRef = useRef(true);
  const listRef = useRef<HTMLUListElement>(null);
  const wasSkeletonRef = useRef(false);
  const skeletonHeightRef = useRef(0);
  const heightAnimatingRef = useRef(false);
  const heightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const syncedAt = data?.syncedAt ?? null;
  const neverSynced = syncedAt === null;
  const total = data?.total ?? 0;
  const rows = data?.rows ?? [];
  // No result yet (first launch or uncached): show placeholders until rows arrive.
  const showSkeleton =
    error === null && (data === null || (neverSynced && rows.length === 0));

  let skel = skeleton;
  if (!showSkeleton && skel.shown) {
    skel = { shown: false, revealFor: data };
    setSkeleton(skel);
  } else if (showSkeleton && skel.revealFor !== null) {
    skel = { ...skel, revealFor: null };
    setSkeleton(skel);
  }
  const revealArrived = !showSkeleton && data !== null && skel.revealFor === data;

  if (lastEditingMode !== editingMode) {
    setLastEditingMode(editingMode);
    setChipsOpen(editingMode);
  }

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const load = useCallback(() => {
    const seq = ++seqRef.current;
    const current = filterRef.current;
    commands
      .panelRows(current, rowsLimit)
      .then((result) => {
        if (!aliveRef.current || seq !== seqRef.current) return;
        if (result.status === "ok") {
          setData(result.data);
          setNow(Date.now());
          setError(null);
        } else {
          setError(commandErrorText(result.error));
        }
      })
      .catch((reason: unknown) => {
        if (!aliveRef.current || seq !== seqRef.current) return;
        setError(commandErrorText(reason));
      });
  }, [rowsLimit]);

  useEffect(() => {
    filterRef.current = filter;
    load();
  }, [filter, load]);

  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const subscription = events.cacheChanged.listen((event) => {
      if (!live) return;
      // A change to particular tickets (a quick action, say) shows almost at
      // once, in step with its toast; sync bursts are batched.
      const payload = event?.payload;
      const ticketsOnly =
        (payload?.keys?.length ?? 0) > 0 &&
        (payload?.queries?.length ?? 0) === 0 &&
        !payload?.spaces;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(
        () => {
          timer = null;
          if (live) load();
        },
        ticketsOnly ? 40 : 300,
      );
    });

    subscription
      .then((fn) => {
        if (live) {
          unlisten = fn;
        } else {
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
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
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
  }, [load]);

  const finishHeightReveal = useCallback(() => {
    if (heightTimerRef.current !== null) {
      clearTimeout(heightTimerRef.current);
      heightTimerRef.current = null;
    }
    const list = listRef.current;
    if (list && heightAnimatingRef.current) {
      list.style.transition = "";
      list.style.height = "";
      list.style.overflow = "";
    }
    heightAnimatingRef.current = false;
  }, []);

  // The skeleton counts as shown once it has been up long enough to fade in;
  // a quick cached response never triggers the reveal animation.
  useEffect(() => {
    if (!showSkeleton || skeleton.shown || prefersReducedMotion()) return;
    const timer = setTimeout(() => {
      setSkeleton((previous) => (previous.shown ? previous : { ...previous, shown: true }));
    }, PANEL_SKELETON_DELAY_MS);
    return () => clearTimeout(timer);
  }, [showSkeleton, skeleton.shown]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    if (showSkeleton) {
      finishHeightReveal();
      wasSkeletonRef.current = true;
      skeletonHeightRef.current = list.getBoundingClientRect().height;
      return;
    }
    if (!wasSkeletonRef.current) return;
    wasSkeletonRef.current = false;
    if (!revealArrived || prefersReducedMotion()) return;
    const from = skeletonHeightRef.current;
    const to = list.getBoundingClientRect().height;
    if (from <= 0 || to <= 0 || Math.abs(to - from) < 1) return;
    list.style.transition = "none";
    list.style.height = `${from}px`;
    list.style.overflow = "hidden";
    // Commit the starting height before transitioning to the measured one.
    void list.offsetHeight;
    list.style.transition = `height ${PANEL_REVEAL_MS}ms cubic-bezier(.2, .7, .2, 1)`;
    list.style.height = `${to}px`;
    heightAnimatingRef.current = true;
    if (heightTimerRef.current !== null) clearTimeout(heightTimerRef.current);
    heightTimerRef.current = setTimeout(finishHeightReveal, PANEL_REVEAL_MS + 40);
  }, [showSkeleton, revealArrived, rowsLimit, kind.compact, finishHeightReveal]);

  useEffect(() => {
    return () => {
      if (heightTimerRef.current !== null) {
        clearTimeout(heightTimerRef.current);
        heightTimerRef.current = null;
      }
    };
  }, []);

  const headingId = panelHeadingId(panel);
  const chips = describeFilter(filter);
  const rowsClassName =
    "rows" +
    (kind.compact ? " compact" : "") +
    (showSkeleton ? " rows-pending" : "");
  const revealRows = revealArrived;
  const listStyle = panel.accent
    ? ({ "--space": panel.accent } as CSSProperties)
    : undefined;

  return (
    <section
      className={framedClassName(panel, frame)}
      style={panelStyle(panel)}
      aria-labelledby={headingId}
      data-panel-id={frame?.panelId}
      onDragOver={frame?.onDragOver}
      onDrop={frame?.onDrop}
    >
      {frame?.editBar}
      <div className="panel-h">
        <h2 id={headingId}>{panel.title}</h2>
        {error !== null ? (
          <span className="n n-err" title={error}>
            !
          </span>
        ) : neverSynced ? (
          <span className="n">
            <Spinner />
          </span>
        ) : (
          <span className="n">{capCount(total)}</span>
        )}
        <div className="panel-tools">
          <button
            className="btn ghost sm filters-toggle"
            type="button"
            aria-expanded={chipsOpen}
            aria-controls={chipsId}
            onClick={() => setChipsOpen((open) => !open)}
          >
            <Icon name="filter" />
            Filters
            <span className={chipsOpen ? "chev expanded" : "chev"}>
              <Icon name="down" />
            </span>
          </button>
          <button
            className="btn ghost icon sm"
            type="button"
            title="Panel options"
            aria-label="Panel options"
            disabled
          >
            <Icon name="more" />
          </button>
        </div>
      </div>
      {chipsOpen ? (
        <div className="chips" id={chipsId}>
          <div className="chip-list">
            {chips.map((chip, index) => (
              <span key={index} className={chip.prio ? "chip prio" : "chip"}>
                {chip.text} <b>{chip.bold}</b>
              </span>
            ))}
          </div>
          <button
            className="btn ghost icon sm"
            type="button"
            title="Edit panel"
            aria-label="Edit panel"
            onClick={() => setEditorOpen(true)}
          >
            <Icon name="gear" />
          </button>
        </div>
      ) : null}
      <ul
        ref={listRef}
        className={rowsClassName}
        style={listStyle}
        aria-busy={neverSynced || undefined}
        onTransitionEnd={(event) => {
          if (event.target === listRef.current && event.propertyName === "height") {
            finishHeightReveal();
          }
        }}
      >
        {showSkeleton ? (
          Array.from({ length: rowsLimit }, (_, index) => (
            <PanelSkeletonRow key={index} index={index} compact={kind.compact} />
          ))
        ) : (
          <>
            {rows.map((row, index) => (
              <TicketRow
                key={row.id}
                row={row}
                me={me}
                compact={kind.compact}
                now={now}
                onOpen={onOpenItem ? () => onOpenItem(`ticket:${row.key}`) : undefined}
                reveal={revealRows ? index : null}
              />
            ))}
            {!neverSynced && rows.length === 0 ? (
              <li className="empty-state">Nothing here</li>
            ) : null}
          </>
        )}
      </ul>
      {frame?.resizeHandles}
      {editorOpen ? (
        <FilterEditor
          panel={panel}
          onClose={() => setEditorOpen(false)}
          onSave={(updated) => {
            onSave?.(updated);
            setEditorOpen(false);
          }}
        />
      ) : null}
    </section>
  );
}
