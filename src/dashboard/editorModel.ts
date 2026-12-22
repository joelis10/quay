import {
  PANEL_ROWS_DEFAULT,
  PANEL_ROWS_MAX,
  type AssigneeIs,
  type Condition,
  type MatchMode,
  type Panel,
  type PanelFilter,
  type Party,
  type SortOrder,
  type Source,
  type StatusCategory,
  type TitleAction,
  type TitleMatch,
  type TitleRule,
} from "../bindings";

export type TicketsKind = Extract<Panel["kind"], { type: "tickets" }>;

export type EditorAction =
  | { type: "title"; value: string }
  | { type: "accent"; value: string }
  | { type: "sourceKind"; value: "spaces" | "jql" }
  | { type: "spaces"; value: string }
  | { type: "jql"; value: string }
  | { type: "matchMode"; value: MatchMode }
  | { type: "conditionKind"; index: number; value: Condition["kind"] }
  | { type: "conditionNegate"; index: number; value: boolean }
  | { type: "conditionFrom"; index: number; value: Party }
  | { type: "conditionDays"; index: number; value: number }
  | { type: "conditionSpaceKeys"; index: number; value: string[] }
  | { type: "conditionAssignee"; index: number; value: AssigneeIs }
  | { type: "conditionStatusCategory"; index: number; value: StatusCategory }
  | { type: "conditionPriorityNames"; index: number; value: string[] }
  | { type: "addCondition" }
  | { type: "removeCondition"; index: number }
  | { type: "titleRuleAction"; index: number; value: TitleAction }
  | { type: "titleRuleMatcher"; index: number; value: TitleMatch }
  | { type: "titleRulePattern"; index: number; value: string }
  | { type: "addTitleRule" }
  | { type: "removeTitleRule"; index: number }
  | { type: "sort"; value: SortOrder }
  | { type: "compact"; value: boolean }
  | { type: "rows"; value: number };

export function clampRows(value: number): number {
  if (!Number.isFinite(value)) return PANEL_ROWS_DEFAULT;
  return Math.min(PANEL_ROWS_MAX, Math.max(1, Math.trunc(value)));
}

