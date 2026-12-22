import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  commands,
  type SpaceSummary,
  type Status,
  type UserRef,
} from "../bindings";
import { useSpaces, useUiState } from "../data/hooks";
import { QuickActionsMenu } from "../actions/QuickActionsMenu";
import { PageHeader } from "../shell/AppShell";
import { Icon, Spinner } from "../ui/Icon";
import { SpaceLogo } from "../ui/SpaceLogo";
import { SummaryPanel } from "../ai/Summary";
import { AdfContext, type AdfEnv } from "./adf/context";
import { ChildTickets } from "./ChildTickets";
import {
  TicketBodySkeleton,
  TicketFieldsSkeleton,
  TicketMessagesSkeleton,
  TicketTitleSkeleton,
} from "./TicketSkeleton";
import { spaceStyle } from "../ui/colour";
import { Adf } from "./adf/Adf";
import { AssigneeMenu, Composer, PriorityMenu, StatusMenu } from "./actions";
import {
  changeEvents,
  createdEvent,
  formatActivityTime,
  formatFullTime,
  formatInitials,
  formatRelativeTime,
  type ActivityEvent,
} from "./format";
import { DetailsSidebar } from "./DetailsSidebar";
import {
  DEFAULT_ACTIVITY,
  normaliseFilter,
  normaliseMessageStyle,
  normaliseOrder,
  normaliseTimeStyle,
  type ActivityFilter,
  type MessageStyle,
  type TicketActivity,
  type TimeStyle,
} from "./preferences";
import { useTicket } from "./useTicket";
import { TempoLog } from "./tempo/TempoLog";
import { Avatar } from "../ui/Avatar";
import { SummaryButton } from "../ai/Summary";
import { AiRailLock, AiRailSimilar } from "../ai/RailAi";
import "../styles/ticket.css";
import {
  measureOutlines,
  morphFromOutlines,
  MORPH_MS,
  type MorphFrom,
  type MorphParts,
} from "./morph";

/** Each loading outline and the real section it becomes. */
const MORPH_PARTS: MorphParts = {
  desc: { from: ".tk-desc-skel", to: ".tk-desc" },
  msgs: { from: ".tk-msg-skel", to: ".msgs" },
  composer: { from: ".tk-composer-skel", to: ".composer-dock > .composer" },
  rail: { from: ".tk-rail-skel", to: ".rail" },
};
/** The outlines fade in after 100ms; before about this they were barely seen. */
const OUTLINES_SEEN_MS = 160;

export type {
  ActivityFilter,
  ActivityOrder,
  MessageStyle,
  TicketActivity,
  TimeStyle,
} from "./preferences";

const FALLBACK_COLOUR = "#6b7480";

type MessageItem = {
  kind: "message";
  id: string;
  at: number;
  rank: number;
  seq: number;
  author: UserRef | null;
  bodyAdf: string;
  category: "client" | "team" | "internal";
};

type EventItem = {
  kind: "event";
  id: string;
  at: number;
  rank: number;
  seq: number;
  event: ActivityEvent;
};

type FlowItem = MessageItem | EventItem;

function chronological(a: FlowItem, b: FlowItem): number {
  return a.at - b.at || a.rank - b.rank || a.seq - b.seq;
}

function messageClass(category: MessageItem["category"]): string {
  if (category === "client") return "msg from-client";
  if (category === "internal") return "msg internal";
  return "msg ours";
}

function avatarClass(
  author: UserRef | null,
  me: string,
  customer: boolean,
): string {
  let extra = "";
  if (author && author.accountId === me) extra += " me";
  if (customer) extra += " cl";
  return "av sm" + extra;
}

function TimeButton({
  at,
  now,
  timeStyle,
  onToggle,
}: {
  at: number;
  now: number;
  timeStyle: TimeStyle;
  onToggle: () => void;
}) {
  const relative = formatRelativeTime(at, now);
  const absolute = formatActivityTime(at, now);
  const full = formatFullTime(at);
  const shown = timeStyle === "relative" ? relative : absolute;
  const hint = timeStyle === "relative" ? full : `${relative}, ${full}`;
  const next = timeStyle === "relative" ? "absolute" : "relative";
  return (
    <button
      type="button"
      className="tk-time"
      title={hint}
      aria-label={`${shown}. Switch to ${next} time`}
      onClick={onToggle}
    >
      {shown}
    </button>
  );
}

