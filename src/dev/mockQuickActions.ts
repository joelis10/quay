import {
  events,
  type AskField,
  type ChangeResult,
  type Comment,
  type CustomUserField,
  type NamedChoice,
  type PlannedStep,
  type Priority,
  type QuickActionChange,
  type QuickActionInput,
  type QuickActionPlan,
  type QuickActionPreset,
  type QuickActionResult,
  type QuickActions,
  type RequiredField,
  type SpaceSummary,
  type Status,
  type StepOutcome,
  type Ticket,
  type UndoResult,
  type UserRef,
} from "../bindings";
import {
  mockApproversFieldKey,
  mockParticipantsFieldKey,
  putMockTicket,
} from "./mockTicketActions";
import { DEFAULT_QUICK_ACTIONS, QUICK_ACTIONS_VERSION } from "../actions/model";
import { adfPlainText } from "../ticket/editor/convert";

const STORAGE_KEY = "quay.mock.quickActions";
const ME: UserRef = {
  accountId: "5b10a2844c20165700ede21g",
  displayName: "Sam Okafor",
  kind: "atlassian",
  email: "sam.okafor@halden.example",
  avatarUrl: null,
};
const AGENTS: UserRef[] = [
  ME,
  {
    accountId: "5b10a2844c20165700ede22p",
    displayName: "Priya Nandakumar",
    kind: "atlassian",
    email: "priya.nandakumar@halden.example",
    avatarUrl: null,
  },
  {
    accountId: "5b10a2844c20165700ede23q",
    displayName: "Aisha Khan",
    kind: "atlassian",
    email: "aisha.khan@halden.example",
    avatarUrl: null,
  },
  {
    accountId: "5b10a2844c20165700ede24r",
    displayName: "John Ahern",
    kind: "atlassian",
    email: "john.ahern@halden.example",
    avatarUrl: null,
  },
];

const STATUSES: Status[] = [
  { id: "0", name: "Open", category: "toDo" },
  { id: "1", name: "Waiting for support", category: "toDo" },
  { id: "2", name: "Waiting for customer", category: "inProgress" },
  { id: "9", name: "Waiting for client", category: "inProgress" },
  { id: "3", name: "In progress", category: "inProgress" },
  { id: "4", name: "In QA", category: "inProgress" },
  { id: "5", name: "Pending", category: "inProgress" },
  { id: "6", name: "Resolved", category: "done" },
  { id: "7", name: "Closed", category: "done" },
];
const WORST_STATUS: Status = {
  id: "8",
  name: "Waiting for third-party vendor response",
  category: "inProgress",
};
const PRIORITIES: Priority[] = [
  { id: "1", name: "Highest" },
  { id: "2", name: "High" },
  { id: "3", name: "Medium" },
  { id: "4", name: "Low" },
  { id: "5", name: "Lowest" },
];
const RESOLUTIONS: NamedChoice[] = [
  { id: "1", name: "Done" },
  { id: "2", name: "Duplicate" },
  { id: "3", name: "Won't do" },
  { id: "4", name: "Cannot reproduce" },
];
const USER_FIELDS: CustomUserField[] = [
  { id: "customfield_10050", name: "Approvers", multi: true },
  { id: "customfield_10051", name: "Reviewer", multi: false },
  { id: "customfield_10061", name: "Request participants", multi: true },
];

function userFieldDefs(): CustomUserField[] {
  return USER_FIELDS.map((field) => {
    if (field.name === "Approvers") return { ...field, id: mockApproversFieldKey() };
    if (field.name === "Request participants") {
      return { ...field, id: mockParticipantsFieldKey() };
    }
    return field;
  });
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function invalid(message: string): { kind: "invalid"; message: string } {
  return { kind: "invalid", message };
}

function statusesForSpace(spaceKey: string, worst: boolean): Status[] {
  const all = worst ? [...STATUSES, WORST_STATUS] : STATUSES;
  if (spaceKey.toUpperCase() === "OKA") {
    return all.filter((status) => status.name !== "In QA" && status.name !== "Pending");
  }
  return all;
}

function editableCustomField(name: string, spaceKey: string): boolean {
  const lower = name.trim().toLowerCase();
  const key = spaceKey.toUpperCase();
  if (lower === "approvers") return key === "HAL" || key === "BRT";
  if (lower === "reviewer") return key === "BRT";
  if (lower === "request participants") return key === "HAL" || key === "BRT";
  return false;
}

function findStatus(name: string, spaceKey: string, worst: boolean): Status | undefined {
  return statusesForSpace(spaceKey, worst).find(
    (status) => status.name.toLowerCase() === name.trim().toLowerCase(),
  );
}

function findNamed<T extends { name: string }>(items: T[], name: string): T | undefined {
  return items.find((item) => item.name.toLowerCase() === name.trim().toLowerCase());
}

function loadStored(): QuickActions {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return copy(DEFAULT_QUICK_ACTIONS);
    const parsed = JSON.parse(raw) as QuickActions;
    if (parsed && typeof parsed === "object" && Array.isArray(parsed.presets)) {
      return {
        version: typeof parsed.version === "number" ? parsed.version : QUICK_ACTIONS_VERSION,
        presets: copy(parsed.presets),
      };
    }
  } catch {
    // Ignore unreadable storage in the browser mock.
  }
  return copy(DEFAULT_QUICK_ACTIONS);
}

