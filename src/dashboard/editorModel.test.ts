import { describe, expect, it } from "vitest";
import type { Condition, Panel, PanelFilter } from "../bindings";
import {
  defaultCondition,
  defaultTitleRule,
  editorReducer,
  hasInvalidTitleRule,
  isInvalidTitleRule,
  parseList,
  type EditorAction,
} from "./editorModel";

function filter(): PanelFilter {
  return {
    source: { kind: "spaces", value: ["HAL"] },
    matchMode: "all",
    conditions: [
      { kind: "lastPublicReply", negate: false, from: "client" },
      { kind: "quietFor", days: 3 },
      { kind: "updatedWithin", days: 14 },
      { kind: "space", negate: false, keys: ["HAL", "BRT"] },
      { kind: "assignee", is: "unassigned" },
      { kind: "statusCategory", negate: true, category: "done" },
      { kind: "priority", names: ["High"] },
    ],
    titleRules: [
      { action: "prioritise", matcher: "contains", pattern: "URGENT" },
      { action: "exclude", matcher: "startsWith", pattern: "[Automated]" },
    ],
    sort: "latestClientReply",
  };
}

function basePanel(): Panel {
  return {
    id: "p1",
    title: "Client replied",
    accent: "#e4572e",
    width: "twoThirds",
    tall: true,
    kind: { type: "tickets", compact: false, filter: filter() },
  };
}

function panelFilter(panel: Panel): PanelFilter {
  if (panel.kind.type !== "tickets") throw new Error("expected a ticket panel");
  return panel.kind.filter;
}

function reduce(panel: Panel, action: EditorAction): Panel {
  return editorReducer(panel, action);
}

describe("editorReducer basics", () => {
  it("updates title and accent immutably", () => {
    const original = basePanel();
    const titled = reduce(original, { type: "title", value: "Renamed" });
    expect(titled.title).toBe("Renamed");
    expect(titled).not.toBe(original);
    expect(original.title).toBe("Client replied");
    expect(titled.kind).toBe(original.kind);

    const accented = reduce(original, { type: "accent", value: "#2b59c3" });
    expect(accented.accent).toBe("#2b59c3");
    expect(original.accent).toBe("#e4572e");
    expect(accented.kind).toBe(original.kind);
  });

  it("updates compact", () => {
    const original = basePanel();
    const updated = reduce(original, { type: "compact", value: true });
    expect(updated.kind.type === "tickets" && updated.kind.compact).toBe(true);
    expect(original.kind.type === "tickets" && original.kind.compact).toBe(false);
    expect(panelFilter(original)).toEqual(filter());
  });

  it("updates rows and clamps to 1..50", () => {
    const original = basePanel();
    const updated = reduce(original, { type: "rows", value: 20 });
    expect(updated.rows).toBe(20);
    expect(original.rows).toBeUndefined();
    expect(updated.kind).toBe(original.kind);

    expect(reduce(original, { type: "rows", value: 0 }).rows).toBe(1);
    expect(reduce(original, { type: "rows", value: -5 }).rows).toBe(1);
    expect(reduce(original, { type: "rows", value: 50 }).rows).toBe(50);
    expect(reduce(original, { type: "rows", value: 51 }).rows).toBe(50);
    expect(reduce(original, { type: "rows", value: 999 }).rows).toBe(50);
    expect(reduce(original, { type: "rows", value: 6.9 }).rows).toBe(6);
    expect(reduce(updated, { type: "rows", value: Number.NaN }).rows).toBe(20);
    expect(
      reduce(updated, { type: "rows", value: "30" as unknown as number }).rows,
    ).toBe(20);
  });
});

