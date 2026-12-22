import type {
  AssigneeChoice,
  ChangeResult,
  QuickActionChange,
  QuickActionInput,
  QuickActionPreset,
  QuickActionResult,
  QuickActions,
  ShowIn,
  SpaceScope,
  SpaceSummary,
  UndoResult,
  UserFieldChoice,
} from "../bindings";

export const QUICK_ACTIONS_VERSION = 2;

export const DEFAULT_QUICK_ACTIONS: QuickActions = {
  version: QUICK_ACTIONS_VERSION,
  presets: [
    {
      id: "send-and-wait",
      name: "Send and wait for customer",
      changes: [{ kind: "status", status: "Waiting for customer" }],
      showIn: { send: true, pots: false, actions: true },
      spaces: { all: true, keys: [] },
    },
    {
      id: "ill-take-it",
      name: "I'll take it",
      changes: [
        { kind: "assignee", assignee: { kind: "me" } },
        { kind: "status", status: "In progress" },
      ],
      showIn: { send: false, pots: true, actions: true },
      spaces: { all: true, keys: [] },
    },
    {
      id: "send-and-resolve",
      name: "Send and resolve",
      changes: [
        { kind: "status", status: "Resolved" },
        { kind: "resolution", resolution: "Done" },
      ],
      showIn: { send: true, pots: false, actions: true },
      spaces: { all: true, keys: [] },
    },
  ],
};

export function assigneeLabel(choice: AssigneeChoice): string {
  switch (choice.kind) {
    case "me":
      return "Me";
    case "unassigned":
      return "Unassigned";
    case "ask":
      return "Ask each time";
    case "person":
      return choice.displayName;
  }
}

export function userFieldChoiceLabel(choice: UserFieldChoice): string {
  switch (choice.kind) {
    case "me":
      return "Me";
    case "ask":
      return "Ask each time";
    case "sameAsAssignee":
      return "Same person as assignee";
    case "person":
      return choice.displayName;
  }
}

export function replyTypeLabel(reply: "replyToCustomer" | "internalNote"): string {
  return reply === "internalNote" ? "Internal note" : "Reply to customer";
}

export function describeChange(change: QuickActionChange): string {
  switch (change.kind) {
    case "status":
      return `Status: ${change.status || "Not set"}`;
    case "assignee":
      return `Assignee: ${assigneeLabel(change.assignee)}`;
    case "userField":
      return `${change.field}: ${userFieldChoiceLabel(change.value)}`;
    case "priority":
      return `Priority: ${change.priority || "Not set"}`;
    case "resolution":
      return `Resolution: ${change.resolution || "Not set"}`;
    case "label":
      return `Label + ${change.label || "Not set"}`;
    case "replyType":
      return `Reply type: ${replyTypeLabel(change.reply)}`;
  }
}

export function describePreset(
  preset: QuickActionPreset,
  options: { omitReplyType?: boolean } = {},
): string {
  const changes = preset.changes.filter(
    (change) => !(options.omitReplyType && change.kind === "replyType"),
  );
  return changes.map(describeChange).join(" · ");
}

export function scopeKeys(spaces: SpaceScope): string[] {
  return spaces.keys ?? [];
}

export function presetAppliesToSpace(preset: QuickActionPreset, spaceKey: string): boolean {
  if (preset.spaces.all) return true;
  const key = spaceKey.trim().toUpperCase();
  return scopeKeys(preset.spaces).some((candidate) => candidate.trim().toUpperCase() === key);
}

export function showInTags(showIn: ShowIn): string[] {
  const tags: string[] = [];
  if (showIn.send) tags.push("Send");
  if (showIn.pots) tags.push("Pots");
  if (showIn.actions) tags.push("Actions");
  return tags;
}

export function nextPresetId(presets: QuickActionPreset[]): string {
  const existing = new Set(presets.map((preset) => preset.id));
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    let id = `qa-${crypto.randomUUID()}`;
    while (existing.has(id)) id = `qa-${crypto.randomUUID()}`;
    return id;
  }
  let index = Date.now();
  let id = `qa-${index.toString(36)}`;
  while (existing.has(id)) {
    index += 1;
    id = `qa-${index.toString(36)}`;
  }
  return id;
}

export function presetChangeKey(change: QuickActionChange): string | null {
  switch (change.kind) {
    case "label":
      return null;
    case "userField":
      return `userField:${change.field.trim().toLowerCase()}`;
    default:
      return change.kind;
  }
}

export function changeFieldToken(change: QuickActionChange): string {
  return change.kind === "userField" ? `userField:${change.field}` : change.kind;
}

export function scopeSpaceKeys(preset: Pick<QuickActionPreset, "spaces">): string[] {
  return preset.spaces.all ? [] : [...scopeKeys(preset.spaces)];
}

export function spaceNameFor(spaces: SpaceSummary[], key: string): string {
  return spaces.find((summary) => summary.space.key === key)?.space.name ?? key;
}

// ---- Pots settings (stored in the ui key "pots") ---------------------------

export type PotsLayout = "2x2" | "2x3" | "3x3";
export type SpaceCantPolicy = "grey" | "skip";
export type MoreFieldsPolicy = "ask" | "skip";

