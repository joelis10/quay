import type {
  Comment,
  CommandError,
  CustomFieldDef,
  CustomFieldKind,
  CustomFieldValue,
  ImageCommentResult,
  ImageUpload,
  NamedChoice,
  Priority,
  SpaceSummary,
  Status,
  Ticket,
  TicketField,
  TicketFields,
  Transition,
  UploadedImage,
  UserRef,
} from "../bindings";
import { adfPlainText } from "../ticket/editor/convert";
import { registerMockMedia } from "./mockMedia";

const WRITE_DELAY_MS = 500;

const ME: UserRef = {
  accountId: "5b10a2844c20165700ede21g",
  displayName: "Sam Okafor",
  kind: "atlassian",
  email: "sam.okafor@halden.example",
  avatarUrl: null,
};

const PRIYA: UserRef = {
  accountId: "5b10a2844c20165700ede22p",
  displayName: "Priya Nandakumar",
  kind: "atlassian",
  email: "priya.nandakumar@halden.example",
  avatarUrl: null,
};

const AISHA: UserRef = {
  accountId: "5b10a2844c20165700ede23q",
  displayName: "Aisha Khan",
  kind: "atlassian",
  email: "aisha.khan@halden.example",
  avatarUrl: null,
};

const MARK: UserRef = {
  accountId: "client-1",
  displayName: "Mark Daley",
  kind: "customer",
  email: null,
  avatarUrl: null,
};

const ASSIGNABLE_USERS: UserRef[] = [ME, PRIYA, AISHA];

const HALDEN_SPACE: SpaceSummary = {
  space: {
    id: "space-1",
    key: "HAL",
    name: "Halden Logistics",
    avatarUrl: null,
    colour: "#e4572e",
    serviceDeskId: "1",
  },
  colour: "#e4572e",
  source: "logo",
  count: 3,
};

const OPEN: Status = { id: "1", name: "Open", category: "toDo" };
const IN_PROGRESS: Status = { id: "2", name: "In progress", category: "inProgress" };
const WAITING: Status = { id: "3", name: "Waiting for support", category: "inProgress" };
const WAITING_CLIENT: Status = { id: "4", name: "Waiting for customer", category: "inProgress" };
const RESOLVED: Status = { id: "5", name: "Resolved", category: "done" };
const CLOSED: Status = { id: "6", name: "Closed", category: "done" };
const PENDING_QA: Status = { id: "8", name: "Pending QA", category: "inProgress" };

const HIGHEST: Priority = { id: "1", name: "Highest" };
const HIGH: Priority = { id: "2", name: "High" };
const MEDIUM: Priority = { id: "3", name: "Medium" };
const LOW: Priority = { id: "4", name: "Low" };
const LOWEST: Priority = { id: "5", name: "Lowest" };
const PRIORITIES: Priority[] = [HIGHEST, HIGH, MEDIUM, LOW, LOWEST];

const OPEN_TRANSITIONS: Transition[] = [
  { id: "t-progress", name: "Start progress", to: IN_PROGRESS, hasScreen: false },
  { id: "t-waiting", name: "Escalate to support", to: WAITING, hasScreen: false },
  { id: "t-waiting-client", name: "Wait for customer", to: WAITING_CLIENT, hasScreen: false },
  { id: "t-resolve", name: "Resolve this issue", to: RESOLVED, hasScreen: false },
  { id: "t-close", name: "Close request", to: CLOSED, hasScreen: true },
  { id: "t-qa", name: "Move to Pending QA", to: PENDING_QA, hasScreen: false },
  { id: "t-fail", name: "Fail resolution check", to: RESOLVED, hasScreen: false },
];

const DONE_TRANSITIONS: Transition[] = [
  { id: "t-reopen", name: "Reopen", to: OPEN, hasScreen: false },
];

const tickets = new Map<string, Ticket>();
const UTF8_ENCODER = new TextEncoder();

/** `?approvers=picker`: the site's Approvers field is a multi-user picker
 * (`customfield_11300`) instead of the Service Management `sd-approvers`
 * field (`customfield_10050`). */
let approversPicker = false;

export function setMockApproversPicker(picker: boolean): void {
  approversPicker = picker;
}

export function mockApproversPicker(): boolean {
  return approversPicker;
}

export function mockApproversFieldKey(): string {
  return approversPicker ? "customfield_11300" : "customfield_10050";
}

export function mockParticipantsFieldKey(): string {
  return approversPicker ? "customfield_10500" : "customfield_10061";
}

// Generic custom fields in the browser preview, using the real Jira schemas
// (fictional field names and values). The hidden SLA and Tempo Account fields
// are on the site's field list but never returned as supported fields.
export const MOCK_CUSTOM_FIELDS = {
  bookingReference: "customfield_10070",
  opportunityValue: "customfield_10071",
  impact: "customfield_10072",
  authorized: "customfield_10073",
  affectedUrl: "customfield_10074",
  plannedStart: "customfield_10075",
  productCategory: "customfield_10076",
  sla: "customfield_10077",
  targetDate: "customfield_10078",
  tags: "customfield_10080",
  incidentManager: "customfield_12172",
  tempoAccount: "io.tempo.jira__account",
} as const;

const IMPACT_OPTIONS: NamedChoice[] = [
  // `200 / Legacy` is archived on Impact too: accepted for existing values
  // but not offered in editmeta allowedValues.
  { id: "200", name: "Legacy" },
  { id: "101", name: "Low" },
  { id: "102", name: "Medium" },
  { id: "103", name: "High" },
];
const IMPACT_META_OPTIONS = IMPACT_OPTIONS.filter((option) => option.id !== "200");
// `200 / Legacy` is archived: accepted for existing values but not offered
// in editmeta allowedValues.
const AUTHORIZED_OPTIONS: NamedChoice[] = [
  { id: "200", name: "Legacy" },
  { id: "201", name: "Safety" },
  { id: "202", name: "Site" },
  { id: "203", name: "Environmental" },
];
const AUTHORIZED_META_OPTIONS = AUTHORIZED_OPTIONS.filter((option) => option.id !== "200");

function customFieldOptions(id: string): NamedChoice[] {
  if (id === MOCK_CUSTOM_FIELDS.impact) return IMPACT_OPTIONS;
  if (id === MOCK_CUSTOM_FIELDS.authorized) return AUTHORIZED_OPTIONS;
  return [];
}

const CUSTOM_FIELD_DEFS: CustomFieldDef[] = [
  { id: MOCK_CUSTOM_FIELDS.bookingReference, name: "Booking reference", kind: "text" },
  { id: MOCK_CUSTOM_FIELDS.opportunityValue, name: "Opportunity value", kind: "number" },
  { id: MOCK_CUSTOM_FIELDS.impact, name: "Impact", kind: "select" },
  { id: MOCK_CUSTOM_FIELDS.authorized, name: "Authorized", kind: "multiSelect" },
  { id: MOCK_CUSTOM_FIELDS.affectedUrl, name: "Affected URL", kind: "url" },
  { id: MOCK_CUSTOM_FIELDS.plannedStart, name: "Planned start", kind: "dateTime" },
  { id: MOCK_CUSTOM_FIELDS.targetDate, name: "Target date", kind: "date" },
  { id: MOCK_CUSTOM_FIELDS.tags, name: "Tags", kind: "labels" },
  { id: MOCK_CUSTOM_FIELDS.productCategory, name: "Product categorization", kind: "cascading" },
  { id: MOCK_CUSTOM_FIELDS.incidentManager, name: "Incident manager", kind: "user" },
];

function customFieldKind(id: string): CustomFieldKind | null {
  return CUSTOM_FIELD_DEFS.find((field) => field.id === id)?.kind ?? null;
}