describe("source edits", () => {
  it("switches between Spaces and JQL", () => {
    const original = basePanel();
    const jql = reduce(original, { type: "sourceKind", value: "jql" });
    expect(panelFilter(jql).source).toEqual({ kind: "jql", value: "" });
    const spaces = reduce(jql, { type: "sourceKind", value: "spaces" });
    expect(panelFilter(spaces).source).toEqual({ kind: "spaces", value: [] });
    expect(panelFilter(original).source).toEqual({ kind: "spaces", value: ["HAL"] });
  });

  it("keeps the filter unchanged when choosing the same source kind", () => {
    const original = basePanel();
    const same = reduce(original, { type: "sourceKind", value: "spaces" });
    expect(panelFilter(same)).toBe(panelFilter(original));
  });

  it("parses comma-separated space keys", () => {
    const original = basePanel();
    const updated = reduce(original, { type: "spaces", value: " HAL, BRT ,, OKA " });
    expect(panelFilter(updated).source).toEqual({ kind: "spaces", value: ["HAL", "BRT", "OKA"] });
    expect(panelFilter(original).source).toEqual({ kind: "spaces", value: ["HAL"] });
  });

  it("ignores spaces edits while on JQL", () => {
    const original = reduce(basePanel(), { type: "sourceKind", value: "jql" });
    const updated = reduce(original, { type: "spaces", value: "HAL" });
    expect(panelFilter(updated).source).toEqual({ kind: "jql", value: "" });
  });

  it("updates JQL text and ignores it while on Spaces", () => {
    const original = basePanel();
    const ignored = reduce(original, { type: "jql", value: "project = HAL" });
    expect(panelFilter(ignored).source).toEqual({ kind: "spaces", value: ["HAL"] });
    const onJql = reduce(original, { type: "sourceKind", value: "jql" });
    const updated = reduce(onJql, { type: "jql", value: "project = HAL" });
    expect(panelFilter(updated).source).toEqual({ kind: "jql", value: "project = HAL" });
  });
});