function saveStored(data: QuickActions): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Ignore storage failures in the browser mock.
  }
}

type UndoRecord = {
  key: string;
  commentAdded: boolean;
  previousStatus: Status | null;
  previousPriority: { value: Priority | null } | null;
  previousAssignee: { user: UserRef | null } | null;
  previousResolution: { value: string | null } | null;
  previousLabels: string[] | null;
  previousUserFields: Record<string, string[]>;
};

type MockAction = {
  priority?: Priority;
  resolution?: string;
  labels: string[];
  assignee?: { user: UserRef | null };
  userFields: { field: string; accountIds: string[] }[];
  status?: Status;
  comment?: { body: string; bodyAdf: string; public: boolean };
};

type Built = {
  plan: QuickActionPlan;
  action: MockAction;
};

export type MockQuickActions = ReturnType<typeof createMockQuickActions>;

export function createMockQuickActions(options: {
  spaces: SpaceSummary[];
  worst: boolean;
  loadTicket: (key: string) => Promise<Ticket | null>;
}) {
  const { spaces, worst, loadTicket } = options;
  let data = loadStored();
  let undoCounter = 0;
  const undos = new Map<string, UndoRecord>();
  const userFields = new Map<string, string[]>();

  const spaceName = (spaceKey: string) =>
    spaces.find((summary) => summary.space.key === spaceKey)?.space.name ?? spaceKey;

  const fieldKey = (issueKey: string, field: string) => `${issueKey}:${field.toLowerCase()}`;

  const ticketPeople = (ticket: Ticket): Map<string, UserRef> => {
    const people = new Map<string, UserRef>();
    const add = (user: UserRef | null | undefined) => {
      if (user) people.set(user.accountId, user);
    };
    add(ME);
    for (const user of AGENTS) add(user);
    add(ticket.issue.reporter);
    add(ticket.issue.assignee);
    for (const user of ticket.issue.requestParticipants) add(user);
    for (const user of ticket.issue.approvers) add(user);
    return people;
  };

  const resolvePerson = (ticket: Ticket, accountId: string): UserRef => {
    const known = ticketPeople(ticket).get(accountId);
    if (known) return copy(known);
    return {
      accountId,
      displayName: accountId,
      kind: "atlassian",
      email: null,
      avatarUrl: null,
    };
  };

  const userFieldName = (storageKey: string): string => {
    const index = storageKey.indexOf(":");
    return index >= 0 ? storageKey.slice(index + 1).toLowerCase() : storageKey.toLowerCase();
  };

  const parseUserFilter = (query: string): UserRef[] => {
    const needle = query.trim().toLowerCase();
    return AGENTS.filter((user) => {
      if (needle === "") return true;
      return (
        user.displayName.toLowerCase().includes(needle) ||
        (user.email ?? "").toLowerCase().includes(needle)
      );
    }).slice(0, 20);
  };

  function build(
    preset: QuickActionPreset,
    ticket: Ticket,
    input: QuickActionInput,
    run: boolean,
  ): Built {
    const key = ticket.issue.key;
    const spaceKey = ticket.issue.spaceKey;
    const name = spaceName(spaceKey);
    const action: MockAction = { labels: [], userFields: [] };
    const asks: AskField[] = [];
    const needsFields: RequiredField[] = [];
    let blockedReason: string | null = null;
    const steps: PlannedStep[] = [];
    const ask = (field: string, label: string) => {
      if (!asks.some((item) => item.field === field)) asks.push({ field, label });
    };
    const blockedOutcome = (reason: string): StepOutcome =>
      run ? { kind: "skip", reason } : { kind: "blocked", reason };
    const firstBlocker = (reason: string) => {
      if (blockedReason === null) blockedReason = reason;
    };

    if (!preset.spaces.all && !(preset.spaces.keys ?? []).some((k) => k.toUpperCase() === spaceKey.toUpperCase())) {
      const reason = `Not for ${name}`;
      return {
        plan: {
          ticketKey: key,
          presetId: preset.id,
          presetName: preset.name,
          blockedReason: reason,
          asks: [],
          needsFields: [],
          steps: preset.changes.map((change) => ({ change, outcome: blockedOutcome(reason) })),
        },
        action,
      };
    }

    const replyChange = preset.changes.find((c): c is Extract<QuickActionChange, { kind: "replyType" }> => c.kind === "replyType")?.reply;
    const commentAdfRaw = typeof input.commentAdf === "string" ? input.commentAdf.trim() : "";
    let commentAdfJson: string | null = null;
    let commentAdfText = "";
    if (commentAdfRaw !== "") {
      try {
        const parsed = JSON.parse(commentAdfRaw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          commentAdfJson = commentAdfRaw;
          commentAdfText = adfPlainText(parsed).trim();
        }
      } catch {
        commentAdfJson = null;
      }
    }
    const plainComment = (input.comment ?? "").trim();
    const commentText = plainComment !== "" ? plainComment : commentAdfText;
    const effectiveReply = replyChange ?? input.replyType ?? "replyToCustomer";
    const assigneeChange = preset.changes.find((c): c is Extract<QuickActionChange, { kind: "assignee" }> => c.kind === "assignee");
    const resolvedAssignee = (() => {
      if (!assigneeChange) return undefined;
      const choice = assigneeChange.assignee;
      switch (choice.kind) {
        case "me":
          return { user: ME };
        case "unassigned":
          return { user: null };
        case "person":
          return {
            user: {
              accountId: choice.accountId,
              displayName: choice.displayName,
              kind: "atlassian" as const,
              email: null,
              avatarUrl: null,
            },
          };
        case "ask": {
          const id = input.asks?.assignee?.trim();
          if (!id) return "ask" as const;
          const found = AGENTS.find((user) => user.accountId === id);
          return {
            user: found ?? {
              accountId: id,
              displayName: "Colleague",
              kind: "atlassian" as const,
              email: null,
              avatarUrl: null,
            },
          };
        }
      }
    })();

    const resolutionChange = preset.changes.find((c): c is Extract<QuickActionChange, { kind: "resolution" }> => c.kind === "resolution");
    const resolutionChoice = resolutionChange ? findNamed(RESOLUTIONS, resolutionChange.resolution) : undefined;
    const priorityChange = preset.changes.find((c): c is Extract<QuickActionChange, { kind: "priority" }> => c.kind === "priority");
    const priorityChoice = priorityChange ? findNamed(PRIORITIES, priorityChange.priority) : undefined;

    for (const change of preset.changes) {
      let outcome: StepOutcome;
      switch (change.kind) {
        case "status": {
          const target = change.status.trim();
          if (target.toLowerCase() === ticket.issue.status.name.toLowerCase()) {
            outcome = { kind: "skip", reason: `Already ${ticket.issue.status.name}` };
            break;
          }
          const status = findStatus(target, spaceKey, worst);
          if (!status) {
            const reason = `No ${target} status in ${name}`;
            firstBlocker(reason);
            outcome = blockedOutcome(reason);
            break;
          }
          const required: RequiredField[] = [];
          if (status.name === "Resolved") {
            const satisfiedByPreset = Boolean(resolutionChoice);
            const answer = input.fields?.resolution;
            const satisfiedByAnswer =
              answer?.kind === "resolution" && (answer.id.trim() !== "" || answer.name.trim() !== "");
            if (!satisfiedByPreset && !satisfiedByAnswer) {
              required.push({
                key: "resolution",
                name: "Resolution",
                kind: "resolution",
                multi: false,
                options: RESOLUTIONS,
              });
            }
            if (!satisfiedByPreset && satisfiedByAnswer && answer?.kind === "resolution") {
              const chosen =
                findNamed(RESOLUTIONS, answer.name) ?? RESOLUTIONS.find((item) => item.id === answer.id);
              action.resolution = chosen?.name ?? (answer.name || "Done");
            }
          }
          if (required.length > 0) {
            if (input.skipMissingFields) {
              outcome = { kind: "skip", reason: `Needs ${required.map((r) => r.name).join(", ")} in Jira` };
            } else {
              for (const field of required) needsFields.push(field);
              outcome = {
                kind: "needFields",
                transitionId: `t-${status.id}`,
                status: status.name,
                fields: required,
              };
            }
          } else {
            action.status = status;
            outcome = { kind: "apply", summary: `moved to ${status.name}` };
          }
          break;
        }
        case "priority": {
          const choice = priorityChoice;
          if (!choice) {
            const reason = `No ${change.priority} priority in ${name}`;
            firstBlocker(reason);
            outcome = blockedOutcome(reason);
            break;
          }
          if (ticket.issue.priority?.name.toLowerCase() === choice.name.toLowerCase()) {
            outcome = { kind: "skip", reason: `Already ${choice.name}` };
          } else {
            action.priority = choice;
            outcome = { kind: "apply", summary: `set priority to ${choice.name}` };
          }
          break;
        }
        case "resolution": {
          const choice = resolutionChoice;
          if (!choice) {
            const reason = `No ${change.resolution} resolution in ${name}`;
            firstBlocker(reason);
            outcome = blockedOutcome(reason);
            break;
          }
          if (ticket.issue.resolution?.toLowerCase() === choice.name.toLowerCase()) {
            outcome = { kind: "skip", reason: `Already ${choice.name}` };
          } else {
            action.resolution = choice.name;
            outcome = { kind: "apply", summary: `set resolution to ${choice.name}` };
          }
          break;
        }
        case "label": {
          const label = change.label.trim();
          const already =
            ticket.issue.labels.some((existing) => existing.toLowerCase() === label.toLowerCase()) ||
            action.labels.some((existing) => existing.toLowerCase() === label.toLowerCase());
          if (already) {
            outcome = { kind: "skip", reason: `Label ${label} is already there` };
          } else {
            action.labels.push(label);
            outcome = { kind: "apply", summary: `added label ${label}` };
          }
          break;
        }
        case "assignee": {
          if (resolvedAssignee === "ask") {
            ask("assignee", "Assignee");
            outcome = { kind: "ask", field: "assignee", label: "Assignee" };
            break;
          }
          if (!resolvedAssignee) {
            outcome = { kind: "skip", reason: "No assignee change" };
            break;
          }
          const currentId = ticket.issue.assignee?.accountId ?? null;
          const nextId = resolvedAssignee.user?.accountId ?? null;
          if (currentId === nextId) {
            outcome = { kind: "skip", reason: "Already assigned" };
          } else {
            action.assignee = { user: resolvedAssignee.user };
            const summary =
              resolvedAssignee.user === null
                ? "unassigned"
                : nextId === ME.accountId
                  ? "assigned to you"
                  : `assigned to ${resolvedAssignee.user.displayName}`;
            outcome = { kind: "apply", summary };
          }
          break;
        }
        case "userField": {
          const fieldName = change.field.trim();
          if (!editableCustomField(fieldName, spaceKey)) {
            const reason = `No ${fieldName} field in ${name}`;
            firstBlocker(reason);
            outcome = blockedOutcome(reason);
            break;
          }
          const value = change.value;
          let ids: string[] | null = null;
          if (value.kind === "me") ids = [ME.accountId];
          else if (value.kind === "person") ids = [value.accountId];
          else if (value.kind === "ask") {
            const picked = input.asks?.[fieldName]?.trim();
            if (picked) ids = [picked];
          } else if (value.kind === "sameAsAssignee") {
            if (resolvedAssignee === "ask") {
              ask("assignee", "Assignee");
              outcome = { kind: "ask", field: "assignee", label: "Assignee" };
              break;
            }
            if (!assigneeChange) {
              const current = ticket.issue.assignee;
              ids = current ? [current.accountId] : null;
            } else if (resolvedAssignee) {
              ids = resolvedAssignee.user ? [resolvedAssignee.user.accountId] : null;
            }
          }
          if (!ids) {
            if (value.kind === "ask") {
              ask(fieldName, fieldName);
              outcome = { kind: "ask", field: fieldName, label: fieldName };
            } else {
              outcome = { kind: "skip", reason: "No assignee to copy" };
            }
          } else {
            action.userFields.push({ field: fieldName, accountIds: ids });
            const summary =
              value.kind === "sameAsAssignee"
                ? `set ${fieldName} to the assignee`
                : value.kind === "ask"
                  ? `set ${fieldName} to the person picked`
                  : value.kind === "me"
                    ? `set ${fieldName} to ${ME.displayName}`
                    : `set ${fieldName} to ${value.displayName}`;
            outcome = { kind: "apply", summary };
          }
          break;
        }
        case "replyType": {
          if (!input.fromSend) {
            outcome = { kind: "skip", reason: "Only applies when sending a reply" };
          } else if (commentText === "") {
            outcome = { kind: "skip", reason: "Nothing to send" };
          } else if (!ticket.isRequest) {
            outcome = { kind: "skip", reason: "Comments are always public on this ticket" };
          } else {
            outcome = {
              kind: "apply",
              summary: effectiveReply === "internalNote" ? "added as an internal note" : "replied to the customer",
            };
          }
          break;
        }
      }
      steps.push({ change, outcome });
    }

    if (run && blockedReason !== null && !preset.spaces.all) {
      return {
        plan: {
          ticketKey: key,
          presetId: preset.id,
          presetName: preset.name,
          blockedReason,
          asks: [],
          needsFields: [],
          steps: preset.changes.map((change) => ({ change, outcome: { kind: "skip", reason: blockedReason ?? "" } })),
        },
        action,
      };
    }

    if (commentText !== "") {
      action.comment = {
        body: commentText,
        bodyAdf:
          commentAdfJson ??
          JSON.stringify({
            type: "doc",
            version: 1,
            content: [{ type: "paragraph", content: [{ type: "text", text: commentText }] }],
          }),
        public: effectiveReply !== "internalNote",
      };
    }

    return {
      plan: {
        ticketKey: key,
        presetId: preset.id,
        presetName: preset.name,
        blockedReason,
        asks,
        needsFields,
        steps,
      },
      action,
    };
  }

  async function applyRun(
    key: string,
    preset: QuickActionPreset,
    input: QuickActionInput,
  ): Promise<QuickActionResult> {
    const loaded = await loadTicket(key);
    if (!loaded) throw invalid("Ticket not found");
    const ticket = copy(loaded);
    const built = build(preset, ticket, input, true);
    if (built.plan.asks.length > 0) {
      throw invalid(`Pick a person for ${built.plan.asks[0]?.label ?? "a person"}`);
    }
    if (built.plan.needsFields.length > 0) {
      throw invalid(
        `More fields are needed in Jira: ${built.plan.needsFields.map((field) => field.name).join(", ")}`,
      );
    }
    const scopeBlocked =
      built.plan.blockedReason !== null &&
      !preset.spaces.all &&
      !(preset.spaces.keys ?? []).some((space) => space.toUpperCase() === ticket.issue.spaceKey.toUpperCase());
    await delay(350);
    const now = Date.now();
    const previous: UndoRecord = {
      key,
      commentAdded: false,
      previousStatus: null,
      previousPriority: null,
      previousAssignee: null,
      previousResolution: null,
      previousLabels: null,
      previousUserFields: {},
    };
    let commentResult: QuickActionResult["comment"] = null;
    let wrote = false;
    const action = built.action;

    if (!scopeBlocked) {
      if (action.comment) {
        const author = ME;
        const comment: Comment = {
          id: `mock-qa-comment-${now}`,
          issueId: ticket.issue.id,
          author: copy(author),
          bodyAdf: action.comment.bodyAdf,
          bodyText: action.comment.body,
          public: ticket.isRequest ? action.comment.public : true,
          created: now,
          updated: now,
        };
        ticket.comments.push(comment);
        ticket.issue.updated = now;
        previous.commentAdded = true;
        commentResult = { added: true, public: action.comment.public, error: null };
        wrote = true;
      }
      if (action.priority) {
        previous.previousPriority = {
          value: ticket.issue.priority ? copy(ticket.issue.priority) : null,
        };
        ticket.issue.priority = copy(action.priority);
        wrote = true;
      }
      if (action.resolution) {
        previous.previousResolution = { value: ticket.issue.resolution ?? null };
        ticket.issue.resolution = action.resolution;
        wrote = true;
      }
      if (action.labels.length > 0) {
        previous.previousLabels = [...ticket.issue.labels];
        for (const label of action.labels) {
          if (!ticket.issue.labels.includes(label)) ticket.issue.labels.push(label);
        }
        wrote = true;
      }
      for (const field of action.userFields) {
        const storageKey = fieldKey(key, field.field);
        const name = userFieldName(storageKey);
        if (name === "approvers") {
          previous.previousUserFields[storageKey] = ticket.issue.approvers.map(
            (person) => person.accountId,
          );
          ticket.issue.approvers = field.accountIds.map((id) => resolvePerson(ticket, id));
        } else if (name === "request participants") {
          previous.previousUserFields[storageKey] = ticket.issue.requestParticipants.map(
            (person) => person.accountId,
          );
          ticket.issue.requestParticipants = field.accountIds.map((id) =>
            resolvePerson(ticket, id),
          );
        } else {
          previous.previousUserFields[storageKey] = [...(userFields.get(storageKey) ?? [])];
        }
        userFields.set(storageKey, [...field.accountIds]);
        wrote = true;
      }
      if (action.assignee) {
        previous.previousAssignee = {
          user: ticket.issue.assignee ? copy(ticket.issue.assignee) : null,
        };
        ticket.issue.assignee = action.assignee.user ? copy(action.assignee.user) : null;
        wrote = true;
      }
      if (action.status) {
        const from = ticket.issue.status;
        previous.previousStatus = copy(from);
        const beforeResolution = ticket.issue.resolution ?? null;
        ticket.issue.status = copy(action.status);
        if (action.status.category === "done") {
          if (!ticket.issue.resolution) ticket.issue.resolution = "Done";
        } else {
          ticket.issue.resolution = null;
        }
        if ((ticket.issue.resolution ?? null) !== beforeResolution && previous.previousResolution === null) {
          previous.previousResolution = { value: beforeResolution };
        }
        ticket.issue.updated = now;
        ticket.changelog.push({
          id: `mock-qa-chg-${now}`,
          issueId: ticket.issue.id,
          author: copy(ME),
          created: now,
          items: [{ field: "Status", from: from.name, to: action.status.name }],
        });
        wrote = true;
      }
      if (wrote) {
        ticket.issue.updated = now;
        putMockTicket(ticket);
      }
    }

    const steps: ChangeResult[] = built.plan.steps.map((step) => {
      if (step.outcome.kind === "apply") {
        return { change: step.change, status: "applied", message: step.outcome.summary };
      }
      if (step.outcome.kind === "skip" || step.outcome.kind === "blocked") {
        return {
          change: step.change,
          status: "skipped",
          message: step.outcome.kind === "skip" ? step.outcome.reason : step.outcome.reason,
        };
      }
      return { change: step.change, status: "notRun", message: "" };
    });

    let undoToken: string | null = null;
    if (wrote) {
      undoCounter += 1;
      undoToken = `mock-undo-${now}-${undoCounter}`;
      undos.set(undoToken, previous);
      void events.cacheChanged
        .emit({ keys: [key], queries: [], spaces: false, worklogs: false })
        .catch(() => {});
    }
    return {
      ticketKey: key,
      presetId: preset.id,
      presetName: preset.name,
      comment: commentResult,
      steps,
      failed: null,
      undoToken,
      ticket: copy(ticket),
    };
  }

  async function applyUndo(key: string, token: string): Promise<UndoResult> {
    const record = undos.get(token);
    if (!record || record.key.toUpperCase() !== key.toUpperCase()) {
      throw invalid("That undo is no longer available");
    }
    undos.delete(token);
    const loaded = await loadTicket(key);
    if (!loaded) throw invalid("Ticket not found");
    const ticket = copy(loaded);
    const restored: string[] = [];
    const skipped: string[] = [];
    if (record.previousPriority !== null) {
      ticket.issue.priority = record.previousPriority.value
        ? copy(record.previousPriority.value)
        : null;
      restored.push("priority");
    }
    if (record.previousResolution !== null) {
      ticket.issue.resolution = record.previousResolution.value;
      restored.push("resolution");
    }
    if (record.previousLabels !== null) {
      ticket.issue.labels = [...record.previousLabels];
      restored.push("labels");
    }
    const userFieldKeys = Object.keys(record.previousUserFields);
    for (const storageKey of userFieldKeys) {
      const previousIds = record.previousUserFields[storageKey] ?? [];
      userFields.set(storageKey, [...previousIds]);
      const name = userFieldName(storageKey);
      if (name === "approvers") {
        ticket.issue.approvers = previousIds.map((id) => resolvePerson(ticket, id));
      } else if (name === "request participants") {
        ticket.issue.requestParticipants = previousIds.map((id) => resolvePerson(ticket, id));
      }
    }
    if (userFieldKeys.length > 0) restored.push("fields");
    if (record.previousAssignee !== null) {
      ticket.issue.assignee = record.previousAssignee.user
        ? copy(record.previousAssignee.user)
        : null;
      restored.push("assignee");
    }
    const previousStatus = record.previousStatus;
    if (previousStatus && ticket.issue.status.name.toLowerCase() !== previousStatus.name.toLowerCase()) {
      const exists = findStatus(previousStatus.name, ticket.issue.spaceKey, worst);
      if (exists) {
        ticket.issue.status = copy(exists);
        if (exists.category === "done" && !ticket.issue.resolution) {
          ticket.issue.resolution = "Done";
        }
        restored.push("status");
      } else {
        skipped.push(
          `No transition back to ${previousStatus.name}, so the status stayed at ${ticket.issue.status.name}`,
        );
      }
    }
    ticket.issue.updated = Date.now();
    putMockTicket(ticket);
    void events.cacheChanged
      .emit({ keys: [key], queries: [], spaces: false, worklogs: false })
      .catch(() => {});
    return {
      ticketKey: key,
      restored,
      skipped,
      failed: null,
      commentKept: record.commentAdded,
      ticket: copy(ticket),
    };
  }

  function handle(cmd: string, payload: Record<string, unknown>): unknown | Promise<unknown> | undefined {
    switch (cmd) {
      case "quick_actions":
        return copy(data);
      case "save_quick_actions": {
        const next = payload.data as QuickActions | undefined;
        if (next && Array.isArray(next.presets)) {
          data = { version: QUICK_ACTIONS_VERSION, presets: copy(next.presets) };
          saveStored(data);
        }
        return copy(data);
      }
      case "quick_action_statuses": {
        const keys = Array.isArray(payload.spaceKeys)
          ? (payload.spaceKeys as unknown[]).filter((key): key is string => typeof key === "string")
          : [];
        const seen = new Set<string>();
        const out: Status[] = [];
        const source = keys.length === 0 ? [""] : keys;
        for (const spaceKey of source) {
          for (const status of statusesForSpace(spaceKey, worst)) {
            const key = status.name.toLowerCase();
            if (!seen.has(key)) {
              seen.add(key);
              out.push(copy(status));
            }
          }
        }
        return out;
      }
      case "quick_action_people": {
        const query = typeof payload.query === "string" ? payload.query : "";
        return copy(parseUserFilter(query));
      }
      case "quick_action_priorities":
        return copy(PRIORITIES);
      case "quick_action_resolutions":
        return copy(RESOLUTIONS);
      case "quick_action_user_fields":
        return copy(userFieldDefs());
      case "plan_quick_action": {
        const key = typeof payload.key === "string" ? payload.key : "";
        const presetId = typeof payload.presetId === "string" ? payload.presetId : "";
        return (async () => {
          const preset = data.presets.find((item) => item.id === presetId);
          if (!preset) throw invalid("That preset no longer exists");
          const ticket = await loadTicket(key);
          if (!ticket) throw invalid("The ticket no longer exists");
          return copy(build(preset, ticket, {}, false).plan);
        })();
      }
      case "run_quick_action": {
        const key = typeof payload.key === "string" ? payload.key : "";
        const presetId = typeof payload.presetId === "string" ? payload.presetId : "";
        const input = (payload.input ?? {}) as QuickActionInput;
        return (async () => {
          const preset = data.presets.find((item) => item.id === presetId);
          if (!preset) throw invalid("That preset no longer exists");
          return applyRun(key, preset, input);
        })();
      }
      case "undo_quick_action": {
        const key = typeof payload.key === "string" ? payload.key : "";
        const token = typeof payload.undoToken === "string" ? payload.undoToken : "";
        return applyUndo(key, token);
      }
      default:
        return undefined;
    }
  }

  return { handle, userFields, reset: () => { data = copy(DEFAULT_QUICK_ACTIONS); undos.clear(); } };
}