function customFieldName(id: string): string {
  return CUSTOM_FIELD_DEFS.find((field) => field.id === id)?.name ?? id;
}

function customFieldMeta(id: string): TicketField | null {
  const base = (
    schemaType: string,
    schemaCustom: string,
    allowedValues: NamedChoice[] = [],
    operations: string[] = ["set"],
    schemaItems: string | null = null,
  ): TicketField => ({
    key: id,
    name: customFieldName(id),
    schemaType,
    schemaItems,
    schemaCustom,
    operations,
    allowedValues,
  });
  switch (id) {
    case MOCK_CUSTOM_FIELDS.bookingReference:
    case MOCK_CUSTOM_FIELDS.affectedUrl:
      return base(
        "string",
        id === MOCK_CUSTOM_FIELDS.bookingReference
          ? "com.atlassian.jira.plugin.system.customfieldtypes:textfield"
          : "com.atlassian.jira.plugin.system.customfieldtypes:url",
      );
    case MOCK_CUSTOM_FIELDS.opportunityValue:
      return base("number", "com.atlassian.jira.plugin.system.customfieldtypes:float");
    case MOCK_CUSTOM_FIELDS.impact:
      return base(
        "option",
        "com.atlassian.jira.plugin.system.customfieldtypes:select",
        IMPACT_META_OPTIONS,
      );
    case MOCK_CUSTOM_FIELDS.authorized:
      return base(
        "array",
        "com.atlassian.jira.plugin.system.customfieldtypes:multicheckboxes",
        AUTHORIZED_META_OPTIONS,
        ["set", "add", "remove"],
        "option",
      );
    case MOCK_CUSTOM_FIELDS.plannedStart:
      return base("datetime", "com.atlassian.jira.plugin.system.customfieldtypes:datetime");
    case MOCK_CUSTOM_FIELDS.targetDate:
      return base("date", "com.atlassian.jira.plugin.system.customfieldtypes:datepicker");
    case MOCK_CUSTOM_FIELDS.tags:
      return base(
        "array",
        "com.atlassian.jira.plugin.system.customfieldtypes:labels",
        [],
        ["set", "add", "remove"],
        "string",
      );
    case MOCK_CUSTOM_FIELDS.incidentManager:
      return base("user", "com.atlassian.jira.plugin.system.customfieldtypes:userpicker");
    default:
      return null;
  }
}

export function seedMockCustomFields(worst = false, at = Date.now()): CustomFieldValue[] {
  const longSuffix = "x".repeat(worst ? 170 : 0);
  const value = (fieldId: string, kind: CustomFieldKind, raw: unknown): CustomFieldValue => ({
    fieldId,
    name: customFieldName(fieldId),
    kind,
    valueJson: JSON.stringify(raw),
    tooLarge: false,
    fetchedAt: at,
  });
  return [
    value(MOCK_CUSTOM_FIELDS.bookingReference, "text", `BK-2041${longSuffix}`),
    value(MOCK_CUSTOM_FIELDS.opportunityValue, "number", 12500.5),
    value(MOCK_CUSTOM_FIELDS.impact, "select", { id: "102", value: "Medium" }),
    value(MOCK_CUSTOM_FIELDS.authorized, "multiSelect", [
      { id: "200", value: "Legacy" },
      { id: "201", value: "Safety" },
      { id: "203", value: "Environmental" },
    ]),
    value(
      MOCK_CUSTOM_FIELDS.affectedUrl,
      "url",
      `https://portal.halden.example/depots/leeds${worst ? `?ref=${"a".repeat(150)}` : ""}`,
    ),
    value(MOCK_CUSTOM_FIELDS.plannedStart, "dateTime", "2027-01-18T09:30:00.000+0000"),
    value(MOCK_CUSTOM_FIELDS.targetDate, "date", "2027-02-01"),
    value(MOCK_CUSTOM_FIELDS.tags, "labels", ["scanner", "escalation"]),
    value(MOCK_CUSTOM_FIELDS.productCategory, "cascading", {
      id: "301",
      value: "Hardware",
      child: { id: "302", value: "Scanners" },
    }),
    value(MOCK_CUSTOM_FIELDS.incidentManager, "user", {
      accountId: PRIYA.accountId,
      displayName: PRIYA.displayName,
      avatarUrl: PRIYA.avatarUrl,
    }),
  ];
}

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).length;
}

let idCounter = 0;
let nextAttachmentNumber = 93001;