function EventView({
  event,
  me,
  now,
  timeStyle,
  onToggleTime,
}: {
  event: ActivityEvent;
  me: string;
  now: number;
  timeStyle: TimeStyle;
  onToggleTime: () => void;
}) {
  const author = event.author;
  const customer = author?.kind === "customer";
  return (
    <>
      {author ? (
        <Avatar
          className={avatarClass(author, me, customer)}
          label={formatInitials(author.displayName)}
          url={author.avatarUrl}
        />
      ) : null}
      <span className="event-text">
        {event.parts.map((part, index): ReactNode => {
          if (part.type === "b") return <b key={index}>{part.text}</b>;
          if (part.type === "status") {
            return (
              <span
                key={index}
                className="status"
                style={{ "--sc": part.colour } as CSSProperties}
              >
                {part.name}
              </span>
            );
          }
          return <span key={index}>{part.text}</span>;
        })}
      </span>
      <TimeButton
        at={event.at}
        now={now}
        timeStyle={timeStyle}
        onToggle={onToggleTime}
      />
    </>
  );
}

function MessageView({
  item,
  spaceName,
  me,
  now,
  timeStyle,
  onToggleTime,
}: {
  item: MessageItem;
  spaceName: string;
  me: string;
  now: number;
  timeStyle: TimeStyle;
  onToggleTime: () => void;
}) {
  const author = item.author;
  const customer = item.category === "client";
  const name = author?.displayName ?? "Unknown";
  return (
    <>
      <div className="msg-h">
        <Avatar
          className={avatarClass(author, me, customer)}
          label={formatInitials(name)}
          url={author?.avatarUrl}
        />
        <b title={name}>{name}</b>
        {customer && spaceName ? (
          <span className="client" title={spaceName}>
            {spaceName}
          </span>
        ) : null}
        {item.category === "internal" ? (
          <span className="tag warn">Internal</span>
        ) : null}
        <TimeButton
          at={item.at}
          now={now}
          timeStyle={timeStyle}
          onToggle={onToggleTime}
        />
      </div>
      <div className="msg-b">
        <Adf json={item.bodyAdf} at={item.at} />
      </div>
    </>
  );
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

type Collapse = { from: number; to: number | null };

/**
 * Comment outlines while a cached ticket awaits its first full fetch. When
 * the fetch ends with nothing to show for the current filter, the outlines
 * collapse to the height of the empty message instead of jumping. Reduced
 * motion swaps them straight away.
 */
function MessagesArea({
  pending,
  empty,
  className,
  children,
}: {
  pending: boolean;
  empty: boolean;
  className: string;
  children: ReactNode;
}) {
  const skeletonRef = useRef<HTMLDivElement>(null);
  const elementRef = useRef<HTMLDivElement>(null);
  const skeletonHeight = useRef(0);
  const wasPending = useRef(false);
  const [collapse, setCollapse] = useState<Collapse | null>(null);

  useLayoutEffect(() => {
    if (!pending) return;
    wasPending.current = true;
    const el = skeletonRef.current;
    if (!el) return;
    const record = () => {
      const height = el.getBoundingClientRect().height;
      if (height > 0) skeletonHeight.current = height;
    };
    record();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(record);
    observer.observe(el);
    return () => observer.disconnect();
  }, [pending]);

  useLayoutEffect(() => {
    if (pending) return;
    if (!wasPending.current) return;
    wasPending.current = false;
    if (!empty || prefersReducedMotion()) return;
    const from = skeletonHeight.current;
    if (from > 0) setCollapse({ from, to: null });
  }, [pending, empty]);

  useLayoutEffect(() => {
    if (collapse === null || collapse.to !== null) return;
    const el = elementRef.current;
    if (!el) return;
    // The element starts at the outlines' height; measure how tall the empty
    // message is, then let CSS transition the height to it.
    el.style.height = "auto";
    const to = el.getBoundingClientRect().height;
    el.style.height = `${collapse.from}px`;
    if (to <= 0) {
      setCollapse(null);
      return;
    }
    let cancelled = false;
    const frame = window.requestAnimationFrame(() => {
      if (!cancelled) setCollapse({ from: collapse.from, to });
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
    };
  }, [collapse]);

  useLayoutEffect(() => {
    if (collapse === null || collapse.to === null) return;
    const el = elementRef.current;
    if (!el) return;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      setCollapse(null);
    };
    const onEnd = (event: TransitionEvent) => {
      if (event.target === el && event.propertyName === "height") finish();
    };
    el.addEventListener("transitionend", onEnd);
    const timer = window.setTimeout(finish, 500);
    return () => {
      el.removeEventListener("transitionend", onEnd);
      window.clearTimeout(timer);
    };
  }, [collapse]);

  if (pending) return <TicketMessagesSkeleton ref={skeletonRef} />;
  const collapsing = collapse !== null && empty;
  const style = collapsing
    ? ({ height: collapse.to ?? collapse.from } as CSSProperties)
    : undefined;
  return (
    <div
      ref={elementRef}
      className={
        className +
        (empty ? " msgs-empty" : "") +
        (collapsing ? " msgs-collapsing" : "")
      }
      style={style}
    >
      {children}
    </div>
  );
}

function statusForContext(status: Status | undefined): Status | null {
  return status ?? null;
}

export type TicketViewProps = {
  ticketKey: string;
  me: string;
  meName: string;
  /** Opens Settings, where Tempo is connected. */
  onConnectTempo?: () => void;
  /** Opens Settings › Quick actions, Pots or Tickets. */
  onOpenSettings?: (section: "actions" | "pots" | "tickets") => void;
  /** The Space from the key's prefix, so the header has its final shape while the ticket loads. */
  spaceHint?: SpaceSummary;
  /** Opens another ticket through the existing navigation. */
  onOpenTicket?: (key: string) => void;
  /** Reports the loaded ticket's summary for local activity context. */
  onSummaryChange?: (summary: string) => void;
};

export function TicketView({
  ticketKey,
  me,
  meName,
  onConnectTempo,
  onOpenSettings,
  spaceHint,
  onOpenTicket,
  onSummaryChange,
}: TicketViewProps) {
  const { ticket, setTicket, refreshing, error, refresh } =
    useTicket(ticketKey);
  const summary = ticket?.issue.summary ?? "";
  useEffect(() => {
    if (ticket && onSummaryChange) onSummaryChange(summary);
  }, [ticket, summary, onSummaryChange]);

  const [storedActivity, setActivity] = useUiState<TicketActivity>(
    "ticketActivity",
    DEFAULT_ACTIVITY,
  );
  const [storedStyle] = useUiState<MessageStyle>("ticketMessages", "lines");
  const [storedTimes, setTimes] = useUiState<TimeStyle>(
    "ticketTimes",
    "absolute",
  );

  const filter = normaliseFilter(storedActivity?.filter);
  const order = normaliseOrder(storedActivity?.order);
  const messageStyle = normaliseMessageStyle(storedStyle);
  const timeStyle = normaliseTimeStyle(storedTimes);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);

  // Fade the page in only when it replaces the loading outlines, not when
  // it came from the cache.
  const [loadedLate, setLoadedLate] = useState(!ticket);
  if (!ticket && !loadedLate) setLoadedLate(true);
  const revealed = loadedLate && Boolean(ticket);

  // The outlines slide into the real page's sizes when it replaces them.
  const contentRef = useRef<HTMLDivElement>(null);
  const outlines = useRef<MorphFrom | null>(null);
  const showingOutlines = !ticket;
  useLayoutEffect(() => {
    const root = contentRef.current;
    if (!showingOutlines || !root) return;
    outlines.current = { shownAt: performance.now(), heights: measureOutlines(root, MORPH_PARTS) };
  }, [showingOutlines]);
  useLayoutEffect(() => {
    const body = contentRef.current?.querySelector<HTMLElement>(".tk-body");
    const from = outlines.current;
    if (!revealed || !body || !from) return;
    outlines.current = null;
    // Outlines fade in after a short delay; if they were barely seen, just
    // fade the page in.
    if (performance.now() - from.shownAt < OUTLINES_SEEN_MS) {
      body.classList.add("tk-reveal");
      return;
    }
    // Only for the reveal: later content (a new reply) shouldn't fade in.
    body.classList.add("tk-morph");
    const cancel = morphFromOutlines(body, MORPH_PARTS, from.heights);
    const done = window.setTimeout(() => body.classList.remove("tk-morph"), MORPH_MS + 120);
    return () => {
      window.clearTimeout(done);
      body.classList.remove("tk-morph");
      cancel();
    };
  }, [revealed]);

  const headSpace = ticket ? ticket.space : spaceHint;
  const headSpaceName =
    headSpace?.space.name ?? (ticket ? ticket.issue.spaceKey : undefined);
  const colour = headSpace?.colour ?? FALLBACK_COLOUR;
  const rootStyle = spaceStyle(colour);

  const header = (
    <PageHeader tint={colour}>
      <div className="tk-head">
        <div className="tk-r1">
          {headSpaceName ? (
            <SpaceLogo
              className="logo"
              spaceKey={headSpace?.space.key ?? ticket?.issue.spaceKey}
              fallback={headSpaceName.slice(0, 1).toUpperCase()}
            />
          ) : null}
          {headSpaceName ? (
            <span className="tk-space" title={headSpaceName}>
              {headSpaceName}
            </span>
          ) : null}
          <span className="key">{ticket?.issue.key ?? ticketKey}</span>
          {ticket ? (
            <h1 className="tk-title" title={ticket.issue.summary}>
              {ticket.issue.summary}
            </h1>
          ) : (
            <TicketTitleSkeleton />
          )}
          {ticket ? <span className="spacer" /> : null}
          {error ? (
            <span className="tag warn tk-err" role="status" title={error}>
              {error}
            </span>
          ) : null}
          <button
            type="button"
            className="btn ghost icon sm"
            aria-label="Refresh"
            title="Refresh"
            aria-busy={refreshing || undefined}
            disabled={refreshing}
            data-tauri-drag-region="false"
            onClick={refresh}
          >
            {refreshing ? <Spinner /> : <Icon name="refresh" />}
          </button>
          <button
            type="button"
            className="btn ghost icon sm"
            aria-label="Open in Jira"
            title="Open in Jira"
            data-tauri-drag-region="false"
            onClick={() => {
              void commands.openInJira(ticketKey).catch(() => {});
            }}
          >
            <Icon name="out" />
          </button>
        </div>
        <div className="tk-r2" data-tauri-drag-region="false">
          {ticket ? (
            <>
              <StatusMenu ticket={ticket} onTicket={setTicket} />
              <PriorityMenu ticket={ticket} onTicket={setTicket} />
              <AssigneeMenu ticket={ticket} onTicket={setTicket} me={me} />
              {ticket.issue.requestType ? (
                <span className="fbtn ro" title={ticket.issue.requestType}>
                  <small>Type</small>
                  <span className="v">{ticket.issue.requestType}</span>
                </span>
              ) : null}
              <QuickActionsMenu
                ticket={ticket}
                onTicket={setTicket}
                onOpenSettings={onOpenSettings}
              />
            </>
          ) : (
            <TicketFieldsSkeleton />
          )}
        </div>
      </div>
    </PageHeader>
  );

  const spaceList = useSpaces().data;
  const ticketUrl = ticket?.url;
  // Shown from the cache before its first full fetch: attachments (and maybe
  // comments) only arrive with that fetch.
  const attachmentsPending = ticket != null && ticket.fetchedAt == null && !error;
  const commentsPending = attachmentsPending && ticket.comments.length === 0;
  // Fade the messages in only when they replace their outlines.
  const [commentsLate, setCommentsLate] = useState(commentsPending);
  if (commentsPending && !commentsLate) setCommentsLate(true);
  const adfEnv = useMemo<AdfEnv>(() => {
    let siteOrigin: string | undefined;
    try {
      siteOrigin = ticketUrl ? new URL(ticketUrl).origin : undefined;
    } catch {
      siteOrigin = undefined;
    }
    return {
      siteOrigin,
      openTicket: onOpenTicket,
      spaceFor: (spaceKey) =>
        spaceList?.find((summary) => summary.space.key === spaceKey),
      attachments: ticket?.attachments ?? [],
      attachmentsPending,
    };
  }, [ticketUrl, ticket?.attachments, attachmentsPending, onOpenTicket, spaceList]);

  if (!ticket) {
    return (
      <div className="content tk-content" style={rootStyle} ref={contentRef}>
        {header}
        <TicketBodySkeleton still={Boolean(error) && !refreshing} />
      </div>
    );
  }

  const issue = ticket.issue;
  const spaceName = ticket.space?.space.name ?? issue.spaceKey ?? "";
  const isRequest = ticket.isRequest;
  const effectiveFilter: ActivityFilter =
    filter === "internal" && !isRequest ? "all" : filter;

  const items: FlowItem[] = [];
  let seq = 0;

  const description = issue.descriptionAdf;
  const hasDescription =
    typeof description === "string" && description.trim().length > 0;

  const eventCtx = {
    meAccountId: me,
    meName,
    currentStatus: statusForContext(issue.status),
  };
  const created = createdEvent(issue.reporter, issue.created, eventCtx);
  items.push({
    kind: "event",
    id: "created",
    at: created.at,
    rank: 1,
    seq: seq++,
    event: created,
  });

  for (let index = 0; index < ticket.comments.length; index += 1) {
    const comment = ticket.comments[index];
    if (!comment) continue;
    const internal = isRequest && !comment.public;
    const customer = !internal && comment.author.kind === "customer";
    items.push({
      kind: "message",
      id: comment.id,
      at: comment.created,
      rank: 2,
      seq: seq++,
      author: comment.author,
      bodyAdf: comment.bodyAdf,
      category: internal ? "internal" : customer ? "client" : "team",
    });
  }

  const changelog = [...ticket.changelog].sort((a, b) => a.created - b.created);
  for (const entry of changelog) {
    for (const event of changeEvents(entry, eventCtx)) {
      items.push({
        kind: "event",
        id: event.id,
        at: event.at,
        rank: 3,
        seq: seq++,
        event,
      });
    }
  }

  items.sort(chronological);
  if (order === "newest") items.reverse();

  const visible = items.filter((item) => {
    if (effectiveFilter === "all") return true;
    if (effectiveFilter === "history") return item.kind === "event";
    if (effectiveFilter === "replies") {
      // Replies shows all messages, internal notes included.
      return item.kind === "message";
    }
    return item.kind === "message" && item.category === "internal";
  });

  const setFilter = (next: ActivityFilter) => {
    setActivity((previous) => ({
      filter: next,
      order: normaliseOrder(previous?.order),
    }));
  };
  const toggleOrder = () => {
    setActivity((previous) => ({
      filter: normaliseFilter(previous?.filter),
      order: normaliseOrder(previous?.order) === "newest" ? "oldest" : "newest",
    }));
  };
  const toggleTimes = () => {
    setTimes((previous) =>
      normaliseTimeStyle(previous) === "absolute" ? "relative" : "absolute",
    );
  };

  const descriptionBox = (
    <section
      className={"tk-desc" + (hasDescription ? "" : " empty")}
      aria-labelledby="tk-desc-h"
    >
      <h2 className="tk-desc-h" id="tk-desc-h">
        Description
      </h2>
      {hasDescription ? (
        <div className="tk-desc-b">
          <Adf json={description} at={issue.created} />
        </div>
      ) : (
        <p className="tk-desc-empty muted">No description</p>
      )}
    </section>
  );

  const segments: { value: ActivityFilter; label: string }[] = [
    { value: "all", label: "All" },
    { value: "replies", label: isRequest ? "Replies" : "Comments" },
    ...(isRequest ? [{ value: "internal" as const, label: "Internal" }] : []),
    { value: "history", label: "History" },
  ];

  const composer = (
    <Composer
      ticket={ticket}
      onTicket={setTicket}
      onOpenSettings={onOpenSettings}
    />
  );
  const emptyActivity = visible.length === 0;
  const msgsClass =
    "msgs" +
    (!emptyActivity && commentsLate ? " msgs-reveal" : "") +
    (messageStyle === "lines" ? " lines" : "") +
    (effectiveFilter === "history" ? " history" : "");

  const activityHeader = (
    <div className="act-h">
      <h2>Activity</h2>
      <SummaryButton
        ticketKey={ticket.issue.key}
        updated={ticket.issue.updated}
        messageCount={ticket.comments.length}
      />
      <span className="spacer" />
      <div className="seg" role="group" aria-label="Show activity">
        {segments.map((segment) => (
          <button
            key={segment.value}
            type="button"
            aria-pressed={effectiveFilter === segment.value}
            onClick={() => setFilter(segment.value)}
          >
            {segment.label}
          </button>
        ))}
      </div>
      <button
        type="button"
        className="btn ghost sm order-btn"
        title={order === "newest" ? "Newest first" : "Oldest first"}
        onClick={toggleOrder}
      >
        <Icon name="sort" />
        <span>{order === "newest" ? "Newest" : "Oldest"}</span>
      </button>
    </div>
  );

  // Never fetched and the fetch failed: the activity is unknown, not empty.
  const activityUnknown = ticket.fetchedAt == null && ticket.comments.length === 0 && error != null;
  const messagesContent =
    visible.length === 0 ? (
      <p className="tk-msgs-empty">
        {activityUnknown ? "Couldn't load activity." : "No activity to show."}
      </p>
    ) : (
      visible.map((item) => {
        if (item.kind === "event") {
          return (
            <div className="event" data-k="history" key={item.id}>
              <EventView
                event={item.event}
                me={me}
                now={now}
                timeStyle={timeStyle}
                onToggleTime={toggleTimes}
              />
            </div>
          );
        }
        return (
          <article
            className={messageClass(item.category)}
            data-k={item.category === "internal" ? "internal" : "replies"}
            key={item.id}
          >
            <MessageView
              item={item}
              spaceName={spaceName}
              me={me}
              now={now}
              timeStyle={timeStyle}
              onToggleTime={toggleTimes}
            />
          </article>
        );
      })
    );

  const rail = (
    <aside className="rail">
      <DetailsSidebar
        ticket={ticket}
        spaceName={spaceName}
        me={me}
        now={now}
        onTicket={setTicket}
        onOpenSettings={onOpenSettings}
      />
      <TempoLog
        key={ticket.issue.key}
        ticket={ticket}
        onConnect={onConnectTempo}
      />
      <AiRailLock ticketKey={ticket.issue.key} />
      <AiRailSimilar
        ticketKey={ticket.issue.key}
        updated={ticket.issue.updated}
        messageCount={ticket.comments.length}
        onOpenTicket={onOpenTicket}
      />
    </aside>
  );

  return (
    <AdfContext.Provider value={adfEnv}>
      <div className="content tk-content" style={rootStyle} ref={contentRef}>
        {header}
        <div className="tk-body docked">
          <div className={"flow " + order}>
            {descriptionBox}
            <ChildTickets
              key={issue.key}
              ticketKey={issue.key}
              issueType={issue.issueType}
              fetchedAt={ticket.fetchedAt}
              onOpenTicket={onOpenTicket}
            />
            {activityHeader}
            <SummaryPanel
              ticketKey={issue.key}
              clientName={spaceName || "Client"}
            />
            <MessagesArea
              pending={commentsPending}
              empty={emptyActivity}
              className={msgsClass}
            >
              {messagesContent}
            </MessagesArea>
            {/* Docked to the bottom of the window in both orders. At the end of
              the page it sits after the last message, so it never covers it. */}
            <div className="composer-dock">{composer}</div>
          </div>
          {rail}
        </div>
      </div>
    </AdfContext.Provider>
  );
}
