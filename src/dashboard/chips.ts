import type {
  Condition,
  PanelFilter,
  Party,
  StatusCategory,
  TitleRule,
} from "../bindings";

export type FilterChip = { text: string; bold: string; prio?: boolean };

const PARTY: Record<Party, string> = {
  client: "client",
  team: "team",
  me: "me",
};

const CATEGORY: Record<StatusCategory, string> = {
  toDo: "To Do",
  inProgress: "In Progress",
  done: "Done",
};

const ASSIGNEE: Record<"me" | "unassigned" | "anyone", string> = {
  me: "me",
  unassigned: "none",
  anyone: "anyone",
};

function daysLabel(days: number): string {
  return days === 1 ? "1 day" : `${days} days`;
}

function negated(negate: boolean, label: string): string {
  return negate ? `not ${label}` : label;
}

function describeCondition(condition: Condition): FilterChip | null {
  switch (condition.kind) {
    case "lastPublicReply":
      return {
        text: "Last public reply",
        bold: negated(condition.negate, PARTY[condition.from]),
      };
    case "quietFor":
      return { text: "Quiet for", bold: daysLabel(condition.days) };
    case "updatedWithin":
      return { text: "Updated", bold: daysLabel(condition.days) };
    case "space":
      if (condition.keys.length === 0) return null;
      return {
        text: "Space",
        bold: condition.negate
          ? condition.keys.map((key) => `not ${key}`).join(", ")
          : condition.keys.join(", "),
      };
    case "assignee":
      return { text: "Assignee", bold: ASSIGNEE[condition.is] };
    case "statusCategory":
      return {
        text: "Status category",
        bold: negated(condition.negate, CATEGORY[condition.category]),
      };
    case "priority":
      if (condition.names.length === 0) return null;
      return { text: "Priority", bold: condition.names.join(", ") };
  }
}

function describeTitleRule(rule: TitleRule): FilterChip | null {
  const pattern = rule.pattern.trim();
  if (pattern === "") return null;
  const chip: FilterChip = {
    text: `Title \u201c${pattern}\u201d`,
    bold:
      rule.action === "prioritise"
        ? "first"
        : rule.action === "exclude"
          ? "hidden"
          : "only",
  };
  if (rule.action === "prioritise") chip.prio = true;
  return chip;
}

export function describeFilter(filter: PanelFilter): FilterChip[] {
  const chips: FilterChip[] = [];
  if (filter.matchMode === "any") {
    chips.push({ text: "Match", bold: "any" });
  }
  if (filter.source.kind === "spaces" && filter.source.value.length > 0) {
    chips.push({ text: "Space", bold: filter.source.value.join(", ") });
  } else if (filter.source.kind === "savedFilter" && filter.source.value.trim() !== "") {
    chips.push({ text: "Saved filter", bold: filter.source.value });
  }
  for (const condition of filter.conditions) {
    const chip = describeCondition(condition);
    if (chip) chips.push(chip);
  }
  for (const rule of filter.titleRules) {
    const chip = describeTitleRule(rule);
    if (chip) chips.push(chip);
  }
  return chips;
}