function nextId(prefix: string): string {
  idCounter += 1;
  return `mock-${prefix}-${idCounter}`;
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function invalid(message: string): CommandError {
  return { kind: "invalid", message };
}

/**
 * Like the backend: an internal note outside Service Management would be
 * public in Jira, so it is refused before anything is sent.
 */
function refuseInternalWhereVisible(ticket: Ticket, payload: Record<string, unknown>): void {
  if (payload.public === false && !ticket.isRequest) {
    throw invalid("This ticket can't take internal notes. Nothing was sent.");
  }
}

function makeComment(
  issueId: string,
  author: UserRef,
  bodyText: string,
  isPublic: boolean,
  created: number,
  bodyAdf?: string,
): Comment {
  return {
    id: nextId("comment"),
    issueId,
    author: copy(author),
    bodyAdf:
      bodyAdf ??
      JSON.stringify({
        type: "doc",
        version: 1,
        content: [{ type: "paragraph", content: [{ type: "text", text: bodyText }] }],
      }),
    bodyText,
    public: isPublic,
    created,
    updated: created,
  };
}

function transitionsFor(ticket: Ticket): Transition[] {
  return ticket.issue.status.category === "done" ? DONE_TRANSITIONS : OPEN_TRANSITIONS;
}

function seedTickets(): void {
  const now = Date.now();
  const requestIssueId = "10001";
  const request: Ticket = {
    issue: {
      id: requestIssueId,
      key: "HAL-482",
      spaceKey: "HAL",
      summary: "Pallet scanner sync failing at Leeds depot",
      status: WAITING,
      priority: HIGH,
      assignee: ME,
      reporter: MARK,
      requestType: "Something's broken",
      labels: ["scanner", "leeds"],
      resolution: null,
      components: [{ id: "10102", name: "Dispatch App" }],
      fixVersions: [{ id: "20102", name: "2027.01" }],
      dueDate: "2027-01-15",
      requestParticipants: [MARK, PRIYA],
      approvers: [],
      organizations: ["Halden Logistics"],
      descriptionAdf: null,
      created: now - 3 * 86_400_000,
      updated: now - 2 * 3_600_000,
    },
    space: HALDEN_SPACE,
    comments: [
      makeComment(
        requestIssueId,
        MARK,
        "Any news? Leeds are doing manual counts again tonight and I need to tell the shift manager by 17:30.",
        true,
        now - 3 * 3_600_000,
      ),
      makeComment(
        requestIssueId,
        PRIYA,
        "Error is INVALID_DEPOT. Their Leeds depot code looks fine at a glance, might be whitespace.",
        false,
        now - 2 * 3_600_000,
      ),
    ],
    changelog: [
      {
        id: nextId("chg"),
        issueId: requestIssueId,
        author: copy(PRIYA),
        created: now - 2 * 3_600_000,
        items: [{ field: "Status", from: "Open", to: "Waiting for support" }],
      },
    ],
    attachments: [],
    isRequest: true,
    fetchedAt: now - 3_600_000,
    url: "https://halden.atlassian.net/servicedesk/customer/portal/1/HAL-482",
    customFields: seedMockCustomFields(false, now),
  };

  const plainIssueId = "10002";
  const plain: Ticket = {
    issue: {
      id: plainIssueId,
      key: "HAL-479",
      spaceKey: "HAL",
      summary: "Driver app route cache",
      status: OPEN,
      priority: MEDIUM,
      assignee: PRIYA,
      reporter: ME,
      requestType: null,
      labels: ["app"],
      resolution: null,
      // New sidebar fields absent on this ticket: they should not render.
      components: [],
      fixVersions: [],
      dueDate: null,
      requestParticipants: [],
      approvers: [],
      organizations: [],
      descriptionAdf: null,
      created: now - 6 * 86_400_000,
      updated: now - 5 * 3_600_000,
    },
    space: HALDEN_SPACE,
    comments: [
      makeComment(
        plainIssueId,
        PRIYA,
        "Route cache is rebuilt on first launch.",
        true,
        now - 5 * 3_600_000,
      ),
    ],
    changelog: [],
    attachments: [],
    // Same service-desk Space as HAL-482, but an older ticket with no request
    // type: it still takes public replies and internal notes.
    isRequest: true,
    fetchedAt: now - 3_600_000,
    url: "https://halden.atlassian.net/browse/HAL-479",
    customFields: [],
  };

  tickets.set(request.issue.key, request);
  tickets.set(plain.issue.key, plain);
}

seedTickets();

const RESOLUTIONS: NamedChoice[] = [
  { id: "1", name: "Done" },
  { id: "2", name: "Duplicate" },
  { id: "3", name: "Won't do" },
  { id: "4", name: "Cannot reproduce" },
];

const COMPONENTS_BY_PROJECT: Record<string, NamedChoice[]> = {
  HAL: [
    { id: "10101", name: "Scanner Hardware" },
    { id: "10102", name: "Dispatch App" },
    { id: "10103", name: "Integrations" },
  ],
  BRT: [
    { id: "10201", name: "Invoicing" },
    { id: "10202", name: "Catalogue" },
  ],
  OKA: [{ id: "10301", name: "Website" }],
  MFC: [{ id: "10401", name: "Accounts" }],
  INT: [{ id: "10501", name: "Security" }],
};

const VERSIONS_BY_PROJECT: Record<string, NamedChoice[]> = {
  HAL: [
    { id: "20101", name: "2026.12" },
    { id: "20102", name: "2027.01" },
  ],
  BRT: [{ id: "20201", name: "Winter 2026" }],
  OKA: [{ id: "20301", name: "Spring 2027" }],
  MFC: [{ id: "20401", name: "2027.02" }],
  INT: [{ id: "20501", name: "Q1 2027" }],
};

const SITE_LABELS = [
  "scanner",
  "support",
  "leeds",
  "escalation",
  "app",
  "billing",
  "bug",
  "regression",
  "sync",
  "hardware",
  "network",
  "vip",
];

/** The browser preview's editmeta. Like real Jira, resolution is absent from
 * the edit screen for most issues; INT-12 is the one fixture where it is
 * present. Reporter is editable on software and Service Management projects
 * alike, as on real Jira. */
function fieldsFor(ticket: Ticket): TicketFields {
  const project = ticket.issue.spaceKey.toUpperCase();
  const fields: TicketField[] = [
    {
      key: "labels",
      name: "Labels",
      schemaType: "array",
      schemaItems: "string",
      schemaCustom: null,
      operations: ["set", "add", "remove"],
      allowedValues: [],
    },
    {
      key: "duedate",
      name: "Due date",
      schemaType: "date",
      schemaItems: null,
      schemaCustom: null,
      operations: ["set"],
      allowedValues: [],
    },
  ];
  const components = COMPONENTS_BY_PROJECT[project] ?? [];
  if (components.length > 0) {
    fields.push({
      key: "components",
      name: "Components",
      schemaType: "array",
      schemaItems: "component",
      schemaCustom: null,
      operations: ["set"],
      allowedValues: components,
    });
  }
  const versions = VERSIONS_BY_PROJECT[project] ?? [];
  if (versions.length > 0) {
    fields.push({
      key: "fixVersions",
      name: "Fix versions",
      schemaType: "array",
      schemaItems: "version",
      schemaCustom: null,
      operations: ["set"],
      allowedValues: versions,
    });
  }
  fields.push({
    key: "reporter",
    name: "Reporter",
    schemaType: "user",
    schemaItems: null,
    schemaCustom: null,
    operations: ["set"],
    allowedValues: [],
  });
  if (project === "HAL" || project === "BRT") {
    fields.push({
      key: mockParticipantsFieldKey(),
      name: "Request participants",
      schemaType: "array",
      schemaItems: "user",
      schemaCustom: "com.atlassian.servicedesk:sd-request-participants",
      operations: project === "HAL" ? ["set", "add", "remove"] : ["set"],
      allowedValues: [],
    });
    if (approversPicker) {
      fields.push({
        key: "customfield_11300",
        name: "Approvers",
        schemaType: "array",
        schemaItems: "user",
        schemaCustom: "com.atlassian.jira.plugin.system.customfieldtypes:multiuserpicker",
        operations: ["set", "add", "remove"],
        allowedValues: [],
      });
    } else {
      fields.push({
        key: "customfield_10050",
        name: "Approvers",
        schemaType: "array",
        schemaItems: "user",
        schemaCustom: "com.atlassian.servicedesk:sd-approvers",
        operations: ["set", "add", "remove"],
        allowedValues: [],
      });
    }
  }
  if (project === "HAL" || project === "BRT") {
    for (const def of CUSTOM_FIELD_DEFS) {
      const meta = customFieldMeta(def.id);
      if (meta) fields.push(meta);
    }
  }
  if (ticket.issue.key === "INT-12") {
    fields.push({
      key: "resolution",
      name: "Resolution",
      schemaType: "resolution",
      schemaItems: null,
      schemaCustom: null,
      operations: ["set"],
      allowedValues: RESOLUTIONS,
    });
  }
  const hasApproversField = project === "HAL" || project === "BRT";
  return {
    fields,
    hasApproversField,
    approversFieldKey: hasApproversField ? mockApproversFieldKey() : null,
    customFields: copy(CUSTOM_FIELD_DEFS),
  };
}

function requireField(ticket: Ticket, key: string, operation: string): TicketField {
  const field = fieldsFor(ticket).fields.find((item) => item.key === key);
  if (
    !field ||
    (field.operations.length > 0 && !field.operations.includes(operation))
  ) {
    const labels: Record<string, string> = {
      labels: "Labels",
      resolution: "Resolution",
      components: "Components",
      fixVersions: "Fix versions",
      duedate: "Due date",
      reporter: "Reporter",
      [mockParticipantsFieldKey()]: "Request participants",
      [mockApproversFieldKey()]: "Approvers",
      [MOCK_CUSTOM_FIELDS.bookingReference]: "Booking reference",
      [MOCK_CUSTOM_FIELDS.opportunityValue]: "Opportunity value",
      [MOCK_CUSTOM_FIELDS.impact]: "Impact",
      [MOCK_CUSTOM_FIELDS.authorized]: "Authorized",
      [MOCK_CUSTOM_FIELDS.affectedUrl]: "Affected URL",
      [MOCK_CUSTOM_FIELDS.plannedStart]: "Planned start",
      [MOCK_CUSTOM_FIELDS.targetDate]: "Target date",
      [MOCK_CUSTOM_FIELDS.incidentManager]: "Incident manager",
    };
    throw invalid(`${labels[key] ?? key} can't be changed on this ticket.`);
  }
  return field;
}

function pushChange(ticket: Ticket, field: string, from: string | null, to: string | null): void {
  const now = Date.now();
  ticket.issue.updated = now;
  ticket.changelog.push({
    id: nextId("chg"),
    issueId: ticket.issue.id,
    author: copy(ME),
    created: now,
    items: [{ field, from, to }],
  });
}

export function getMockTicket(key: string): Ticket | undefined {
  const ticket = tickets.get(key);
  return ticket ? copy(ticket) : undefined;
}

/** Back to the seeded tickets. For tests, which share this module's store. */
export function resetMockTickets(): void {
  tickets.clear();
  approversPicker = false;
  seedTickets();
}

export function putMockTicket(ticket: Ticket): void {
  tickets.set(ticket.issue.key, copy(ticket));
}

function ticketFor(payload: Record<string, unknown>): Ticket {
  const key = typeof payload.key === "string" ? payload.key : "";
  const ticket = tickets.get(key);
  if (!ticket) throw invalid("Ticket not found");
  return ticket;
}

async function listTransitions(payload: Record<string, unknown>): Promise<Transition[]> {
  const ticket = ticketFor(payload);
  return copy(transitionsFor(ticket));
}

async function listPriorities(payload: Record<string, unknown>): Promise<Priority[]> {
  ticketFor(payload);
  return copy(PRIORITIES);
}

/** Service Management customers on the mock site, registered by the ticket mock. */
const siteCustomers: UserRef[] = [];

export function registerMockCustomers(customers: UserRef[]): void {
  for (const customer of customers) {
    if (!siteCustomers.some((known) => known.accountId === customer.accountId)) {
      siteCustomers.push(copy(customer));
    }
  }
}

/** Find users: Atlassian accounts plus the site's customers, since a
 * request's reporter is usually a customer. Empty for an empty query. */
function reporterCandidates(): UserRef[] {
  const byId = new Map<string, UserRef>();
  for (const user of [...ASSIGNABLE_USERS, MARK, ...siteCustomers]) byId.set(user.accountId, user);
  for (const ticket of tickets.values()) {
    const people = [ticket.issue.reporter, ...ticket.issue.requestParticipants, ...ticket.issue.approvers];
    for (const person of people) {
      if (person && !byId.has(person.accountId)) byId.set(person.accountId, person);
    }
  }
  return [...byId.values()];
}

async function listReporterUsers(payload: Record<string, unknown>): Promise<UserRef[]> {
  const query = typeof payload.query === "string" ? payload.query.trim().toLowerCase() : "";
  if (query === "") return [];
  return copy(
    reporterCandidates()
      .filter(
        (user) =>
          user.displayName.toLowerCase().includes(query) ||
          (user.email ?? "").toLowerCase().includes(query),
      )
      .slice(0, 20),
  );
}

async function listAssignableUsers(payload: Record<string, unknown>): Promise<UserRef[]> {
  ticketFor(payload);
  const query = typeof payload.query === "string" ? payload.query.trim().toLowerCase() : "";
  const matched = ASSIGNABLE_USERS.filter((user) => {
    if (query === "") return true;
    if (user.displayName.toLowerCase().includes(query)) return true;
    return (user.email ?? "").toLowerCase().includes(query);
  });
  return copy(matched);
}

async function doTransition(payload: Record<string, unknown>): Promise<Ticket> {
  await delay(WRITE_DELAY_MS);
  const ticket = ticketFor(payload);
  const transitionId = typeof payload.transitionId === "string" ? payload.transitionId : "";
  const transition = transitionsFor(ticket).find((item) => item.id === transitionId);
  if (!transition) throw invalid("Transition not available");
  if (transition.name.includes("Fail")) throw invalid("Field Resolution is required");
  const from = ticket.issue.status;
  const now = Date.now();
  ticket.issue.status = copy(transition.to);
  ticket.issue.updated = now;
  ticket.changelog.push({
    id: nextId("chg"),
    issueId: ticket.issue.id,
    author: copy(ME),
    created: now,
    items: [{ field: "Status", from: from.name, to: transition.to.name }],
  });
  return copy(ticket);
}

async function doAssign(payload: Record<string, unknown>): Promise<Ticket> {
  await delay(WRITE_DELAY_MS);
  const ticket = ticketFor(payload);
  const accountId = typeof payload.accountId === "string" ? payload.accountId : null;
  const nextUser =
    accountId === null ? null : (ASSIGNABLE_USERS.find((user) => user.accountId === accountId) ?? null);
  if (accountId !== null && nextUser === null) throw invalid("User not found");
  const from = ticket.issue.assignee ?? null;
  const now = Date.now();
  ticket.issue.assignee = nextUser ? copy(nextUser) : null;
  ticket.issue.updated = now;
  ticket.changelog.push({
    id: nextId("chg"),
    issueId: ticket.issue.id,
    author: copy(ME),
    created: now,
    items: [
      {
        field: "Assignee",
        from: from?.displayName ?? null,
        to: nextUser?.displayName ?? null,
      },
    ],
  });
  return copy(ticket);
}

async function doSetPriority(payload: Record<string, unknown>): Promise<Ticket> {
  await delay(WRITE_DELAY_MS);
  const ticket = ticketFor(payload);
  const priorityId = typeof payload.priorityId === "string" ? payload.priorityId : "";
  const priority = PRIORITIES.find((item) => item.id === priorityId);
  if (!priority) throw invalid("Priority not available");
  const from = ticket.issue.priority ?? null;
  const now = Date.now();
  ticket.issue.priority = copy(priority);
  ticket.issue.updated = now;
  ticket.changelog.push({
    id: nextId("chg"),
    issueId: ticket.issue.id,
    author: copy(ME),
    created: now,
    items: [{ field: "Priority", from: from?.name ?? null, to: priority.name }],
  });
  return copy(ticket);
}

async function doAddComment(payload: Record<string, unknown>): Promise<Ticket> {
  await delay(WRITE_DELAY_MS);
  const ticket = ticketFor(payload);
  refuseInternalWhereVisible(ticket, payload);
  const body = typeof payload.body === "string" ? payload.body : "";
  if (body.trim() === "") throw invalid("Comment is empty");
  const isPublic = typeof payload.public === "boolean" ? payload.public : true;
  const now = Date.now();
  const comment = makeComment(
    ticket.issue.id,
    ME,
    body,
    isPublic,
    now,
  );
  ticket.comments.push(comment);
  ticket.issue.updated = now;
  return copy(ticket);
}

async function doAddCommentAdf(payload: Record<string, unknown>): Promise<Ticket> {
  await delay(WRITE_DELAY_MS);
  const ticket = ticketFor(payload);
  refuseInternalWhereVisible(ticket, payload);
  const raw = typeof payload.adf === "string" ? payload.adf : "";
  let doc: unknown;
  try {
    doc = JSON.parse(raw) as unknown;
  } catch {
    throw invalid("The reply isn't a valid document");
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || (doc as { type?: unknown }).type !== "doc") {
    throw invalid("The reply must be an ADF document");
  }
  const plain = adfPlainText(doc);
  if (plain.trim() === "") throw invalid("Comment is empty");
  const isPublic = typeof payload.public === "boolean" ? payload.public : true;
  const now = Date.now();
  const comment = makeComment(
    ticket.issue.id,
    ME,
    plain,
    isPublic,
    now,
    JSON.stringify(doc),
  );
  ticket.comments.push(comment);
  ticket.issue.updated = now;
  return copy(ticket);
}

function bytesToBase64(bytes: number[]): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index] ?? 0;
    const b = bytes[index + 1];
    const c = bytes[index + 2];
    const triple = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    out += alphabet[(triple >> 18) & 63] ?? "";
    out += alphabet[(triple >> 12) & 63] ?? "";
    out += b === undefined ? "=" : (alphabet[(triple >> 6) & 63] ?? "");
    out += c === undefined ? "=" : (alphabet[triple & 63] ?? "");
  }
  return out;
}

