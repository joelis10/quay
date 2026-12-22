import type {
  AssigneeFilter,
  Priority,
  SortDirection,
  SpaceFilters,
  SpaceIssueType,
  SpaceStatus,
  SpaceSort,
  SpaceSortField,
  SpaceSummary,
  SpaceTicketRow,
  SpaceTickets,
  Status,
  StatusCategory,
  TicketChildren,
  UserRef,
} from "../bindings";

const ME: UserRef = {
  accountId: "5b10a2844c20165700ede21g",
  displayName: "Sam Okafor",
  kind: "atlassian",
  email: "sam.okafor@halden.example",
  avatarUrl: null,
};

const COLLEAGUE: UserRef = {
  accountId: "5b10a2844c20165700ede22p",
  displayName: "Priya Nandakumar",
  kind: "atlassian",
  email: null,
  avatarUrl: null,
};

const AISHA: UserRef = {
  accountId: "5b10a2844c20165700ede23q",
  displayName: "Aisha Khan",
  kind: "atlassian",
  email: null,
  avatarUrl: null,
};

const LONG_AGENT: UserRef = {
  accountId: "5b10a2844c20165700ede24r",
  displayName: "Maximiliana Featherstonehaugh-Worthington",
  kind: "atlassian",
  email: null,
  avatarUrl: null,
};

const CLIENT_NAMES = [
  "Dami Adeyemi",
  "Noor Haddad",
  "Tomasz Wieczorek",
  "Eleni Papadopoulos",
  "Rafael Quintero",
  "Mei-Ling Chen",
  "Sofia Lindqvist",
  "Kwame Mensah",
];

const CLIENTS: UserRef[] = CLIENT_NAMES.map((displayName, index) => ({
  accountId: `client-${index + 1}`,
  displayName,
  kind: "customer",
  email: null,
  avatarUrl: null,
}));

const LONG_REPORTER: UserRef = {
  accountId: "client-worst",
  displayName: "Featherstonehaugh-Wintersmith & Partners Ltd. Customer Contact",
  kind: "customer",
  email: null,
  avatarUrl: null,
};

const OPEN: Status = { id: "1", name: "Open", category: "toDo" };
const IN_PROGRESS: Status = { id: "2", name: "In progress", category: "inProgress" };
const WAITING: Status = { id: "3", name: "Waiting for client", category: "inProgress" };
const RESOLVED: Status = { id: "4", name: "Resolved", category: "done" };
const CLOSED: Status = { id: "5", name: "Closed", category: "done" };
const WORST_STATUS: Status = {
  id: "6",
  name: "Waiting for third-party vendor response",
  category: "inProgress",
};

const HIGHEST: Priority = { id: "1", name: "Highest" };
const HIGH: Priority = { id: "2", name: "High" };
const MEDIUM: Priority = { id: "3", name: "Medium" };
const LOW: Priority = { id: "4", name: "Low" };

const ISSUE_TYPES = [
  "Something's broken",
  "Question about my invoice",
  "Request access",
  "Something else",
];

const STATUS_CYCLE: Status[] = [OPEN, IN_PROGRESS, WAITING, RESOLVED, OPEN, WAITING, IN_PROGRESS, CLOSED];
const ASSIGNEE_CYCLE: (UserRef | null)[] = [ME, COLLEAGUE, null, AISHA, COLLEAGUE];
const PRIORITY_CYCLE: (Priority | null)[] = [HIGH, MEDIUM, LOW, HIGHEST, null, MEDIUM];

const SUMMARY_TEMPLATES = [
  "Pallet scanner sync failing at Leeds depot",
  "Invoice PDF footer overlaps totals",
  "Bulk shipment CSV import rejects depot codes",
  "New starter access request for dispatch board",
  "Webhook retry backoff stuck at 30 seconds",
  "Refund export missing August batch",
  "Label printer offline on packing line two",
  "Quarterly volume report skips a week",
  "Delivery note prints twice for split orders",
  "Driver app shows offline after tablet restart",
];

const WORST_TITLE_250 = (
  "URGENT Halden Logistics pallet scanner rollout blocked by freight vendor manifest " +
  "awaiting depot confirmation and revised delivery window ".repeat(4)
).slice(0, 250);
const WORST_TITLE_90 = "HAL-" + "9".repeat(86);
const WORST_ODD_SUMMARY = "🚚 " + "W".repeat(120) + " [odd content]";

