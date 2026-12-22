import type { ChangelogEntry, Status, StatusCategory, UserRef } from "../bindings";
import { statusColour } from "../dashboard/TicketPanel";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter((word) => word.length > 0);
  if (words.length === 0) return "";
  if (words.length === 1) return (words[0]?.[0] ?? "").toUpperCase();
  const first = words[0]?.[0] ?? "";
  const last = words[words.length - 1]?.[0] ?? "";
  return (first + last).toUpperCase().slice(0, 2);
}

function weekday(at: number): string {
  return WEEKDAYS[new Date(at).getDay()] ?? "";
}

function month(at: number): string {
  return MONTHS[new Date(at).getMonth()] ?? "";
}

function clock(at: number): string {
  const date = new Date(at);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function mondayKey(at: number): number {
  const date = new Date(at);
  const day = (date.getDay() + 6) % 7;
  const monday = new Date(date.getFullYear(), date.getMonth(), date.getDate() - day);
  return monday.getTime();
}

/** `16:46` today, `Wed 09:40` this week, `12 Nov` this year, `12 Nov 2025` older. */
export function formatActivityTime(at: number, now: number = Date.now()): string {
  const a = new Date(at);
  const n = new Date(now);
  if (
    a.getFullYear() === n.getFullYear() &&
    a.getMonth() === n.getMonth() &&
    a.getDate() === n.getDate()
  ) {
    return clock(at);
  }
  if (mondayKey(at) === mondayKey(now)) {
    return `${weekday(at)} ${clock(at)}`;
  }
  if (a.getFullYear() === n.getFullYear()) {
    return `${a.getDate()} ${month(at)}`;
  }
  return `${a.getDate()} ${month(at)} ${a.getFullYear()}`;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const RELATIVE_CUTOFF = 8 * WEEK;

/**
 * `now`, `5m ago`, `3h ago`, `2d ago`, `3w ago`; absolute after eight weeks.
 */
export function formatRelativeTime(at: number, now: number = Date.now()): string {
  const diff = Math.max(0, now - at);
  if (diff < MINUTE) return "now";
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)}m ago`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h ago`;
  if (diff < WEEK) return `${Math.floor(diff / DAY)}d ago`;
  if (diff < RELATIVE_CUTOFF) return `${Math.floor(diff / WEEK)}w ago`;
  return formatActivityTime(at, now);
}

export function formatFullTime(at: number): string {
  const date = new Date(at);
  return `${weekday(at)} ${date.getDate()} ${month(at)} ${date.getFullYear()}, ${clock(at)}`;
}

export function formatRailDate(at: number, now: number = Date.now()): string {
  const date = new Date(at);
  if (date.getFullYear() === new Date(now).getFullYear()) {
    return `${weekday(at)} ${date.getDate()} ${month(at)}`;
  }
  return `${date.getDate()} ${month(at)} ${date.getFullYear()}`;
}

export function formatUtcDate(at: number): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()] ?? ""} ${date.getUTCFullYear()}`;
}

/** `YYYY-MM-DD` from Jira's `duedate` as `15 Jan 2027` (the date stays local). */
export function formatDueDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return value;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const label = MONTHS[month];
  if (!label || !Number.isFinite(day) || day < 1 || day > 31) return value;
  return `${day} ${label} ${year}`;
}

export type EventPart =
  | { type: "text"; text: string }
  | { type: "b"; text: string }
  | { type: "status"; name: string; colour: string };

export type ActivityEvent = {
  id: string;
  at: number;
  author: UserRef | null;
  parts: EventPart[];
};

export type EventContext = {
  meAccountId?: string;
  meName?: string;
  currentStatus?: Status | null;
};

export function authorLabel(author: UserRef | null | undefined, meAccountId?: string): string {
  if (!author) return "Someone";
  if (meAccountId && author.accountId === meAccountId) return "You";
  return author.displayName || "Someone";
}

function isMe(value: string | null | undefined, ctx: EventContext): boolean {
  if (!value) return false;
  const trimmed = value.trim().toLowerCase();
  if (ctx.meName && trimmed === ctx.meName.trim().toLowerCase()) return true;
  if (ctx.meAccountId && trimmed === ctx.meAccountId.trim().toLowerCase()) return true;
  return false;
}

function statusCategoryFor(name: string, currentStatus?: Status | null): StatusCategory {
  if (currentStatus && currentStatus.name === name) return currentStatus.category;
  const lower = name.toLowerCase();
  if (/done|closed|resolved|complete|fixed|cancel/.test(lower)) return "done";
  if (/progress|waiting|review|testing/.test(lower)) return "inProgress";
  return "toDo";
}

function isShort(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 40 && !value.includes("\n");
}

function partsForItem(
  item: ChangelogEntry["items"][number],
  prefix: string,
  ctx: EventContext,
): EventPart[] {
  const field = (item.field ?? "").trim();
  const key = field.toLowerCase();
  const from = item.from ?? null;
  const to = item.to ?? null;

  if (key === "status") {
    const name = to || from || "None";
    const category = statusCategoryFor(name, ctx.currentStatus);
    const colour = statusColour({ id: "", name, category });
    return [
      { type: "text", text: `${prefix}set the status to ` },
      { type: "status", name, colour },
    ];
  }

  if (key === "assignee") {
    if (!to) return [{ type: "text", text: `${prefix}unassigned it` }];
    if (isMe(to, ctx)) {
      return [
        { type: "text", text: `${prefix}assigned it to ` },
        { type: "b", text: "you" },
      ];
    }
    return [
      { type: "text", text: `${prefix}assigned it to ` },
      { type: "b", text: to },
    ];
  }

  if (key === "priority") {
    if (from && to) {
      return [
        { type: "text", text: `${prefix}changed priority from ${from} to ` },
        { type: "b", text: to },
      ];
    }
    if (to) {
      return [
        { type: "text", text: `${prefix}changed priority to ` },
        { type: "b", text: to },
      ];
    }
    if (from) return [{ type: "text", text: `${prefix}changed priority from ${from}` }];
    return [{ type: "text", text: `${prefix}changed priority` }];
  }

  const label = field || "ticket";
  if (isShort(from) && isShort(to)) {
    return [
      { type: "text", text: `${prefix}changed ${label} from ` },
      { type: "b", text: from },
      { type: "text", text: " to " },
      { type: "b", text: to },
    ];
  }
  if (isShort(to) && !from) {
    return [
      { type: "text", text: `${prefix}changed ${label} to ` },
      { type: "b", text: to },
    ];
  }
  return [{ type: "text", text: `${prefix}changed ${label}` }];
}

export function createdEvent(reporter: UserRef | null | undefined, at: number, ctx: EventContext): ActivityEvent {
  const name = authorLabel(reporter, ctx.meAccountId);
  return {
    id: "created",
    at,
    author: reporter ?? null,
    parts: [{ type: "text", text: `${name} created the ticket` }],
  };
}

export function changeEvents(entry: ChangelogEntry, ctx: EventContext): ActivityEvent[] {
  const prefix = `${authorLabel(entry.author, ctx.meAccountId)} `;
  return entry.items.map((item, index) => ({
    id: `${entry.id}-${index}`,
    at: entry.created,
    author: entry.author ?? null,
    parts: partsForItem(item, prefix, ctx),
  }));
}
