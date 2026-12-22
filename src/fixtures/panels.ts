import type {
  Dashboard,
  PanelRow,
  PanelRows,
  Reply,
  Status,
  UserRef,
} from "../bindings";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const fixtureNow = Date.UTC(2026, 11, 18, 12, 0, 0);
export const FIXTURE_ME = "me";

const waitingSupport: Status = { id: "1", name: "Waiting for support", category: "toDo" };
const inProgress: Status = { id: "2", name: "In progress", category: "inProgress" };
const waitingCustomer: Status = { id: "3", name: "Waiting for customer", category: "toDo" };
const longVendorStatus: Status = {
  id: "5",
  name: "Waiting for third-party vendor response",
  category: "toDo",
};

const mark = { accountId: "acc-mark", displayName: "Mark Daley", kind: "customer" } as const;
const elena = { accountId: "acc-elena", displayName: "Elena Varga", kind: "customer" } as const;
const tom = { accountId: "acc-tom", displayName: "Tom Brennan", kind: "customer" } as const;
const dami = { accountId: "acc-dami", displayName: "Dami Ade", kind: "customer" } as const;
const aoife = { accountId: "acc-aoife", displayName: "Aoife Kelly", kind: "customer" } as const;
const me: UserRef = { accountId: FIXTURE_ME, displayName: "Jordan Ellis", kind: "atlassian" };
const sam: UserRef = { accountId: "acc-sam", displayName: "Sam O'Neill", kind: "atlassian" };
const priya: UserRef = { accountId: "acc-priya", displayName: "Priya Nair", kind: "atlassian" };
const john: UserRef = { accountId: "acc-john", displayName: "John Ahern", kind: "atlassian" };

const LONG_SPACE_NAME = "Brightwell Foods International Holdings (EMEA) Limited 2";
const LONG_CUSTOMER: UserRef = {
  accountId: "acc-max",
  displayName: "Maximiliana Featherstonehaugh-Worthington III",
  kind: "customer",
};
const LONG_TITLE_250 =
  "URGENT URGENT: Recipe import fails for every supplier when the allergen matrix contains more than 255 columns, see attached spreadsheet and 40 screenshots from this morning, plus the nightly export log and the supplier onboarding checklist for Leeds.";
const UNBROKEN_90 =
  "Supercalifragilisticexpialidociousallergenmatrixexportfailureonbatchnumber0000000000000000";
const UNBROKEN_111 =
  "com.halden.scanner.sync.DepotValidationException:INVALID_DEPOT_CODE_LEEDS_0042_AFTER_FIRMWARE_UPGRADE_v3.14.159";

function reply(author: UserRef, party: Reply["party"], at: number): Reply {
  return { author, party, at };
}

function row(input: {
  key: string;
  summary: string;
  spaceKey: string;
  spaceName: string;
  colour: string;
  status: Status;
  updated: number;
  assignee?: UserRef | null;
  reporter?: UserRef | null;
  lastReply?: Reply | null;
  prioritised?: boolean;
}): PanelRow {
  return {
    id: `issue-${input.key}`,
    key: input.key,
    summary: input.summary,
    spaceKey: input.spaceKey,
    spaceName: input.spaceName,
    colour: input.colour,
    status: input.status,
    assignee: input.assignee ?? null,
    reporter: input.reporter ?? null,
    lastReply: input.lastReply ?? null,
    created: input.updated - 30 * DAY,
    updated: input.updated,
    prioritised: input.prioritised ?? false,
  };
}