function substituteLocalMedia(
  doc: unknown,
  replacements: Map<string, { mediaId: string; alt: string; width: number; height: number }>,
): void {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return;
  const node = doc as { type?: unknown; attrs?: Record<string, unknown>; content?: unknown };
  if (node.type === "media" && node.attrs && typeof node.attrs === "object") {
    const id = typeof node.attrs.id === "string" ? node.attrs.id : "";
    const key = id.startsWith("local-image:") ? id.slice("local-image:".length) : "";
    const replacement = key ? replacements.get(key) : undefined;
    if (replacement) {
      node.attrs = {
        type: "file",
        id: replacement.mediaId,
        collection: "",
        alt: replacement.alt,
        width: replacement.width,
        height: replacement.height,
      };
    }
  }
  if (Array.isArray(node.content)) {
    for (const child of node.content) substituteLocalMedia(child, replacements);
  }
}

// Browser mock of the attachment upload + media substitution flow. Jira's
// upload contract (multipart `file`, `X-Atlassian-Token: no-check`) is
// documented at https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-attachments/
// and the ADF media/mediaSingle shapes at
// https://developer.atlassian.com/cloud/jira/platform/apis/document/nodes/media/
async function doAddCommentWithImages(payload: Record<string, unknown>): Promise<ImageCommentResult> {
  await delay(WRITE_DELAY_MS);
  const ticket = ticketFor(payload);
  refuseInternalWhereVisible(ticket, payload);
  const raw = typeof payload.adf === "string" ? payload.adf : "";
  let doc: unknown;
  try {
    doc = JSON.parse(raw) as unknown;
  } catch {
    throw invalid("The reply isn't a valid document");
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || (doc as { type?: unknown }).type !== "doc") {
    throw invalid("The reply must be an ADF document");
  }
  const rawImages = Array.isArray(payload.images) ? (payload.images as ImageUpload[]) : [];
  validateMockImages(doc, rawImages);
  const now = Date.now();
  const uploaded: UploadedImage[] = [];
  const replacements = new Map<string, { mediaId: string; alt: string; width: number; height: number }>();

  for (const image of rawImages) {
    const key = typeof image.placeholderKey === "string" ? image.placeholderKey : "";
    const name = typeof image.name === "string" ? image.name : "";
    const mime = typeof image.mime === "string" ? image.mime.trim().toLowerCase() : "";
    const bytes = Array.isArray(image.bytes) ? image.bytes.map((value) => Number(value) & 255) : [];
    if (!key || !name || bytes.length === 0) throw invalid("That image isn't valid");
    if (!["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mime)) {
      throw invalid("Images only, up to 10 MB");
    }
    const attachmentNumber = nextAttachmentNumber;
    nextAttachmentNumber += 1;
    const attachmentId = String(attachmentNumber);
    const mediaId = `00000000-0000-4000-8000-${String(attachmentNumber).padStart(12, "0")}`;
    const placeholderAttrs = findPlaceholderAttrs(doc, key);
    const width =
      typeof placeholderAttrs?.width === "number" && placeholderAttrs.width > 0
        ? placeholderAttrs.width
        : 1;
    const height =
      typeof placeholderAttrs?.height === "number" && placeholderAttrs.height > 0
        ? placeholderAttrs.height
        : 1;
    registerMockMedia(attachmentId, `data:${mime};base64,${bytesToBase64(bytes)}`);
    ticket.attachments.push({
      id: attachmentId,
      filename: name,
      mimeType: mime,
      size: bytes.length,
      created: now,
    });
    uploaded.push({ placeholderKey: key, attachmentId, mediaId, width, height });
    replacements.set(key, { mediaId, alt: name, width, height });
  }
  substituteLocalMedia(doc, replacements);
  const plain = adfPlainText(doc);
  const hasMedia = JSON.stringify(doc).includes('"mediaSingle"');
  if (plain.trim() === "" && !hasMedia) throw invalid("Comment is empty");
  const isPublic = typeof payload.public === "boolean" ? payload.public : true;
  const comment = makeComment(
    ticket.issue.id,
    ME,
    plain,
    isPublic,
    now,
    JSON.stringify(doc),
  );
  ticket.comments.push(comment);
  ticket.issue.updated = now;
  putMockTicket(ticket);
  return { ticket: copy(ticket), uploaded, error: null };
}

const MOCK_IMAGE_MAGIC: Record<string, number[]> = {
  "image/png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  "image/jpeg": [0xff, 0xd8, 0xff],
  "image/gif": [0x47, 0x49, 0x46, 0x38],
  "image/webp": [0x52, 0x49, 0x46, 0x46],
};

/**
 * Mirrors the Rust checks (`validate_image_uploads`, `validate_upload_image`
 * and placeholder substitution in `quay_jira::adf`) so the browser preview
 * rejects what the app would: at most 10 images and 40 MB, unique safe keys,
 * safe names, an exact supported type matching the bytes, 10 MB each, and
 * every image used exactly once in the document.
 */
function validateMockImages(doc: unknown, images: ImageUpload[]): void {
  if (images.length > 10) throw invalid("Up to 10 images per reply");
  const total = images.reduce((sum, image) => sum + (Array.isArray(image.bytes) ? image.bytes.length : 0), 0);
  if (total > 40 * 1024 * 1024) throw invalid("Those images are too large to send together");
  const keys = new Set<string>();
  for (const image of images) {
    const key = typeof image.placeholderKey === "string" ? image.placeholderKey : "";
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(key) || keys.has(key)) {
      throw invalid("That image placeholder isn't valid");
    }
    keys.add(key);
    const name = typeof image.name === "string" ? image.name : "";
    // eslint-disable-next-line no-control-regex
    if (name === "" || utf8ByteLength(name) > 255 || /[\u0000-\u001f\u007f/\\]/.test(name)) {
      throw invalid("That image filename isn't valid");
    }
    const mime = typeof image.mime === "string" ? image.mime.trim().toLowerCase() : "";
    const bytes = Array.isArray(image.bytes) ? image.bytes : [];
    const magic = MOCK_IMAGE_MAGIC[mime];
    if (!magic || bytes.length === 0 || bytes.length > 10 * 1024 * 1024 || magic.some((b, i) => bytes[i] !== b)) {
      throw invalid("Images only, up to 10 MB");
    }
    if (countPlaceholders(doc, key) !== 1) throw invalid("That image placeholder isn't valid");
  }
}