export type PotsSettingsState = {
  layout: PotsLayout;
  /** Every preset id in the user's order; showIn.pots decides which are pots. */
  order: string[];
  ifSpaceCant: SpaceCantPolicy;
  ifMoreFields: MoreFieldsPolicy;
};

export const DEFAULT_POTS_SETTINGS: PotsSettingsState = {
  layout: "2x3",
  order: [],
  ifSpaceCant: "grey",
  ifMoreFields: "ask",
};

export function normalisePotsSettings(value: unknown): PotsSettingsState {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const layout =
    record.layout === "2x2" || record.layout === "2x3" || record.layout === "3x3"
      ? record.layout
      : DEFAULT_POTS_SETTINGS.layout;
  const order = Array.isArray(record.order)
    ? record.order.filter((id): id is string => typeof id === "string" && id.trim() !== "")
    : [];
  const ifSpaceCant =
    record.ifSpaceCant === "skip" || record.ifSpaceCant === "grey"
      ? record.ifSpaceCant
      : DEFAULT_POTS_SETTINGS.ifSpaceCant;
  const ifMoreFields =
    record.ifMoreFields === "skip" || record.ifMoreFields === "ask"
      ? record.ifMoreFields
      : DEFAULT_POTS_SETTINGS.ifMoreFields;
  const seen = new Set<string>();
  const uniqueOrder = order.filter((id) => {
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return { layout, order: uniqueOrder, ifSpaceCant, ifMoreFields };
}

export function orderedPresetIds(presets: QuickActionPreset[], order: string[]): string[] {
  const known = presets.map((preset) => preset.id);
  const knownSet = new Set(known);
  const stored = order.filter((id) => knownSet.has(id));
  const storedSet = new Set(stored);
  return [...stored, ...known.filter((id) => !storedSet.has(id))];
}

export function potsInOrder(presets: QuickActionPreset[], order: string[]): QuickActionPreset[] {
  const byId = new Map(presets.map((preset) => [preset.id, preset]));
  return orderedPresetIds(presets, order)
    .map((id) => byId.get(id))
    .filter((preset): preset is QuickActionPreset => preset !== undefined && Boolean(preset.showIn.pots));
}

export function layoutDimensions(layout: PotsLayout): { rows: number; cols: number } {
  switch (layout) {
    case "2x2":
      return { rows: 2, cols: 2 };
    case "3x3":
      return { rows: 3, cols: 3 };
    default:
      return { rows: 2, cols: 3 };
  }
}

// ---- Result copy ------------------------------------------------------------

export function appliedSummary(result: QuickActionResult): string {
  const parts: string[] = [];
  if (result.comment?.added) {
    parts.push(result.comment.public ? "Sent" : "Added internal note");
  }
  for (const step of result.steps) {
    if (step.status !== "applied") continue;
    if (step.change.kind === "replyType") continue;
    if (step.message.trim() !== "") parts.push(step.message);
  }
  return parts.join(", ");
}

function visibleSkip(message: string): boolean {
  return (
    message !== "" &&
    !message.startsWith("Already ") &&
    !message.startsWith("Label ") &&
    message !== "Only applies when sending a reply"
  );
}

export function runToastText(result: QuickActionResult): string {
  const applied = appliedSummary(result);
  const skipped = result.steps
    .filter((step) => step.status === "skipped" && visibleSkip(step.message))
    .map((step) => step.message);
  let text = applied || "Nothing changed";
  if (skipped.length > 0) text += `. Skipped: ${skipped.join("; ")}`;
  return text;
}

export function failedSummary(result: QuickActionResult): string {
  const done: string[] = [];
  if (result.comment?.added) done.push(result.comment.public ? "Sent" : "Added internal note");
  for (const step of result.steps) {
    if (step.status === "applied") {
      if (step.change.kind !== "replyType" && step.message.trim() !== "") done.push(step.message);
    }
  }
  const skipped: string[] = [];
  for (const step of result.steps) {
    if (step.status === "skipped" && visibleSkip(step.message)) skipped.push(step.message);
  }
  const parts: string[] = [];
  if (result.failed) parts.push(result.failed.replace(/\.?$/, "."));
  else {
    const failed = result.steps.find((step) => step.status === "failed");
    if (failed) parts.push(failed.message.replace(/\.?$/, "."));
  }
  if (done.length > 0) parts.push(`Done: ${done.join(", ")}.`);
  if (skipped.length > 0) parts.push(`Skipped: ${skipped.join("; ")}.`);
  return parts.join(" ");
}

export function skippedSummary(steps: ChangeResult[]): string {
  return steps
    .filter((step) => step.status === "skipped")
    .map((step) => step.message)
    .join("; ");
}

export function undoSummary(result: UndoResult): string {
  const parts: string[] = [];
  if (result.restored.length > 0) parts.push(`Restored ${result.restored.join(", ")}`);
  if (result.skipped.length > 0) parts.push(result.skipped.join("; "));
  if (result.failed) parts.push(result.failed);
  const message = parts.length > 0 ? parts.join(". ") : "Nothing to undo";
  return result.commentKept ? `${message}. The reply stays.` : message;
}

export function baseRunInput(overrides: Partial<QuickActionInput> = {}): QuickActionInput {
  return {
    comment: null,
    replyType: null,
    fromSend: false,
    asks: {},
    fields: {},
    skipMissingFields: false,
    ...overrides,
  };
}
