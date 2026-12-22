import { describe, expect, it } from "vitest";
import type { ChangelogEntry, Status, UserRef } from "../bindings";
import {
  changeEvents,
  createdEvent,
  formatActivityTime,
  formatDueDate,
  formatFullTime,
  formatInitials,
  formatRailDate,
  formatRelativeTime,
  type ActivityEvent,
  type EventPart,
} from "./format";

const LOCAL_NOW = new Date(2026, 11, 18, 18, 0, 0).getTime();

function local(year: number, month: number, day: number, hour: number, minute: number): number {
  return new Date(year, month, day, hour, minute, 0).getTime();
}

function textOf(parts: EventPart[]): string {
  return parts
    .map((part) => (part.type === "status" ? part.name : part.text))
    .join("");
}

function entry(
  items: ChangelogEntry["items"],
  author: UserRef | null = { accountId: "a-1", displayName: "Priya Nair", kind: "atlassian" },
  created = LOCAL_NOW - 60_000,
): ChangelogEntry {
  return { id: "chg-1", issueId: "issue-1", author, created, items };
}

const one = (events: ActivityEvent[]): ActivityEvent => {
  const first = events[0];
  if (!first) throw new Error("missing event");
  return first;
};

describe("time formatting", () => {
  it("shows time only for today", () => {
    expect(formatActivityTime(local(2026, 11, 18, 16, 46), LOCAL_NOW)).toBe("16:46");
  });

  it("shows weekday and time earlier this week", () => {
    expect(formatActivityTime(local(2026, 11, 16, 9, 40), LOCAL_NOW)).toBe("Wed 09:40");
  });

  it("shows day and month earlier this year", () => {
    expect(formatActivityTime(local(2026, 10, 12, 9, 0), LOCAL_NOW)).toBe("12 Nov");
  });

  it("shows day, month and year for older dates", () => {
    expect(formatActivityTime(local(2025, 10, 12, 9, 0), LOCAL_NOW)).toBe("12 Nov 2025");
  });

  it("formats a full date and time for the title", () => {
    expect(formatFullTime(local(2026, 11, 16, 9, 40))).toBe("Wed 16 Dec 2026, 09:40");
  });

  it("formats rail dates with weekday this year and full date older", () => {
    expect(formatRailDate(local(2026, 11, 15, 8, 0), LOCAL_NOW)).toBe("Tue 15 Dec");
    expect(formatRailDate(local(2025, 10, 12, 8, 0), LOCAL_NOW)).toBe("12 Nov 2025");
  });

  it("formats relative times at each boundary", () => {
    const MINUTE = 60_000;
    const HOUR = 60 * MINUTE;
    const DAY = 24 * HOUR;
    expect(formatRelativeTime(LOCAL_NOW - 30_000, LOCAL_NOW)).toBe("now");
    expect(formatRelativeTime(LOCAL_NOW - 59_000, LOCAL_NOW)).toBe("now");
    expect(formatRelativeTime(LOCAL_NOW + 10_000, LOCAL_NOW)).toBe("now");
    expect(formatRelativeTime(LOCAL_NOW - MINUTE, LOCAL_NOW)).toBe("1m ago");
    expect(formatRelativeTime(LOCAL_NOW - 59 * MINUTE, LOCAL_NOW)).toBe("59m ago");
    expect(formatRelativeTime(LOCAL_NOW - HOUR, LOCAL_NOW)).toBe("1h ago");
    expect(formatRelativeTime(LOCAL_NOW - 23 * HOUR, LOCAL_NOW)).toBe("23h ago");
    expect(formatRelativeTime(LOCAL_NOW - DAY, LOCAL_NOW)).toBe("1d ago");
    expect(formatRelativeTime(LOCAL_NOW - 6 * DAY, LOCAL_NOW)).toBe("6d ago");
    expect(formatRelativeTime(LOCAL_NOW - 7 * DAY, LOCAL_NOW)).toBe("1w ago");
    expect(formatRelativeTime(LOCAL_NOW - 55 * DAY, LOCAL_NOW)).toBe("7w ago");
  });

  it("falls back to the absolute form at eight weeks", () => {
    const at = LOCAL_NOW - 56 * 86_400_000;
    expect(formatRelativeTime(at, LOCAL_NOW)).toBe("23 Oct");
    expect(formatRelativeTime(at, LOCAL_NOW)).toBe(formatActivityTime(at, LOCAL_NOW));
    const older = local(2025, 10, 12, 9, 0);
    expect(formatRelativeTime(older, LOCAL_NOW)).toBe("12 Nov 2025");
  });

  it("makes initials from the first and last names", () => {
    expect(formatInitials("Mark Daley")).toBe("MD");
    expect(formatInitials("Maximiliana Featherstonehaugh-Worthington")).toBe("MF");
    expect(formatInitials("Prince")).toBe("P");
    expect(formatInitials("  ")).toBe("");
  });
});