function countPlaceholders(node: unknown, key: string): number {
  if (!node || typeof node !== "object") return 0;
  if (Array.isArray(node)) return node.reduce((sum: number, child) => sum + countPlaceholders(child, key), 0);
  const record = node as { type?: unknown; attrs?: { id?: unknown }; content?: unknown };
  const own = record.type === "media" && record.attrs?.id === `local-image:${key}` ? 1 : 0;
  return own + countPlaceholders(record.content, key);
}

function findPlaceholderAttrs(doc: unknown, key: string): Record<string, unknown> | undefined {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return undefined;
  const node = doc as { type?: unknown; attrs?: Record<string, unknown>; content?: unknown };
  if (
    node.type === "media" &&
    node.attrs &&
    typeof node.attrs === "object" &&
    node.attrs.id === `local-image:${key}`
  ) {
    return node.attrs;
  }
  if (Array.isArray(node.content)) {
    for (const child of node.content) {
      const found = findPlaceholderAttrs(child, key);
      if (found) return found;
    }
  }
  return undefined;
}

async function doSetPeople(
  payload: Record<string, unknown>,
  kind: "participants" | "approvers",
): Promise<Ticket> {
  await delay(WRITE_DELAY_MS);
  const ticket = ticketFor(payload);
  const fieldKey = kind === "participants" ? mockParticipantsFieldKey() : mockApproversFieldKey();
  const title = kind === "participants" ? "Request participants" : "Approvers";
  const requested = typeof payload.fieldKey === "string" ? payload.fieldKey.trim() : "";
  const field = fieldsFor(ticket).fields.find((item) => item.key === fieldKey);
  if (!field || requested.toLowerCase() !== fieldKey.toLowerCase()) {
    throw invalid(`${title} can't be changed on this ticket.`);
  }
  const clean = (raw: unknown): string[] => {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const value of raw) {
      if (typeof value !== "string") continue;
      const id = value.trim();
      if (id === "") throw invalid("Pick a person first.");
      if (!out.includes(id)) out.push(id);
    }
    return out;
  };
  const add = clean(payload.add);
  const remove = clean(payload.remove);
  if (add.length === 0 && remove.length === 0) throw invalid("Add or remove a person first.");
  if (add.some((id) => remove.includes(id))) {
    throw invalid("A person can't be both added and removed.");
  }
  const supports = (op: string): boolean =>
    field.operations.length === 0 || field.operations.includes(op);
  const useOperations =
    (add.length === 0 || supports("add")) && (remove.length === 0 || supports("remove"));
  if (!useOperations && !supports("set")) {
    throw invalid(`${title} can't be changed on this ticket.`);
  }
  const candidates = reporterCandidates();
  const people = add.map((id) => {
    const person = candidates.find((user) => user.accountId === id);
    if (!person) throw invalid("User not found");
    return person;
  });
  const current =
    kind === "participants" ? ticket.issue.requestParticipants : ticket.issue.approvers;
  const reporterId = ticket.issue.reporter?.accountId;
  if (
    kind === "participants" &&
    reporterId &&
    add.includes(reporterId) &&
    !current.some((person) => person.accountId === reporterId)
  ) {
    throw invalid(
      `${fieldKey}: Reporter was removed from request participants, due to a Jira Service Management API restriction`,
    );
  }
  const next = current.filter((person) => !remove.includes(person.accountId)).map((person) => copy(person));
  for (const person of people) {
    if (!next.some((existing) => existing.accountId === person.accountId)) {
      next.push(copy(person));
    }
  }
  const changed =
    current.length !== next.length ||
    current.some((person, index) => person.accountId !== next[index]?.accountId);
  if (changed) {
    if (kind === "participants") ticket.issue.requestParticipants = next;
    else ticket.issue.approvers = next;
    pushChange(
      ticket,
      title,
      current.map((person) => person.displayName).join(", "),
      next.map((person) => person.displayName).join(", "),
    );
  }
  putMockTicket(ticket);
  return copy(ticket);
}