const NORMAL_COUNTS: Record<string, number> = { HAL: 120, BRT: 28, OKA: 0, MFC: 12, INT: 6 };
const WORST_COUNTS: Record<string, number> = { HAL: 120, BRT: 1284, OKA: 0, MFC: 12, INT: 6 };

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function hashKey(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash;
}

function seedSummary(spaceKey: string, number: number, worst: boolean): string {
  if (worst && spaceKey === "HAL") {
    if (number === 1) return WORST_TITLE_250;
    if (number === 2) return WORST_TITLE_90;
    if (number === 3) return WORST_ODD_SUMMARY;
  }
  // A ticket that lives only in the Space list, never in the cached issues
  // or dashboard panels, to reproduce finding a list-only ticket in jump search.
  if (!worst && spaceKey === "HAL" && number === 120) {
    return "Borrowdale pallet tracker stuck after depot tablet update";
  }
  const base = SUMMARY_TEMPLATES[(number - 1) % SUMMARY_TEMPLATES.length] ?? "Support request";
  return number <= SUMMARY_TEMPLATES.length ? base : `${base} (${number})`;
}

function buildRows(space: SpaceSummary, count: number, now: number, worst: boolean): SpaceTicketRow[] {
  const spaceKey = space.space.key;
  const rows: SpaceTicketRow[] = [];
  for (let index = 0; index < count; index += 1) {
    const number = index + 1;
    const key = `${spaceKey}-${number}`;
    const status = worst && spaceKey === "HAL" && number === 3
      ? WORST_STATUS
      : (STATUS_CYCLE[index % STATUS_CYCLE.length] ?? OPEN);
    const assignee =
      worst && spaceKey === "HAL" && number === 4
        ? LONG_AGENT
        : (ASSIGNEE_CYCLE[index % ASSIGNEE_CYCLE.length] ?? null);
    const priority = PRIORITY_CYCLE[index % PRIORITY_CYCLE.length] ?? null;
    const reporter =
      worst && spaceKey === "HAL" && number === 5
        ? LONG_REPORTER
        : (CLIENTS[hashKey(key) % CLIENTS.length] ?? CLIENTS[0] ?? ME);
    const updated = now - index * 45 * 60_000;
    const created = updated - (index % 9 + 1) * 86_400_000;
    rows.push({
      key,
      summary: seedSummary(spaceKey, number, worst),
      status: copy(status),
      assignee: assignee ? copy(assignee) : null,
      priority: priority ? copy(priority) : null,
      issueType: ISSUE_TYPES[index % ISSUE_TYPES.length] ?? ISSUE_TYPES[0] ?? "Something else",
      reporter: copy(reporter),
      created,
      updated,
    });
  }
  return rows;
}

function priorityRank(priority: Priority | null | undefined): number {
  switch (priority?.name) {
    case "Highest":
      return 4;
    case "High":
      return 3;
    case "Medium":
      return 2;
    case "Low":
      return 1;
    default:
      return 0;
  }
}

function splitKey(key: string): [string, number | null] {
  const at = key.lastIndexOf("-");
  if (at < 0) return [key, null];
  const suffix = Number(key.slice(at + 1));
  return [key.slice(0, at), Number.isFinite(suffix) ? suffix : null];
}

function naturalKeyCompare(a: string, b: string): number {
  const [aPrefix, aNumber] = splitKey(a);
  const [bPrefix, bNumber] = splitKey(b);
  if (aPrefix !== bPrefix) return aPrefix < bPrefix ? -1 : 1;
  if (aNumber !== null && bNumber !== null && aNumber !== bNumber) {
    return aNumber - bNumber;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareRows(a: SpaceTicketRow, b: SpaceTicketRow, field: SpaceSortField): number {
  switch (field) {
    case "key":
      return naturalKeyCompare(a.key, b.key);
    case "summary": {
      const left = a.summary.toLowerCase();
      const right = b.summary.toLowerCase();
      return left < right ? -1 : left > right ? 1 : a.summary < b.summary ? -1 : a.summary > b.summary ? 1 : 0;
    }
    case "status": {
      const left = a.status.name.toLowerCase();
      const right = b.status.name.toLowerCase();
      return left < right ? -1 : left > right ? 1 : 0;
    }
    case "assignee": {
      const left = (a.assignee?.displayName ?? "").toLowerCase();
      const right = (b.assignee?.displayName ?? "").toLowerCase();
      return left < right ? -1 : left > right ? 1 : 0;
    }
    case "priority":
      return priorityRank(a.priority) - priorityRank(b.priority);
    case "type": {
      const left = (a.issueType ?? "").toLowerCase();
      const right = (b.issueType ?? "").toLowerCase();
      return left < right ? -1 : left > right ? 1 : 0;
    }
    case "created":
      return a.created - b.created;
    case "updated":
      return a.updated - b.updated;
  }
}

function sortRows(rows: SpaceTicketRow[], sort: SpaceSort): SpaceTicketRow[] {
  const direction = sort.direction === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const byField = compareRows(a, b, sort.field) * direction;
    if (byField !== 0) return byField;
    return naturalKeyCompare(a.key, b.key);
  });
}