describe("event wording", () => {
  const ctx = { meAccountId: "me", meName: "Sam Okafor", currentStatus: { id: "s", name: "Waiting for client", category: "inProgress" } as Status };

  it("writes the created event with the reporter", () => {
    const event = createdEvent(
      { accountId: "c-1", displayName: "Mark Daley", kind: "customer" },
      LOCAL_NOW,
      ctx,
    );
    expect(textOf(event.parts)).toBe("Mark Daley created the ticket");
    expect(event.at).toBe(LOCAL_NOW);
  });

  it("uses You for my own created event", () => {
    const event = createdEvent({ accountId: "me", displayName: "Sam Okafor", kind: "atlassian" }, LOCAL_NOW, ctx);
    expect(textOf(event.parts)).toBe("You created the ticket");
  });

  it("writes status changes with a coloured status pill", () => {
    const event = one(changeEvents(entry([{ field: "status", from: "Open", to: "In progress" }]), ctx));
    expect(textOf(event.parts)).toBe("Priya Nair set the status to In progress");
    const pill = event.parts.find((part) => part.type === "status");
    expect(pill && pill.type === "status" ? pill.colour : "").toBe("#2e6fd1");
  });

  it("colours the matching current status by its category", () => {
    const waiting = { ...ctx, currentStatus: { id: "s2", name: "Waiting for customer", category: "toDo" } as Status };
    const event = one(
      changeEvents(entry([{ field: "status", from: "Open", to: "Waiting for customer" }]), waiting),
    );
    const pill = event.parts.find((part) => part.type === "status");
    expect(pill && pill.type === "status" ? pill.colour : "").toBe("#7a8aa3");
  });

  it("writes assignee changes, You when it is me, and unassigned", () => {
    const assigned = one(changeEvents(entry([{ field: "assignee", from: null, to: "Sam Okafor" }]), ctx));
    expect(textOf(assigned.parts)).toBe("Priya Nair assigned it to you");
    const other = one(changeEvents(entry([{ field: "assignee", from: null, to: "John Ahern" }]), ctx));
    expect(textOf(other.parts)).toBe("Priya Nair assigned it to John Ahern");
    const unassigned = one(changeEvents(entry([{ field: "assignee", from: "John Ahern", to: null }]), ctx));
    expect(textOf(unassigned.parts)).toBe("Priya Nair unassigned it");
  });

  it("writes priority changes", () => {
    const event = one(changeEvents(entry([{ field: "priority", from: "Medium", to: "High" }]), ctx));
    expect(textOf(event.parts)).toBe("Priya Nair changed priority from Medium to High");
  });

  it("writes other field changes with from and to when short", () => {
    const short = one(changeEvents(entry([{ field: "labels", from: "support", to: "escalation" }]), ctx));
    expect(textOf(short.parts)).toBe("Priya Nair changed labels from support to escalation");
  });

  it("drops from and to for other fields when long", () => {
    const long = one(
      changeEvents(
        entry([{ field: "description", from: "a".repeat(80), to: "b".repeat(80) }]),
        ctx,
      ),
    );
    expect(textOf(long.parts)).toBe("Priya Nair changed description");
  });

  it("handles a missing author and multiple items in one entry", () => {
    const events = changeEvents(
      entry(
        [
          { field: "priority", from: "Low", to: "Medium" },
          { field: "labels", from: "a", to: "b" },
        ],
        null,
      ),
      ctx,
    );
    expect(events).toHaveLength(2);
    expect(textOf(events[0]?.parts ?? [])).toBe("Someone changed priority from Low to Medium");
    expect(textOf(events[1]?.parts ?? [])).toBe("Someone changed labels from a to b");
  });
});

describe("formatDueDate", () => {
  it("formats Jira's YYYY-MM-DD without a time zone shift", () => {
    expect(formatDueDate("2027-01-15")).toBe("15 Jan 2027");
    expect(formatDueDate("2027-12-01")).toBe("1 Dec 2027");
    expect(formatDueDate("not a date")).toBe("not a date");
  });
});