describe("filter edits", () => {
  it("updates match mode", () => {
    const original = basePanel();
    const updated = reduce(original, { type: "matchMode", value: "any" });
    expect(panelFilter(updated).matchMode).toBe("any");
    expect(panelFilter(original).matchMode).toBe("all");
  });

  it("updates sort", () => {
    const original = basePanel();
    const updated = reduce(original, { type: "sort", value: "oldestFirst" });
    expect(panelFilter(updated).sort).toBe("oldestFirst");
    expect(panelFilter(original).sort).toBe("latestClientReply");
  });

  it("adds and removes conditions immutably", () => {
    const original = basePanel();
    const added = reduce(original, { type: "addCondition" });
    const conditions = panelFilter(added).conditions;
    expect(conditions).toHaveLength(8);
    expect(conditions[7]).toEqual({ kind: "lastPublicReply", negate: false, from: "client" });
    expect(panelFilter(original).conditions).toHaveLength(7);

    const removed = reduce(original, { type: "removeCondition", index: 1 });
    expect(panelFilter(removed).conditions.map((c) => c.kind)).toEqual([
      "lastPublicReply",
      "updatedWithin",
      "space",
      "assignee",
      "statusCategory",
      "priority",
    ]);
    expect(panelFilter(original).conditions).toHaveLength(7);
    const outOfRange = reduce(original, { type: "removeCondition", index: 99 });
    expect(panelFilter(outOfRange).conditions).toEqual(panelFilter(original).conditions);
  });

  it("replaces a condition when its kind changes", () => {
    const original = basePanel();
    const kinds: Condition["kind"][] = [
      "lastPublicReply",
      "quietFor",
      "updatedWithin",
      "space",
      "assignee",
      "statusCategory",
      "priority",
    ];
    for (const kind of kinds) {
      const updated = reduce(original, { type: "conditionKind", index: 0, value: kind });
      expect(panelFilter(updated).conditions[0]).toEqual(defaultCondition(kind));
      expect(panelFilter(original).conditions[0]).toEqual({
        kind: "lastPublicReply",
        negate: false,
        from: "client",
      });
    }
    const same = reduce(original, {
      type: "conditionKind",
      index: 0,
      value: "lastPublicReply",
    });
    expect(panelFilter(same).conditions[0]).toEqual(panelFilter(original).conditions[0]);
    const outOfRange = reduce(original, {
      type: "conditionKind",
      index: 99,
      value: "priority",
    });
    expect(panelFilter(outOfRange).conditions).toEqual(panelFilter(original).conditions);
  });

  it("updates condition negate for the kinds that support it", () => {
    const original = basePanel();
    const reply = reduce(original, { type: "conditionNegate", index: 0, value: true });
    expect(panelFilter(reply).conditions[0]).toEqual({
      kind: "lastPublicReply",
      negate: true,
      from: "client",
    });
    const space = reduce(original, { type: "conditionNegate", index: 3, value: true });
    expect(panelFilter(space).conditions[3]).toEqual({
      kind: "space",
      negate: true,
      keys: ["HAL", "BRT"],
    });
    const category = reduce(original, { type: "conditionNegate", index: 5, value: false });
    expect(panelFilter(category).conditions[5]).toEqual({
      kind: "statusCategory",
      negate: false,
      category: "done",
    });
    const quiet = reduce(original, { type: "conditionNegate", index: 1, value: true });
    expect(panelFilter(quiet).conditions[1]).toEqual({ kind: "quietFor", days: 3 });
    expect(panelFilter(original).conditions[0]).toEqual({
      kind: "lastPublicReply",
      negate: false,
      from: "client",
    });
  });

  it("updates last public reply party", () => {
    const original = basePanel();
    const updated = reduce(original, { type: "conditionFrom", index: 0, value: "team" });
    expect(panelFilter(updated).conditions[0]).toEqual({
      kind: "lastPublicReply",
      negate: false,
      from: "team",
    });
    const other = reduce(original, { type: "conditionFrom", index: 3, value: "team" });
    expect(panelFilter(other).conditions[3]).toEqual(panelFilter(original).conditions[3]);
  });

  it("updates days for quietFor and updatedWithin", () => {
    const original = basePanel();
    const quiet = reduce(original, { type: "conditionDays", index: 1, value: 5 });
    expect(panelFilter(quiet).conditions[1]).toEqual({ kind: "quietFor", days: 5 });
    const updated = reduce(original, { type: "conditionDays", index: 2, value: 30 });
    expect(panelFilter(updated).conditions[2]).toEqual({ kind: "updatedWithin", days: 30 });
    const clamped = reduce(original, { type: "conditionDays", index: 1, value: -4.7 });
    expect(panelFilter(clamped).conditions[1]).toEqual({ kind: "quietFor", days: 0 });
    const truncated = reduce(original, { type: "conditionDays", index: 2, value: 2.9 });
    expect(panelFilter(truncated).conditions[2]).toEqual({ kind: "updatedWithin", days: 2 });
    const nan = reduce(original, { type: "conditionDays", index: 2, value: Number.NaN });
    expect(panelFilter(nan).conditions[2]).toEqual({ kind: "updatedWithin", days: 0 });
    const reply = reduce(original, { type: "conditionDays", index: 0, value: 9 });
    expect(panelFilter(reply).conditions[0]).toEqual(panelFilter(original).conditions[0]);
  });

  it("updates space keys, assignee, status category and priority names", () => {
    const original = basePanel();
    const keys = reduce(original, {
      type: "conditionSpaceKeys",
      index: 3,
      value: [" INT ", "OKA", ""],
    });
    expect(panelFilter(keys).conditions[3]).toEqual({
      kind: "space",
      negate: false,
      keys: ["INT", "OKA"],
    });
    const assignee = reduce(original, { type: "conditionAssignee", index: 4, value: "me" });
    expect(panelFilter(assignee).conditions[4]).toEqual({ kind: "assignee", is: "me" });
    const category = reduce(original, {
      type: "conditionStatusCategory",
      index: 5,
      value: "inProgress",
    });
    expect(panelFilter(category).conditions[5]).toEqual({
      kind: "statusCategory",
      negate: true,
      category: "inProgress",
    });
    const priority = reduce(original, {
      type: "conditionPriorityNames",
      index: 6,
      value: ["High", " Highest "],
    });
    expect(panelFilter(priority).conditions[6]).toEqual({
      kind: "priority",
      names: ["High", "Highest"],
    });
    const wrongKind = reduce(original, { type: "conditionAssignee", index: 0, value: "me" });
    expect(panelFilter(wrongKind).conditions[0]).toEqual(panelFilter(original).conditions[0]);
  });
});

