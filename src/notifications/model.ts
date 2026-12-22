import type {
  DndDuration,
  DndSettings,
  NotificationEvent,
  NotificationMatrix,
  NotificationRule,
  NotificationSettings,
  QuietHours,
  RuleAction,
} from "../bindings";
import { ageLabel } from "../dashboard/TicketPanel";

export type MatrixEvent = Exclude<NotificationEvent, "summary">;
export type MatrixGroup = "assignedToMe" | "watching" | "followedSpaces";

export const MATRIX_EVENTS: { id: MatrixEvent; label: string; key: keyof NotificationMatrix }[] = [
  { id: "clientReplied", label: "Client replied", key: "clientReplied" },
  { id: "colleagueReplied", label: "Colleague replied", key: "colleagueReplied" },
  { id: "internalNote", label: "Internal note", key: "internalNote" },
  { id: "mentioned", label: "Mentioned", key: "mentioned" },
  { id: "assignedToMe", label: "Assigned to me", key: "assignedToMe" },
  { id: "statusChanged", label: "Status changed", key: "statusChanged" },
  { id: "priorityRaised", label: "Priority raised", key: "priorityRaised" },
  { id: "slaDueIn30Min", label: "SLA due in 30 min", key: "slaDueIn30Min" },
  { id: "newTicket", label: "New ticket", key: "newTicket" },
];

export const MATRIX_GROUPS: { id: MatrixGroup; label: string; key: "assigned" | "watching" | "followed" }[] = [
  { id: "assignedToMe", label: "Assigned to me", key: "assigned" },
  { id: "watching", label: "Watching", key: "watching" },
  { id: "followedSpaces", label: "Followed Spaces", key: "followed" },
];

/** Cells that don't make sense for a row are shown as a dash, as in the design. */
export function matrixApplicable(event: MatrixEvent, group: MatrixGroup): boolean {
  if (event === "assignedToMe") return group === "assignedToMe";
  if (event === "newTicket") return group === "followedSpaces";
  return true;
}

export const SLA_ROW_REASON = "SLA data isn't synced yet";

export function matrixCell(
  matrix: NotificationMatrix,
  event: MatrixEvent,
  group: MatrixGroup,
): boolean {
  const row = matrix[event] as Record<string, boolean> | undefined;
  const groupDef = MATRIX_GROUPS.find((candidate) => candidate.id === group);
  return Boolean(row && groupDef && row[groupDef.key]);
}

export function setMatrixCell(
  matrix: NotificationMatrix,
  event: MatrixEvent,
  group: MatrixGroup,
  enabled: boolean,
): NotificationMatrix {
  const groupDef = MATRIX_GROUPS.find((candidate) => candidate.id === group);
  if (!groupDef || !matrixApplicable(event, group)) return matrix;
  const row = matrix[event] as Record<string, boolean>;
  return {
    ...matrix,
    [event]: { ...row, [groupDef.key]: enabled },
  };
}

const DAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const DAY_LONG = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

export const WEEKDAYS = DAY_SHORT.map((short, index) => ({
  index,
  short,
  label: DAY_LONG[index] ?? short,
}));