export const defaultPanelRows: PanelRows = {
  rows: [
    row({
      key: "HAL-482",
      summary: "URGENT: Pallet scanner sync failing at Leeds depot",
      spaceKey: "HAL",
      spaceName: "Halden Logistics",
      colour: "#e4572e",
      status: waitingSupport,
      assignee: me,
      reporter: mark,
      lastReply: reply(mark, "client", fixtureNow - 6 * MINUTE),
      updated: fixtureNow - 6 * MINUTE,
      prioritised: true,
    }),
    row({
      key: "MFC-219",
      summary: "Urgent: checkout returns 502 for EU customers",
      spaceKey: "MFC",
      spaceName: "Marlow & Finch",
      colour: "#b23a6f",
      status: waitingSupport,
      assignee: sam,
      reporter: elena,
      lastReply: reply(elena, "client", fixtureNow - 19 * MINUTE),
      updated: fixtureNow - 19 * MINUTE,
      prioritised: true,
    }),
    row({
      key: "BRT-1043",
      summary: "Recipe import drops allergen fields on save",
      spaceKey: "BRT",
      spaceName: "Brightwell Foods",
      colour: "#2e7dbd",
      status: waitingSupport,
      assignee: me,
      reporter: tom,
      lastReply: reply(tom, "client", fixtureNow - 24 * MINUTE),
      updated: fixtureNow - 24 * MINUTE,
    }),
    row({
      key: "OKA-77",
      summary: "Can we get staging access for the new contractor?",
      spaceKey: "OKA",
      spaceName: "Okapi Studio",
      colour: "#5f8a2a",
      status: waitingSupport,
      assignee: priya,
      reporter: dami,
      lastReply: reply(dami, "client", fixtureNow - HOUR),
      updated: fixtureNow - HOUR,
    }),
    row({
      key: "HAL-479",
      summary: "Driver app shows yesterday's routes after midnight",
      spaceKey: "HAL",
      spaceName: "Halden Logistics",
      colour: "#e4572e",
      status: inProgress,
      assignee: me,
      reporter: mark,
      lastReply: reply(mark, "client", fixtureNow - 2 * HOUR),
      updated: fixtureNow - 2 * HOUR,
    }),
    row({
      key: "BRT-1039",
      summary: "Invoice PDF footer overlaps the totals on page 2",
      spaceKey: "BRT",
      spaceName: "Brightwell Foods",
      colour: "#2e7dbd",
      status: waitingSupport,
      assignee: john,
      reporter: aoife,
      lastReply: reply(aoife, "client", fixtureNow - 3 * HOUR),
      updated: fixtureNow - 3 * HOUR,
    }),
    row({
      key: "MFC-214",
      summary: "Gift card balance not refreshing after a partial refund",
      spaceKey: "MFC",
      spaceName: "Marlow & Finch",
      colour: "#b23a6f",
      status: inProgress,
      assignee: me,
      reporter: elena,
      lastReply: reply(elena, "client", fixtureNow - 5 * HOUR),
      updated: fixtureNow - 5 * HOUR,
    }),
    row({
      key: "OKA-74",
      summary: "Webhook retries are flooding our Slack channel",
      spaceKey: "OKA",
      spaceName: "Okapi Studio",
      colour: "#5f8a2a",
      status: waitingSupport,
      assignee: sam,
      reporter: dami,
      lastReply: reply(dami, "client", fixtureNow - DAY),
      updated: fixtureNow - DAY,
    }),
  ],
  total: 8,
  syncedAt: fixtureNow,
};

export const compactPanelRows: PanelRows = {
  rows: [
    row({
      key: "HAL-484",
      summary: "Proof of delivery photos missing on two routes",
      spaceKey: "HAL",
      spaceName: "Halden Logistics",
      colour: "#e4572e",
      status: waitingSupport,
      assignee: null,
      reporter: mark,
      lastReply: reply(mark, "client", fixtureNow - 12 * MINUTE),
      updated: fixtureNow - 12 * MINUTE,
    }),
    row({
      key: "BRT-1045",
      summary: "Add oat milk variants to the Christmas menu",
      spaceKey: "BRT",
      spaceName: "Brightwell Foods",
      colour: "#2e7dbd",
      status: waitingSupport,
      assignee: null,
      reporter: tom,
      lastReply: reply(tom, "client", fixtureNow - 48 * MINUTE),
      updated: fixtureNow - 48 * MINUTE,
    }),
    row({
      key: "OKA-78",
      summary: "SSL certificate expiring on the asset CDN",
      spaceKey: "OKA",
      spaceName: "Okapi Studio",
      colour: "#5f8a2a",
      status: waitingSupport,
      assignee: null,
      reporter: dami,
      lastReply: reply(dami, "client", fixtureNow - 2 * HOUR),
      updated: fixtureNow - 2 * HOUR,
    }),
    row({
      key: "MFC-221",
      summary: "Loyalty points shown twice in the order email",
      spaceKey: "MFC",
      spaceName: "Marlow & Finch",
      colour: "#b23a6f",
      status: waitingSupport,
      assignee: null,
      reporter: elena,
      lastReply: reply(elena, "client", fixtureNow - 4 * HOUR),
      updated: fixtureNow - 4 * HOUR,
    }),
  ],
  total: 4,
  syncedAt: fixtureNow,
};