describe("title rule edits", () => {
  it("adds and removes title rules immutably", () => {
    const original = basePanel();
    const added = reduce(original, { type: "addTitleRule" });
    const rules = panelFilter(added).titleRules;
    expect(rules).toHaveLength(3);
    expect(rules[2]).toEqual(defaultTitleRule());
    expect(panelFilter(original).titleRules).toHaveLength(2);

    const removed = reduce(original, { type: "removeTitleRule", index: 0 });
    expect(panelFilter(removed).titleRules).toEqual([
      { action: "exclude", matcher: "startsWith", pattern: "[Automated]" },
    ]);
    expect(panelFilter(original).titleRules).toHaveLength(2);
    const outOfRange = reduce(original, { type: "removeTitleRule", index: 5 });
    expect(panelFilter(outOfRange).titleRules).toEqual(panelFilter(original).titleRules);
  });

  it("updates action, matcher and pattern", () => {
    const original = basePanel();
    const action = reduce(original, { type: "titleRuleAction", index: 0, value: "onlyShow" });
    expect(panelFilter(action).titleRules[0]).toEqual({
      action: "onlyShow",
      matcher: "contains",
      pattern: "URGENT",
    });
    const matcher = reduce(original, { type: "titleRuleMatcher", index: 0, value: "regex" });
    expect(panelFilter(matcher).titleRules[0]).toEqual({
      action: "prioritise",
      matcher: "regex",
      pattern: "URGENT",
    });
    const pattern = reduce(original, { type: "titleRulePattern", index: 1, value: "P1" });
    expect(panelFilter(pattern).titleRules[1]).toEqual({
      action: "exclude",
      matcher: "startsWith",
      pattern: "P1",
    });
    expect(panelFilter(original).titleRules[0]).toEqual({
      action: "prioritise",
      matcher: "contains",
      pattern: "URGENT",
    });
    const outOfRange = reduce(original, { type: "titleRulePattern", index: 9, value: "X" });
    expect(panelFilter(outOfRange).titleRules).toEqual(panelFilter(original).titleRules);
  });
});

describe("helpers", () => {
  it("parses comma-separated lists", () => {
    expect(parseList("HAL, BRT")).toEqual(["HAL", "BRT"]);
    expect(parseList("  , , ")).toEqual([]);
    expect(parseList("High,Highest")).toEqual(["High", "Highest"]);
  });

  it("returns defaults for each condition kind and title rules", () => {
    expect(defaultCondition("lastPublicReply")).toEqual({
      kind: "lastPublicReply",
      negate: false,
      from: "client",
    });
    expect(defaultCondition("quietFor")).toEqual({ kind: "quietFor", days: 3 });
    expect(defaultCondition("updatedWithin")).toEqual({ kind: "updatedWithin", days: 7 });
    expect(defaultCondition("space")).toEqual({ kind: "space", negate: false, keys: [] });
    expect(defaultCondition("assignee")).toEqual({ kind: "assignee", is: "me" });
    expect(defaultCondition("statusCategory")).toEqual({
      kind: "statusCategory",
      negate: false,
      category: "toDo",
    });
    expect(defaultCondition("priority")).toEqual({ kind: "priority", names: [] });
    expect(defaultTitleRule()).toEqual({
      action: "prioritise",
      matcher: "contains",
      pattern: "",
    });
  });

  it("detects invalid regex title rules", () => {
    expect(isInvalidTitleRule({ action: "onlyShow", matcher: "regex", pattern: "(" })).toBe(true);
    expect(isInvalidTitleRule({ action: "onlyShow", matcher: "regex", pattern: "[" })).toBe(true);
    expect(isInvalidTitleRule({ action: "onlyShow", matcher: "regex", pattern: "URGENT" })).toBe(
      false,
    );
    expect(isInvalidTitleRule({ action: "onlyShow", matcher: "regex", pattern: "  " })).toBe(
      false,
    );
    expect(isInvalidTitleRule({ action: "onlyShow", matcher: "contains", pattern: "(" })).toBe(
      false,
    );
    const panel = basePanel();
    expect(hasInvalidTitleRule(panel)).toBe(false);
    const invalid = reduce(panel, { type: "titleRuleMatcher", index: 0, value: "regex" });
    const broken = reduce(invalid, { type: "titleRulePattern", index: 0, value: "(" });
    expect(hasInvalidTitleRule(broken)).toBe(true);
  });

  it("leaves non-ticket panels alone for filter edits", () => {
    const notes: Panel = {
      id: "n",
      title: "Notes",
      accent: "#c48a1c",
      width: "third",
      tall: false,
      kind: { type: "notes", text: "hi" },
    };
    expect(reduce(notes, { type: "addCondition" })).toBe(notes);
    expect(reduce(notes, { type: "compact", value: true })).toBe(notes);
    expect(hasInvalidTitleRule(notes)).toBe(false);
  });
});