function matchesFilters(row: SpaceTicketRow, filters: SpaceFilters): boolean {
  const categories = filters.statusCategories ?? [];
  if (categories.length > 0 && categories.length < 3) {
    if (!categories.includes(row.status.category as StatusCategory)) return false;
  }
  const statuses = (filters.statuses ?? []).map((name) => name.trim().toLowerCase()).filter(Boolean);
  if (statuses.length > 0 && !statuses.includes(row.status.name.toLowerCase())) return false;
  const assignee: AssigneeFilter = filters.assignee ?? "anyone";
  if (assignee === "me" && row.assignee?.accountId !== ME.accountId) return false;
  if (assignee === "unassigned" && row.assignee != null) return false;

  const types = (filters.issueTypes ?? []).map((type) => type.trim()).filter((type) => type.length > 0);
  if (types.length > 0) {
    const rowType = (row.issueType ?? "").toLowerCase();
    if (!types.some((type) => type.toLowerCase() === rowType)) return false;
  }

  const text = (filters.text ?? "").trim().toLowerCase();
  if (text.length > 0) {
    const haystack = [
      row.key,
      row.summary,
      row.status.name,
      row.assignee?.displayName ?? "",
      row.issueType ?? "",
      row.priority?.name ?? "",
    ]
      .join(" ")
      .toLowerCase();
    if (!haystack.includes(text)) return false;
  }
  return true;
}

function parseToken(token: string | null | undefined): number {
  if (!token || !/^\d+$/.test(token)) return 0;
  const value = Number(token);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** Every ticket in the mock Space lists, used by the mock remote search. */
export function mockAllSpaceTickets(spaces: SpaceSummary[], worst: boolean): SpaceTicketRow[] {
  const counts = worst ? WORST_COUNTS : NORMAL_COUNTS;
  return spaces.flatMap((space) =>
    buildRows(space, counts[space.space.key] ?? 0, Date.now(), worst).map(copy),
  );
}

export function mockSpaceTickets(
  payload: Record<string, unknown>,
  spaces: SpaceSummary[],
  worst: boolean,
): SpaceTickets {
  const spaceKey = typeof payload.spaceKey === "string" ? payload.spaceKey.trim().toUpperCase() : "";
  const space = spaces.find((summary) => summary.space.key === spaceKey);
  if (!space) return { rows: [], nextPageToken: null };

  const filters = (payload.filters && typeof payload.filters === "object"
    ? payload.filters
    : {}) as SpaceFilters;
  const sortInput = payload.sort && typeof payload.sort === "object" ? (payload.sort as SpaceSort) : null;
  const sort: SpaceSort = {
    field: sortInput?.field ?? "updated",
    direction: (sortInput?.direction ?? "desc") as SortDirection,
  };
  const pageSizeRaw =
    typeof payload.pageSize === "number" && Number.isFinite(payload.pageSize)
      ? Math.trunc(payload.pageSize)
      : 50;
  const pageSize = Math.min(100, Math.max(1, pageSizeRaw));

  const counts = worst ? WORST_COUNTS : NORMAL_COUNTS;
  const count = counts[spaceKey] ?? 0;
  let rows = buildRows(space, count, Date.now(), worst).filter((row) => matchesFilters(row, filters));
  rows = sortRows(rows, sort);

  const start = Math.min(parseToken(typeof payload.pageToken === "string" ? payload.pageToken : null), rows.length);
  const end = Math.min(start + pageSize, rows.length);
  const page = copy(rows.slice(start, end));
  return {
    rows: page,
    nextPageToken: end < rows.length ? String(end) : null,
  };
}

/**
 * The browser mock's issue types for a Space, each counted with the other
 * filters applied. Like a real service desk, the Space also has a type no
 * ticket uses.
 */
export function mockSpaceIssueTypes(
  payload: Record<string, unknown>,
  spaces: SpaceSummary[],
  worst: boolean,
): SpaceIssueType[] {
  const spaceKey = typeof payload.spaceKey === "string" ? payload.spaceKey.trim().toUpperCase() : "";
  const space = spaces.find((summary) => summary.space.key === spaceKey);
  if (!space) return [];
  const filters = (payload.filters && typeof payload.filters === "object"
    ? payload.filters
    : {}) as SpaceFilters;
  const counts = worst ? WORST_COUNTS : NORMAL_COUNTS;
  const rows = buildRows(space, counts[spaceKey] ?? 0, Date.now(), worst);
  return [...ISSUE_TYPES, "[System] Change"]
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({
      name,
      count: rows.filter((row) => matchesFilters(row, { ...filters, issueTypes: [name] })).length,
    }));
}