function resolveMockOption(
  options: NamedChoice[],
  raw: unknown,
  fieldName: string,
): NamedChoice {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw invalid(`${fieldName} must be an option object with an id or value.`);
  }
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id : null;
  const value =
    typeof record.value === "string"
      ? record.value
      : typeof record.name === "string"
        ? record.name
        : null;
  if (id === null && value === null) throw invalid(`${fieldName} needs an option id or value.`);
  const found = options.find(
    (option) =>
      (id === null || option.id === id) &&
      (value === null || option.name.toLowerCase() === value.toLowerCase()),
  );
  if (!found) throw invalid(`${fieldName} does not accept that value.`);
  return found;
}

/**
 * Atlassian REST v3 custom field date-times use
 * `yyyy-MM-dd'T'HH:mm:ss.SSS±HHMM` (for example `2027-03-04T10:15:00.000+0000`).
 * <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-fields/>
 * Parsed explicitly so WebKit's `new Date()` quirks with `+0000` don't matter.
 */
function parseMockJiraDateTimeMs(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})([+-])(\d{2})(\d{2})$/.exec(
    value.trim(),
  );
  if (!match) return null;
  const [year, month, day, hour, minute, second, millis, sign, offsetHours, offsetMinutes] = [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
    Number(match[7]),
    match[8] === "-" ? -1 : 1,
    Number(match[9]),
    Number(match[10]),
  ];
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHours > 23 ||
    offsetMinutes > 59
  ) {
    return null;
  }
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  const check = new Date(utc);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return utc - sign * (offsetHours * 60 + offsetMinutes) * 60_000;
}

function isValidMockDateTime(value: string): boolean {
  return parseMockJiraDateTimeMs(value) !== null;
}

function optionIdentity(
  value: unknown,
  fieldKey: string,
): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = typeof record.id === "string" && record.id !== "" ? record.id : null;
  const text =
    typeof record.value === "string"
      ? record.value
      : typeof record.name === "string"
        ? record.name
        : null;
  if (id !== null) return id;
  if (text !== null) {
    const match = customFieldOptions(fieldKey).find(
      (option) => option.name.toLowerCase() === text.toLowerCase(),
    );
    return match ? match.id : text;
  }
  return null;
}