export function parseList(text: string): string[] {
  return text
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function cleanList(values: string[]): string[] {
  return values.map((part) => part.trim()).filter((part) => part.length > 0);
}

export function defaultCondition(kind: Condition["kind"]): Condition {
  switch (kind) {
    case "lastPublicReply":
      return { kind, negate: false, from: "client" };
    case "quietFor":
      return { kind, days: 3 };
    case "updatedWithin":
      return { kind, days: 7 };
    case "space":
      return { kind, negate: false, keys: [] };
    case "assignee":
      return { kind, is: "me" };
    case "statusCategory":
      return { kind, negate: false, category: "toDo" };
    case "priority":
      return { kind, names: [] };
  }
}

export function defaultTitleRule(): TitleRule {
  return { action: "prioritise", matcher: "contains", pattern: "" };
}

export function isInvalidTitleRule(rule: TitleRule): boolean {
  if (rule.matcher !== "regex" || rule.pattern.trim() === "") return false;
  try {
    new RegExp(rule.pattern);
    return false;
  } catch {
    return true;
  }
}

export function hasInvalidTitleRule(panel: Panel): boolean {
  if (panel.kind.type !== "tickets") return false;
  return panel.kind.filter.titleRules.some(isInvalidTitleRule);
}

function updateKind(panel: Panel, update: (kind: TicketsKind) => TicketsKind): Panel {
  if (panel.kind.type !== "tickets") return panel;
  return { ...panel, kind: update(panel.kind) };
}

function updateFilter(panel: Panel, update: (filter: PanelFilter) => PanelFilter): Panel {
  return updateKind(panel, (kind) => ({ ...kind, filter: update(kind.filter) }));
}

function updateCondition(
  panel: Panel,
  index: number,
  update: (condition: Condition) => Condition,
): Panel {
  return updateFilter(panel, (filter) => {
    const current = filter.conditions[index];
    if (!current) return filter;
    const conditions = filter.conditions.slice();
    conditions[index] = update(current);
    return { ...filter, conditions };
  });
}

function updateTitleRule(
  panel: Panel,
  index: number,
  update: (rule: TitleRule) => TitleRule,
): Panel {
  return updateFilter(panel, (filter) => {
    const current = filter.titleRules[index];
    if (!current) return filter;
    const titleRules = filter.titleRules.slice();
    titleRules[index] = update(current);
    return { ...filter, titleRules };
  });
}

function cleanDays(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

export function editorReducer(panel: Panel, action: EditorAction): Panel {
  switch (action.type) {
    case "title":
      return { ...panel, title: action.value };
    case "accent":
      return { ...panel, accent: action.value };
    case "compact":
      return updateKind(panel, (kind) => ({ ...kind, compact: action.value }));
    case "rows":
      if (typeof action.value !== "number" || !Number.isFinite(action.value)) return panel;
      return { ...panel, rows: clampRows(action.value) };
    case "sourceKind":
      return updateFilter(panel, (filter) => {
        if (filter.source.kind === action.value) return filter;
        const source: Source =
          action.value === "spaces"
            ? { kind: "spaces", value: [] }
            : { kind: "jql", value: "" };
        return { ...filter, source };
      });
    case "spaces":
      return updateFilter(panel, (filter) =>
        filter.source.kind === "spaces"
          ? { ...filter, source: { kind: "spaces", value: parseList(action.value) } }
          : filter,
      );
    case "jql":
      return updateFilter(panel, (filter) =>
        filter.source.kind === "jql"
          ? { ...filter, source: { kind: "jql", value: action.value } }
          : filter,
      );
    case "matchMode":
      return updateFilter(panel, (filter) => ({ ...filter, matchMode: action.value }));
    case "sort":
      return updateFilter(panel, (filter) => ({ ...filter, sort: action.value }));
    case "addCondition":
      return updateFilter(panel, (filter) => ({
        ...filter,
        conditions: [...filter.conditions, defaultCondition("lastPublicReply")],
      }));
    case "removeCondition":
      return updateFilter(panel, (filter) => ({
        ...filter,
        conditions: filter.conditions.filter((_, index) => index !== action.index),
      }));
    case "conditionKind":
      return updateCondition(panel, action.index, (condition) =>
        condition.kind === action.value ? condition : defaultCondition(action.value),
      );
    case "conditionNegate":
      return updateCondition(panel, action.index, (condition) =>
        condition.kind === "lastPublicReply" ||
        condition.kind === "space" ||
        condition.kind === "statusCategory"
          ? { ...condition, negate: action.value }
          : condition,
      );
    case "conditionFrom":
      return updateCondition(panel, action.index, (condition) =>
        condition.kind === "lastPublicReply" ? { ...condition, from: action.value } : condition,
      );
    case "conditionDays":
      return updateCondition(panel, action.index, (condition) =>
        condition.kind === "quietFor" || condition.kind === "updatedWithin"
          ? { ...condition, days: cleanDays(action.value) }
          : condition,
      );
    case "conditionSpaceKeys":
      return updateCondition(panel, action.index, (condition) =>
        condition.kind === "space"
          ? { ...condition, keys: cleanList(action.value) }
          : condition,
      );
    case "conditionAssignee":
      return updateCondition(panel, action.index, (condition) =>
        condition.kind === "assignee" ? { ...condition, is: action.value } : condition,
      );
    case "conditionStatusCategory":
      return updateCondition(panel, action.index, (condition) =>
        condition.kind === "statusCategory"
          ? { ...condition, category: action.value }
          : condition,
      );
    case "conditionPriorityNames":
      return updateCondition(panel, action.index, (condition) =>
        condition.kind === "priority"
          ? { ...condition, names: cleanList(action.value) }
          : condition,
      );
    case "addTitleRule":
      return updateFilter(panel, (filter) => ({
        ...filter,
        titleRules: [...filter.titleRules, defaultTitleRule()],
      }));
    case "removeTitleRule":
      return updateFilter(panel, (filter) => ({
        ...filter,
        titleRules: filter.titleRules.filter((_, index) => index !== action.index),
      }));
    case "titleRuleAction":
      return updateTitleRule(panel, action.index, (rule) => ({ ...rule, action: action.value }));
    case "titleRuleMatcher":
      return updateTitleRule(panel, action.index, (rule) => ({ ...rule, matcher: action.value }));
    case "titleRulePattern":
      return updateTitleRule(panel, action.index, (rule) => ({ ...rule, pattern: action.value }));
  }
}