/**
 * The browser mock's statuses for a Space, each counted with the other
 * filters applied, to do first. Like a real workflow it has a status no
 * ticket is in.
 */
export function mockSpaceStatuses(
  payload: Record<string, unknown>,
  spaces: SpaceSummary[],
  worst: boolean,
): SpaceStatus[] {
  const spaceKey = typeof payload.spaceKey === "string" ? payload.spaceKey.trim().toUpperCase() : "";
  const space = spaces.find((summary) => summary.space.key === spaceKey);
  if (!space) return [];
  const filters = (payload.filters && typeof payload.filters === "object"
    ? payload.filters
    : {}) as SpaceFilters;
  const counts = worst ? WORST_COUNTS : NORMAL_COUNTS;
  const rows = buildRows(space, counts[spaceKey] ?? 0, Date.now(), worst);
  const unused: Status = { id: "6", name: "Escalated", category: "inProgress" };
  return [OPEN, IN_PROGRESS, WAITING, unused, RESOLVED, CLOSED].map((status) => ({
    status,
    count: rows.filter((row) =>
      matchesFilters(row, { ...filters, statusCategories: [], statuses: [status.name] }),
    ).length,
  }));
}

/** The Epic ticket in the browser mock, reachable from the HAL Space list and
 * the Support desk dashboard's "Client replied" panel. */
export const EPIC_TICKET_KEY = "HAL-105";

type EpicChildSeed = {
  key: string;
  summary: string;
  status: Status;
  assignee: UserRef | null;
  priority: Priority | null;
};

const EPIC_CHILDREN: EpicChildSeed[] = [
  {
    key: "HAL-106",
    summary: "Review scanner firmware logs from the Leeds depot",
    status: IN_PROGRESS,
    assignee: ME,
    priority: HIGH,
  },
  {
    key: "HAL-107",
    summary: "Update the depot handover checklist",
    status: RESOLVED,
    assignee: COLLEAGUE,
    priority: MEDIUM,
  },
  {
    key: "HAL-108",
    summary: "Retire the old tablet test accounts",
    status: WAITING,
    assignee: null,
    priority: LOW,
  },
  {
    key: "HAL-109",
    summary: "Confirm scanner mounts for the new vans",
    status: OPEN,
    assignee: AISHA,
    priority: MEDIUM,
  },
  {
    key: "HAL-110",
    summary: "Close the rollout training actions",
    status: CLOSED,
    assignee: ME,
    priority: null,
  },
];

/** Child work items for the browser mock's Epic; empty for every other key. */
export function mockTicketChildren(
  payload: Record<string, unknown>,
  spaces: SpaceSummary[],
): TicketChildren {
  const key = typeof payload.key === "string" ? payload.key.trim().toUpperCase() : "";
  if (key !== EPIC_TICKET_KEY || !spaces.some((summary) => summary.space.key === "HAL")) {
    return { rows: [], total: 0, done: 0 };
  }
  const now = Date.now();
  const rows: SpaceTicketRow[] = EPIC_CHILDREN.map((seed, index) => ({
    key: seed.key,
    summary: seed.summary,
    status: copy(seed.status),
    assignee: seed.assignee ? copy(seed.assignee) : null,
    priority: seed.priority ? copy(seed.priority) : null,
    issueType: "Service Request",
    reporter: copy(CLIENTS[index % CLIENTS.length] ?? ME),
    created: now - (12 - index) * 86_400_000,
    updated: now - (5 - index) * 3_600_000,
  }));
  // Same 100-row cap and total shape as the backend command.
  const done = rows.filter((row) => row.status.category === "done").length;
  return { rows: copy(rows.slice(0, 100)), total: rows.length, done };
}