function customFieldValuesEqual(
  kind: CustomFieldKind,
  fresh: unknown,
  expected: unknown,
  fieldKey: string,
): boolean {
  const empty = (value: unknown) =>
    value === null ||
    value === undefined ||
    (Array.isArray(value) && value.length === 0 && (kind === "multiSelect" || kind === "labels"));
  if (empty(fresh) && empty(expected)) return true;
  switch (kind) {
    case "select":
      return optionIdentity(fresh, fieldKey) === optionIdentity(expected, fieldKey);
    case "multiSelect": {
      const ids = (value: unknown) =>
        Array.from(
          new Set(
            (Array.isArray(value) ? value : [])
              .map((item) => optionIdentity(item, fieldKey))
              .filter((id): id is string => id !== null),
          ),
        ).sort();
      return JSON.stringify(ids(fresh)) === JSON.stringify(ids(expected));
    }
    case "labels": {
      const labels = (value: unknown) =>
        (Array.isArray(value) ? value : [])
          .filter((item): item is string => typeof item === "string")
          .slice()
          .sort();
      return JSON.stringify(labels(fresh)) === JSON.stringify(labels(expected));
    }
    case "user": {
      const id = (value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? ((value as Record<string, unknown>).accountId as string | undefined) ?? null
          : null;
      return id(fresh) === id(expected);
    }
    case "number":
      return typeof fresh === "number" && typeof expected === "number"
        ? fresh === expected
        : fresh == null && expected == null;
    case "dateTime": {
      const a = typeof fresh === "string" ? parseMockJiraDateTimeMs(fresh) : null;
      const b = typeof expected === "string" ? parseMockJiraDateTimeMs(expected) : null;
      if (a !== null && b !== null) return a === b;
      return fresh === expected;
    }
    case "date":
      return typeof fresh === "string" && typeof expected === "string"
        ? fresh.trim() === expected.trim()
        : fresh === expected;
    default:
      return JSON.stringify(fresh ?? null) === JSON.stringify(expected ?? null);
  }
}

function parseMockDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const date = new Date(`${value.trim()}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || !date.toISOString().startsWith(value.trim())) return null;
  return date;
}

function mockDisplayValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    const names = value.map((item) => mockDisplayValue(item)).filter((name): name is string => name !== null);
    return names.length > 0 ? names.join(", ") : null;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.value === "string") return record.value;
    if (typeof record.displayName === "string") return record.displayName;
    if (typeof record.name === "string") return record.name;
    if (typeof record.id === "string") return record.id;
  }
  return null;
}

async function doSetCustomField(payload: Record<string, unknown>): Promise<Ticket> {
  await delay(WRITE_DELAY_MS);
  const ticket = ticketFor(payload);
  const fieldKey = typeof payload.fieldKey === "string" ? payload.fieldKey.trim() : "";
  const kind = customFieldKind(fieldKey);
  const field = fieldsFor(ticket).fields.find((item) => item.key === fieldKey);
  if (!kind || !field) {
    throw invalid(`${customFieldName(fieldKey)} can't be changed on this ticket.`);
  }
  if (field.operations.length > 0 && !field.operations.includes("set")) {
    throw invalid(`${field.name} can't be changed on this ticket.`);
  }
  const change =
    payload.change && typeof payload.change === "object" && !Array.isArray(payload.change)
      ? (payload.change as Record<string, unknown>)
      : {};
  const add = Array.isArray(change.add) ? change.add : [];
  const remove = Array.isArray(change.remove) ? change.remove : [];
  if (add.length > 0 || remove.length > 0) throw invalid("Use a value for this field.");
  if (typeof change.valueJson !== "string") throw invalid("Choose a value first.");
  let raw: unknown;
  try {
    raw = JSON.parse(change.valueJson) as unknown;
  } catch {
    throw invalid("That value isn't valid.");
  }
  const beforeRow = ticket.customFields.find((value) => value.fieldId === fieldKey);
  let before: unknown = null;
  if (beforeRow && !beforeRow.tooLarge) {
    try {
      before = JSON.parse(beforeRow.valueJson) as unknown;
    } catch {
      before = null;
    }
  }
  if (typeof change.expectedJson === "string") {
    let expected: unknown;
    try {
      expected = JSON.parse(change.expectedJson) as unknown;
    } catch {
      throw invalid("That expected value isn't valid.");
    }
    if (!customFieldValuesEqual(kind, before, expected, fieldKey)) {
      throw invalid(`${field.name} changed in Jira since your edit, so Undo did nothing.`);
    }
  }
  let next: unknown;
  switch (kind) {
    case "text":
      if (raw !== null && typeof raw !== "string") throw invalid(`${field.name} must be text.`);
      next = raw;
      break;
    case "number":
      if (raw !== null && (typeof raw !== "number" || !Number.isFinite(raw))) {
        throw invalid(`${field.name} must be a number.`);
      }
      next = raw;
      break;
    case "url": {
      if (raw === null) {
        next = null;
        break;
      }
      if (typeof raw !== "string") throw invalid(`${field.name} must be a URL string or null.`);
      const trimmed = raw.trim();
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw invalid(`${field.name} must be an http or https URL.`);
      }
      if (
        /\s/.test(trimmed) ||
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        parsed.hostname === ""
      ) {
        throw invalid(`${field.name} must be an http or https URL.`);
      }
      next = trimmed;
      break;
    }
    case "date": {
      if (raw === null) {
        next = null;
        break;
      }
      if (typeof raw !== "string" || parseMockDate(raw) === null) {
        throw invalid(`${field.name} must be a valid date (YYYY-MM-DD).`);
      }
      next = raw.trim();
      break;
    }
    case "dateTime": {
      if (raw === null) {
        next = null;
        break;
      }
      if (typeof raw !== "string" || !isValidMockDateTime(raw.trim())) {
        throw invalid(
          `${field.name} must be an ISO date and time with an offset (yyyy-MM-ddTHH:mm:ss.SSS±HHMM).`,
        );
      }
      next = raw.trim();
      break;
    }
    case "select": {
      if (raw === null) {
        next = null;
        break;
      }
      const option = resolveMockOption(customFieldOptions(fieldKey), raw, field.name);
      next = { id: option.id, value: option.name };
      break;
    }
    case "multiSelect": {
      if (raw === null) {
        next = null;
        break;
      }
      if (!Array.isArray(raw)) throw invalid(`${field.name} must be a list of option objects or null.`);
      const selected: NamedChoice[] = [];
      for (const item of raw) {
        const option = resolveMockOption(customFieldOptions(fieldKey), item, field.name);
        if (!selected.some((existing) => existing.id === option.id)) selected.push(option);
      }
      next = selected.length === 0 ? null : selected.map((option) => ({ id: option.id, value: option.name }));
      break;
    }
    case "user": {
      if (raw === null) {
        next = null;
        break;
      }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("Pick a person first.");
      const record = raw as Record<string, unknown>;
      if (Object.keys(record).some((key) => key !== "accountId")) {
        throw invalid("A user field needs only an accountId.");
      }
      const accountId = typeof record.accountId === "string" ? record.accountId.trim() : "";
      if (accountId === "") throw invalid("Pick a person first.");
      const user = reporterCandidates().find((candidate) => candidate.accountId === accountId);
      if (!user) throw invalid(`User '${accountId}' does not exist.`);
      next = { accountId: user.accountId, displayName: user.displayName, avatarUrl: user.avatarUrl };
      break;
    }
    case "labels": {
      if (raw === null) {
        next = null;
        break;
      }
      if (!Array.isArray(raw)) throw invalid(`${field.name} must be a list of labels.`);
      const labels: string[] = [];
      for (const item of raw) {
        if (typeof item !== "string") throw invalid(`${field.name} must be a list of labels.`);
        const label = item.trim();
        if (label === "" || /\s/.test(label)) {
          throw invalid("Labels can't be empty or contain spaces.");
        }
        if (!labels.some((existing) => existing.toLowerCase() === label.toLowerCase())) {
          labels.push(label);
        }
      }
      next = labels.length === 0 ? null : labels;
      break;
    }
    default:
      throw invalid(`${field.name} is read only on this ticket.`);
  }
  const beforeJson = JSON.stringify(before ?? null);
  const nextJson = JSON.stringify(next ?? null);
  if (beforeJson !== nextJson) {
    if (next === null) {
      ticket.customFields = ticket.customFields.filter((value) => value.fieldId !== fieldKey);
    } else {
      const row: CustomFieldValue = {
        fieldId: fieldKey,
        name: field.name,
        kind,
        valueJson: nextJson,
        tooLarge: false,
        fetchedAt: Date.now(),
      };
      const index = ticket.customFields.findIndex((value) => value.fieldId === fieldKey);
      if (index >= 0) ticket.customFields[index] = row;
      else ticket.customFields.push(row);
    }
    pushChange(ticket, field.name, mockDisplayValue(before), mockDisplayValue(next));
  }
  putMockTicket(ticket);
  return copy(ticket);
}

/** Dev-only helper used to simulate a colleague's edit between a write and Undo. */
async function doMockSetCustomField(payload: Record<string, unknown>): Promise<Ticket> {
  const ticket = ticketFor(payload);
  const fieldKey = typeof payload.fieldKey === "string" ? payload.fieldKey.trim() : "";
  const kind = customFieldKind(fieldKey);
  if (!kind) throw invalid(`${customFieldName(fieldKey)} can't be changed on this ticket.`);
  const valueJson =
    typeof payload.valueJson === "string"
      ? payload.valueJson
      : JSON.stringify(payload.value ?? null);
  const parsed = JSON.parse(valueJson) as unknown;
  if (parsed === null) {
    ticket.customFields = ticket.customFields.filter((value) => value.fieldId !== fieldKey);
  } else {
    const row: CustomFieldValue = {
      fieldId: fieldKey,
      name: customFieldName(fieldKey),
      kind,
      valueJson,
      tooLarge: false,
      fetchedAt: Date.now(),
    };
    const index = ticket.customFields.findIndex((value) => value.fieldId === fieldKey);
    if (index >= 0) ticket.customFields[index] = row;
    else ticket.customFields.push(row);
  }
  putMockTicket(ticket);
  return copy(ticket);
}

async function listTicketFields(payload: Record<string, unknown>): Promise<TicketFields> {
  const ticket = ticketFor(payload);
  return copy(fieldsFor(ticket));
}

async function listLabelSuggestions(payload: Record<string, unknown>): Promise<string[]> {
  const fieldValue = typeof payload.fieldValue === "string" ? payload.fieldValue.trim().toLowerCase() : "";
  const labels = new Set<string>(SITE_LABELS);
  for (const ticket of tickets.values()) {
    for (const label of ticket.issue.labels) labels.add(label);
  }
  return Array.from(labels)
    .filter((label) => fieldValue === "" || label.toLowerCase().includes(fieldValue))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 50);
}

