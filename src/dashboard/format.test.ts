import { describe, expect, it } from "vitest";
import type { Condition, PanelFilter, Status } from "../bindings";
import {
  ageLabel,
  assigneeInitials,
  describeFilter,
  statusColour,
  whoLabel,
} from "./TicketPanel";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

function filter(overrides: Partial<PanelFilter> = {}): PanelFilter {
  return {
    source: { kind: "spaces", value: [] },
    matchMode: "all",
    conditions: [],
    titleRules: [],
    sort: "updated",
    ...overrides,
  };
}

function status(name: string, category: Status["category"]): Status {
  return { id: "s", name, category };
}

describe("ageLabel", () => {
  const now = 1_800_000_000_000;

  it("shows now under a minute and clamps the future", () => {
    expect(ageLabel(now, now)).toBe("now");
    expect(ageLabel(now - 59_000, now)).toBe("now");
    expect(ageLabel(now + 60_000, now)).toBe("now");
  });

  it("shows minutes and hours", () => {
    expect(ageLabel(now - 60_000, now)).toBe("1m");
    expect(ageLabel(now - 6 * 60_000, now)).toBe("6m");
    expect(ageLabel(now - 59 * 60_000, now)).toBe("59m");
    expect(ageLabel(now - HOUR, now)).toBe("1h");
    expect(ageLabel(now - 2 * HOUR, now)).toBe("2h");
    expect(ageLabel(now - 23 * HOUR, now)).toBe("23h");
  });

  it("shows days, weeks, months and years", () => {
    expect(ageLabel(now - DAY, now)).toBe("1d");
    expect(ageLabel(now - 3 * DAY, now)).toBe("3d");
    expect(ageLabel(now - 6 * DAY, now)).toBe("6d");
    expect(ageLabel(now - 7 * DAY, now)).toBe("1w");
    expect(ageLabel(now - 35 * DAY, now)).toBe("5w");
    expect(ageLabel(now - 41 * DAY, now)).toBe("5w");
    expect(ageLabel(now - 42 * DAY, now)).toBe("1mo");
    expect(ageLabel(now - 330 * DAY, now)).toBe("11mo");
    expect(ageLabel(now - 364 * DAY, now)).toBe("11mo");
    expect(ageLabel(now - 365 * DAY, now)).toBe("1y");
    expect(ageLabel(now - 730 * DAY, now)).toBe("2y");
  });
});

describe("describeFilter", () => {
  it("describes last public reply and its negation", () => {
    expect(
      describeFilter(
        filter({
          conditions: [{ kind: "lastPublicReply", negate: false, from: "client" }],
        }),
      ),
    ).toEqual([{ text: "Last public reply", bold: "client" }]);
    expect(
      describeFilter(
        filter({
          conditions: [{ kind: "lastPublicReply", negate: true, from: "client" }],
        }),
      ),
    ).toEqual([{ text: "Last public reply", bold: "not client" }]);
    expect(
      describeFilter(
        filter({
          conditions: [
            { kind: "lastPublicReply", negate: false, from: "team" },
            { kind: "lastPublicReply", negate: false, from: "me" },
          ],
        }),
      ),
    ).toEqual([
      { text: "Last public reply", bold: "team" },
      { text: "Last public reply", bold: "me" },
    ]);
  });

  it("describes status category", () => {
    expect(
      describeFilter(
        filter({
          conditions: [{ kind: "statusCategory", negate: true, category: "done" }],
        }),
      ),
    ).toEqual([{ text: "Status category", bold: "not Done" }]);
    expect(
      describeFilter(
        filter({
          conditions: [
            { kind: "statusCategory", negate: false, category: "toDo" },
            { kind: "statusCategory", negate: false, category: "inProgress" },
          ],
        }),
      ),
    ).toEqual([
      { text: "Status category", bold: "To Do" },
      { text: "Status category", bold: "In Progress" },
    ]);
  });

  it("describes updated within and quiet for", () => {
    expect(
      describeFilter(filter({ conditions: [{ kind: "updatedWithin", days: 14 }] })),
    ).toEqual([{ text: "Updated", bold: "14 days" }]);
    expect(
      describeFilter(filter({ conditions: [{ kind: "updatedWithin", days: 1 }] })),
    ).toEqual([{ text: "Updated", bold: "1 day" }]);
    expect(describeFilter(filter({ conditions: [{ kind: "quietFor", days: 3 }] }))).toEqual([
      { text: "Quiet for", bold: "3 days" },
    ]);
    expect(describeFilter(filter({ conditions: [{ kind: "quietFor", days: 1 }] }))).toEqual([
      { text: "Quiet for", bold: "1 day" },
    ]);
  });

  it("describes assignee", () => {
    expect(
      describeFilter(filter({ conditions: [{ kind: "assignee", is: "unassigned" }] })),
    ).toEqual([{ text: "Assignee", bold: "none" }]);
    expect(describeFilter(filter({ conditions: [{ kind: "assignee", is: "me" }] }))).toEqual([
      { text: "Assignee", bold: "me" },
    ]);
    expect(describeFilter(filter({ conditions: [{ kind: "assignee", is: "anyone" }] }))).toEqual([
      { text: "Assignee", bold: "anyone" },
    ]);
  });

  it("describes Space and Priority lists", () => {
    expect(
      describeFilter(
        filter({ conditions: [{ kind: "space", negate: false, keys: ["HAL", "BRT"] }] }),
      ),
    ).toEqual([{ text: "Space", bold: "HAL, BRT" }]);
    expect(
      describeFilter(filter({ conditions: [{ kind: "space", negate: true, keys: ["INT"] }] })),
    ).toEqual([{ text: "Space", bold: "not INT" }]);
    expect(
      describeFilter(
        filter({ conditions: [{ kind: "space", negate: true, keys: ["INT", "OKA"] }] }),
      ),
    ).toEqual([{ text: "Space", bold: "not INT, not OKA" }]);
    expect(
      describeFilter(
        filter({ conditions: [{ kind: "priority", names: ["High", "Highest"] }] }),
      ),
    ).toEqual([{ text: "Priority", bold: "High, Highest" }]);
    expect(
      describeFilter(filter({ conditions: [{ kind: "space", negate: false, keys: [] }] })),
    ).toEqual([]);
    expect(describeFilter(filter({ conditions: [{ kind: "priority", names: [] }] }))).toEqual([]);
  });

  it("describes prioritise, exclude and only show title rules", () => {
    const conditions: Condition[] = [];
    expect(
      describeFilter(
        filter({
          conditions,
          titleRules: [
            { action: "prioritise", matcher: "contains", pattern: "URGENT" },
            { action: "exclude", matcher: "startsWith", pattern: "[Automated]" },
            { action: "onlyShow", matcher: "regex", pattern: "^Re:" },
            { action: "exclude", matcher: "contains", pattern: "   " },
          ],
        }),
      ),
    ).toEqual([
      { text: "Title \u201cURGENT\u201d", bold: "first", prio: true },
      { text: "Title \u201c[Automated]\u201d", bold: "hidden" },
      { text: "Title \u201c^Re:\u201d", bold: "only" },
    ]);
  });

  it("prefixes a match any chip and keeps conditions before title rules", () => {
    const chips = describeFilter(
      filter({
        matchMode: "any",
        conditions: [{ kind: "updatedWithin", days: 14 }],
        titleRules: [{ action: "prioritise", matcher: "contains", pattern: "URGENT" }],
      }),
    );
    expect(chips.map((chip) => chip.text)).toEqual([
      "Match",
      "Updated",
      "Title \u201cURGENT\u201d",
    ]);
    expect(chips[0]).toEqual({ text: "Match", bold: "any" });
  });

  it("shows Spaces and saved filters but not JQL", () => {
    expect(describeFilter(filter({ source: { kind: "jql", value: "project = HAL" } }))).toEqual([]);
    expect(
      describeFilter(filter({ source: { kind: "spaces", value: ["HAL", "BRT"] } })),
    ).toEqual([{ text: "Space", bold: "HAL, BRT" }]);
    expect(
      describeFilter(filter({ source: { kind: "savedFilter", value: "10042" } })),
    ).toEqual([{ text: "Saved filter", bold: "10042" }]);
  });
});