export function formatMinute(minute: number): string {
  const clamped = Math.max(0, Math.min(1440, Math.round(minute)));
  if (clamped === 1440) return "24:00";
  const hours = Math.floor(clamped / 60);
  const mins = clamped % 60;
  return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}`;
}

export function parseTimeInput(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const mins = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(mins) || hours < 0 || hours > 24) return null;
  if (hours === 24 && mins !== 0) return null;
  if (mins < 0 || mins > 59) return null;
  return hours * 60 + mins;
}

export function describeDays(days: number[]): string {
  const clean = [...new Set(days.filter((day) => day >= 0 && day <= 6))].sort((a, b) => a - b);
  if (clean.length === 0) return "No days";
  if (clean.length === 7) return "Every day";
  const key = clean.join(",");
  if (key === "0,1,2,3,4") return "Weekdays";
  if (key === "5,6") return "Weekends";
  // Consecutive runs read better as Mon to Wed.
  const runs: string[] = [];
  let start = clean[0] ?? 0;
  let previous = start;
  for (const day of clean.slice(1)) {
    if (day === previous + 1) {
      previous = day;
      continue;
    }
    runs.push(runLabel(start, previous));
    start = day;
    previous = day;
  }
  runs.push(runLabel(start, previous));
  return runs.join(", ");
}

function runLabel(start: number, end: number): string {
  if (start === end) return DAY_SHORT[start] ?? "";
  if (start === 0 && end === 4) return "Weekdays";
  if (start === 5 && end === 6) return "Weekends";
  return `${DAY_SHORT[start]} to ${DAY_SHORT[end]}`;
}

export function describeQuietHours(quiet: QuietHours): string {
  const days = describeDays(quiet.days);
  if (quiet.startMinute === quiet.endMinute) return `${days}, all day`;
  return `${days}, ${formatMinute(quiet.startMinute)} to ${formatMinute(quiet.endMinute)}`;
}

export function dndUntil(duration: DndDuration, now: Date = new Date()): number | null {
  if (duration === "oneHour") return now.getTime() + 60 * 60 * 1000;
  if (duration === "untilTomorrow") {
    const tomorrow = new Date(now.getTime());
    tomorrow.setHours(24, 0, 0, 0);
    return tomorrow.getTime();
  }
  return null;
}

export function dndActive(dnd: DndSettings, now: number = Date.now()): boolean {
  return dnd.enabled && (dnd.until == null || now < dnd.until);
}

export const RULE_ACTIONS: { value: RuleAction; label: string; then: string }[] = [
  { value: "notify", label: "Notify", then: "Notify" },
  { value: "notifyWithSound", label: "Notify with sound", then: "Notify with sound" },
  { value: "mute", label: "Mute", then: "Mute" },
];

export const PRIORITIES = ["Lowest", "Low", "Medium", "High", "Highest"] as const;

export function actionLabel(action: RuleAction): string {
  return RULE_ACTIONS.find((candidate) => candidate.value === action)?.then ?? "Notify";
}

export function conditionsEmpty(rule: NotificationRule): boolean {
  const c = rule.conditions;
  return (
    (c.titleContains ?? []).length === 0 &&
    !c.client?.trim() &&
    !c.reporterDomain?.trim() &&
    !c.priority?.trim()
  );
}

export function cleanRule(rule: NotificationRule): NotificationRule {
  const titleContains = (rule.conditions.titleContains ?? [])
    .map((word) => word.trim())
    .filter((word) => word.length > 0);
  const client = rule.conditions.client?.trim() || null;
  const reporterDomain = rule.conditions.reporterDomain?.trim().replace(/^@/, "").toLowerCase() || null;
  const priority = rule.conditions.priority?.trim() || null;
  return {
    ...rule,
    conditions: {
      titleContains,
      client,
      reporterDomain,
      priority,
    },
    ignoreDnd: rule.action === "mute" ? false : Boolean(rule.ignoreDnd),
  };
}

export function formatNotificationTime(created: number, now: number): string {
  const age = ageLabel(created, now);
  if (age === "now") return "just now";
  const unit = age.slice(-1);
  const value = age.slice(0, -1);
  switch (unit) {
    case "m":
      return `${value} min ago`;
    case "h":
      return `${value} hr ago`;
    case "d":
      return `${value} ${value === "1" ? "day" : "days"} ago`;
    case "w":
      return `${value} ${value === "1" ? "wk" : "wks"} ago`;
    case "y":
      return `${value} ${value === "1" ? "yr" : "yrs"} ago`;
    default:
      if (age.endsWith("mo")) return `${age.slice(0, -2)} mo ago`;
      return `${age} ago`;
  }
}

export function defaultNotificationSettings(): NotificationSettings {
  return {
    version: 1,
    masterEnabled: true,
    dnd: { enabled: false, duration: "oneHour", until: null },
    quietHours: {
      enabled: false,
      days: [0, 1, 2, 3, 4],
      startMinute: 18 * 60,
      endMinute: 9 * 60,
    },
    matrix: {
      clientReplied: { assigned: true, watching: true, followed: false },
      colleagueReplied: { assigned: true, watching: false, followed: false },
      internalNote: { assigned: false, watching: false, followed: false },
      mentioned: { assigned: true, watching: true, followed: true },
      assignedToMe: { assigned: false, watching: false, followed: false },
      statusChanged: { assigned: false, watching: false, followed: false },
      priorityRaised: { assigned: true, watching: true, followed: false },
      slaDueIn30Min: { assigned: true, watching: true, followed: false },
      newTicket: { assigned: false, watching: false, followed: true },
    },
    rules: [
      {
        id: "rule-urgent",
        enabled: true,
        conditions: { titleContains: ["URGENT"], client: null, reporterDomain: null, priority: null },
        action: "notifyWithSound",
        ignoreDnd: true,
      },
      {
        id: "rule-client",
        enabled: true,
        conditions: {
          titleContains: [],
          client: "Halden Logistics",
          reporterDomain: null,
          priority: null,
        },
        action: "notify",
        ignoreDnd: false,
      },
      {
        id: "rule-reporter",
        enabled: true,
        conditions: {
          titleContains: [],
          client: null,
          reporterDomain: "marlowfinch.example",
          priority: "Highest",
        },
        action: "notifyWithSound",
        ignoreDnd: false,
      },
      {
        id: "rule-automated",
        enabled: true,
        conditions: {
          titleContains: ["[Automated]", "newsletter"],
          client: null,
          reporterDomain: null,
          priority: null,
        },
        action: "mute",
        ignoreDnd: false,
      },
    ],
  };
}