export const emptyPanelRows: PanelRows = {
  rows: [],
  total: 0,
  syncedAt: fixtureNow,
};

export const worstPanelRows: PanelRows = {
  rows: [
    row({
      key: "BRT-10482",
      summary: LONG_TITLE_250,
      spaceKey: "BRT",
      spaceName: LONG_SPACE_NAME,
      colour: "#2e7dbd",
      status: longVendorStatus,
      assignee: me,
      reporter: LONG_CUSTOMER,
      lastReply: reply(LONG_CUSTOMER, "client", fixtureNow - 330 * DAY),
      updated: fixtureNow - 330 * DAY,
      prioritised: true,
    }),
    row({
      key: "HAL-99871",
      summary: UNBROKEN_90,
      spaceKey: "HAL",
      spaceName: "Halden Logistics",
      colour: "#e4572e",
      status: waitingSupport,
      assignee: null,
      reporter: {
        accountId: "acc-alerts",
        displayName: "noreply-automated-alerts@halden-logistics-group.co.uk",
        kind: "customer",
      },
      updated: fixtureNow - 35 * DAY,
      prioritised: false,
    }),
    row({
      key: "BRT-10490",
      summary: UNBROKEN_111,
      spaceKey: "BRT",
      spaceName: LONG_SPACE_NAME,
      colour: "#2e7dbd",
      status: waitingCustomer,
      assignee: sam,
      reporter: LONG_CUSTOMER,
      lastReply: reply(sam, "team", fixtureNow - 35 * DAY),
      updated: fixtureNow - 35 * DAY,
      prioritised: false,
    }),
    row({
      key: "BRT-1031",
      summary: "Need sample CSV for the supplier price import",
      spaceKey: "BRT",
      spaceName: "Brightwell Foods",
      colour: "#2e7dbd",
      status: waitingCustomer,
      assignee: me,
      reporter: aoife,
      lastReply: reply(me, "me", fixtureNow - 6 * DAY),
      updated: fixtureNow - 6 * DAY,
      prioritised: false,
    }),
  ],
  total: 1284,
  syncedAt: fixtureNow,
};

export const starterDashboard: Dashboard = {
  id: "support",
  name: "Support desk",
  panels: [
    {
      id: "client-replied",
      title: "Client replied",
      accent: "#e4572e",
      width: "twoThirds",
      tall: true,
      kind: {
        type: "tickets",
        compact: false,
        filter: {
          source: { kind: "spaces", value: [] },
          matchMode: "all",
          conditions: [
            { kind: "lastPublicReply", negate: false, from: "client" },
            { kind: "statusCategory", negate: true, category: "done" },
            { kind: "updatedWithin", days: 14 },
          ],
          titleRules: [{ action: "prioritise", matcher: "contains", pattern: "URGENT" }],
          sort: "latestClientReply",
        },
      },
    },
    {
      id: "tempo-today",
      title: "Today in Tempo",
      accent: "#1d6b57",
      width: "third",
      tall: false,
      kind: { type: "tempoToday" },
    },
    {
      id: "unassigned",
      title: "New and unassigned",
      accent: "#8a6d3b",
      width: "third",
      tall: false,
      kind: {
        type: "tickets",
        compact: true,
        filter: {
          source: { kind: "spaces", value: [] },
          matchMode: "all",
          conditions: [
            { kind: "assignee", is: "unassigned" },
            { kind: "statusCategory", negate: true, category: "done" },
            { kind: "updatedWithin", days: 7 },
          ],
          titleRules: [],
          sort: "updated",
        },
      },
    },
    {
      id: "waiting-on-client",
      title: "Waiting on client for 3+ days",
      accent: "#5d6671",
      width: "twoThirds",
      tall: false,
      kind: {
        type: "tickets",
        compact: false,
        filter: {
          source: { kind: "spaces", value: [] },
          matchMode: "all",
          conditions: [
            { kind: "lastPublicReply", negate: false, from: "team" },
            { kind: "quietFor", days: 3 },
            { kind: "statusCategory", negate: true, category: "done" },
            { kind: "updatedWithin", days: 60 },
          ],
          titleRules: [],
          sort: "oldestFirst",
        },
      },
    },
    {
      id: "notes",
      title: "Notes",
      accent: "#c48a1c",
      width: "third",
      tall: false,
      kind: { type: "notes", text: "" },
    },
  ],
};