describe("statusColour", () => {
  it("maps status categories and customer statuses to dot colours", () => {
    expect(statusColour(status("Done", "done"))).toBe("#2f9a5c");
    expect(statusColour(status("Waiting for customer", "toDo"))).toBe("#7a8aa3");
    expect(statusColour(status("Waiting for CUSTOMER", "inProgress"))).toBe("#7a8aa3");
    expect(statusColour(status("In progress", "inProgress"))).toBe("#2e6fd1");
    expect(statusColour(status("Waiting for support", "toDo"))).toBe("#d39012");
    expect(statusColour(status("Customer", "done"))).toBe("#2f9a5c");
  });
});

describe("assigneeInitials", () => {
  it("uses the first letters of the first and last word, uppercase", () => {
    expect(assigneeInitials("Sam O'Neill")).toBe("SO");
    expect(assigneeInitials("Priya Nair")).toBe("PN");
    expect(assigneeInitials("mary jane watson")).toBe("MW");
    expect(assigneeInitials("  Cher  ")).toBe("C");
    expect(assigneeInitials("Maximiliana Featherstonehaugh-Worthington III")).toBe("MI");
    expect(assigneeInitials("")).toBe("");
  });
});

describe("whoLabel", () => {
  const reporter = { accountId: "r", displayName: "Aoife Kelly", kind: "customer" as const };
  const mark = { accountId: "m", displayName: "Mark Daley", kind: "customer" as const };
  const sam = { accountId: "s", displayName: "Sam O'Neill", kind: "atlassian" as const };
  const at = 1_000;

  it("uses the client author name", () => {
    expect(
      whoLabel({
        reporter,
        lastReply: { author: mark, party: "client", at },
      }),
    ).toBe("Mark Daley");
  });

  it("uses You asked for my reply", () => {
    expect(
      whoLabel({
        reporter,
        lastReply: { author: { ...sam, accountId: "me" }, party: "me", at },
      }),
    ).toBe("You asked Aoife Kelly");
  });

  it("uses teammate first name asked", () => {
    expect(
      whoLabel({
        reporter,
        lastReply: { author: sam, party: "team", at },
      }),
    ).toBe("Sam asked Aoife Kelly");
  });

  it("falls back to the reporter and then nothing", () => {
    expect(whoLabel({ reporter })).toBe("Aoife Kelly");
    expect(whoLabel({})).toBe("");
    expect(whoLabel({ reporter: null, lastReply: null })).toBe("");
  });
});