async function doSetLabels(payload: Record<string, unknown>): Promise<Ticket> {
  await delay(WRITE_DELAY_MS);
  const ticket = ticketFor(payload);
  const add = Array.isArray(payload.add)
    ? (payload.add as unknown[]).filter((value): value is string => typeof value === "string")
    : [];
  const remove = Array.isArray(payload.remove)
    ? (payload.remove as unknown[]).filter((value): value is string => typeof value === "string")
    : [];
  if (add.length === 0 && remove.length === 0) throw invalid("Add or remove a label first.");
  const clean = (values: string[]): string[] => {
    const out: string[] = [];
    for (const raw of values) {
      const label = raw.trim();
      if (label === "") throw invalid("A label can't be empty.");
      if (/\s/.test(label)) throw invalid("Labels can't contain spaces.");
      if (!out.includes(label)) out.push(label);
    }
    return out;
  };
  const toAdd = clean(add);
  const toRemove = clean(remove);
  if (toAdd.some((label) => toRemove.includes(label))) {
    throw invalid("A label can't be both added and removed.");
  }
  const field = requireField(ticket, "labels", toAdd.length > 0 ? "add" : "remove");
  if (toAdd.length > 0 && field.operations.length > 0 && !field.operations.includes("add")) {
    throw invalid("Labels can't be added on this ticket.");
  }
  if (toRemove.length > 0 && field.operations.length > 0 && !field.operations.includes("remove")) {
    throw invalid("Labels can't be removed on this ticket.");
  }
  const before = [...ticket.issue.labels];
  for (const label of toAdd) {
    if (!ticket.issue.labels.includes(label)) ticket.issue.labels.push(label);
  }
  ticket.issue.labels = ticket.issue.labels.filter((label) => !toRemove.includes(label));
  if (before.join("\u0000") !== ticket.issue.labels.join("\u0000")) {
    pushChange(ticket, "Labels", before.join(" "), ticket.issue.labels.join(" "));
  }
  putMockTicket(ticket);
  return copy(ticket);
}

async function doSetResolution(payload: Record<string, unknown>): Promise<Ticket> {
  await delay(WRITE_DELAY_MS);
  const ticket = ticketFor(payload);
  const field = requireField(ticket, "resolution", "set");
  const resolutionId = typeof payload.resolutionId === "string" ? payload.resolutionId : null;
  let nextName: string | null = null;
  if (resolutionId !== null) {
    const choice = field.allowedValues.find((value) => value.id === resolutionId);
    if (!choice) throw invalid("That resolution isn't available on this ticket.");
    nextName = choice.name;
  }
  const before = ticket.issue.resolution ?? null;
  if (before !== nextName) {
    ticket.issue.resolution = nextName;
    pushChange(ticket, "Resolution", before, nextName);
  }
  putMockTicket(ticket);
  return copy(ticket);
}

async function doSetChoiceList(
  payload: Record<string, unknown>,
  key: "components" | "fixVersions",
  fieldName: string,
  label: string,
): Promise<Ticket> {
  await delay(WRITE_DELAY_MS);
  const ticket = ticketFor(payload);
  const field = requireField(ticket, key, "set");
  const ids = Array.isArray(payload.ids)
    ? (payload.ids as unknown[]).filter((value): value is string => typeof value === "string")
    : [];
  const before = key === "components" ? ticket.issue.components : ticket.issue.fixVersions;
  if (ids.some((id) => id.trim() === "")) throw invalid("Choose a value first.");
  // Current values keep working when archived out of editmeta's allowedValues.
  const available: NamedChoice[] = [...field.allowedValues];
  for (const current of before) {
    if (!available.some((choice) => choice.id === current.id)) available.push(current);
  }
  const next: NamedChoice[] = [];
  for (const raw of ids) {
    const id = raw.trim();
    const choice = available.find((value) => value.id === id);
    if (!choice) throw invalid(`That value isn't available for ${label} on this ticket.`);
    if (!next.some((value) => value.id === choice.id)) next.push(copy(choice));
  }
  const changed =
    before.length !== next.length ||
    before.some((value, index) => value.id !== next[index]?.id || value.name !== next[index]?.name);
  if (changed) {
    if (key === "components") ticket.issue.components = next;
    else ticket.issue.fixVersions = next;
    pushChange(
      ticket,
      fieldName,
      before.map((value) => value.name).join(" "),
      next.map((value) => value.name).join(" "),
    );
  }
  putMockTicket(ticket);
  return copy(ticket);
}

async function doSetDueDate(payload: Record<string, unknown>): Promise<Ticket> {
  await delay(WRITE_DELAY_MS);
  const ticket = ticketFor(payload);
  requireField(ticket, "duedate", "set");
  const raw = payload.dueDate;
  let next: string | null = null;
  if (raw !== null && raw !== undefined) {
    if (typeof raw !== "string") throw invalid("Use a valid due date.");
    const value = raw.trim();
    if (value !== "") {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
      const date = match ? new Date(`${value}T00:00:00Z`) : null;
      if (!match || !date || Number.isNaN(date.getTime()) || !date.toISOString().startsWith(value)) {
        throw invalid("Use a valid due date.");
      }
      next = value;
    }
  }
  const before = ticket.issue.dueDate ?? null;
  if (before !== next) {
    ticket.issue.dueDate = next;
    pushChange(ticket, "Due date", before, next);
  }
  putMockTicket(ticket);
  return copy(ticket);
}

async function doSetReporter(payload: Record<string, unknown>): Promise<Ticket> {
  await delay(WRITE_DELAY_MS);
  const ticket = ticketFor(payload);
  requireField(ticket, "reporter", "set");
  const accountId = typeof payload.accountId === "string" ? payload.accountId.trim() : "";
  if (accountId === "") throw invalid("Pick a person first.");
  const user = reporterCandidates().find((item) => item.accountId === accountId);
  if (!user) throw invalid("User not found");
  const before = ticket.issue.reporter ?? null;
  if (before?.accountId !== user.accountId) {
    ticket.issue.reporter = copy(user);
    pushChange(ticket, "Reporter", before?.displayName ?? null, user.displayName);
  }
  putMockTicket(ticket);
  return copy(ticket);
}

export function handleTicketCommand(
  cmd: string,
  payload: Record<string, unknown>,
): Promise<unknown> | undefined {
  switch (cmd) {
    case "ticket_fields":
      return listTicketFields(payload);
    case "label_suggestions":
      return listLabelSuggestions(payload);
    case "set_ticket_labels":
      return doSetLabels(payload);
    case "set_ticket_resolution":
      return doSetResolution(payload);
    case "set_ticket_components":
      return doSetChoiceList(payload, "components", "Components", "Components");
    case "set_ticket_fix_versions":
      return doSetChoiceList(payload, "fixVersions", "Fix versions", "Fix versions");
    case "set_ticket_due_date":
      return doSetDueDate(payload);
    case "set_ticket_reporter":
      return doSetReporter(payload);
    case "set_ticket_participants":
      return doSetPeople(payload, "participants");
    case "set_ticket_approvers":
      return doSetPeople(payload, "approvers");
    case "set_ticket_custom_field":
      return doSetCustomField(payload);
    case "mock_set_custom_field":
      return doMockSetCustomField(payload);
    case "ticket_transitions":
      return listTransitions(payload);
    case "ticket_priorities":
      return listPriorities(payload);
    case "assignable_users":
      return listAssignableUsers(payload);
    case "reporter_users":
      return listReporterUsers(payload);
    case "transition_ticket":
      return doTransition(payload);
    case "assign_ticket":
      return doAssign(payload);
    case "set_ticket_priority":
      return doSetPriority(payload);
    case "add_comment":
      return doAddComment(payload);
    case "add_comment_adf":
      return doAddCommentAdf(payload);
    case "add_comment_with_images":
      return doAddCommentWithImages(payload);
    default:
      return undefined;
  }
}
