import { mockIPC } from "@tauri-apps/api/mocks";
import { createMockTickets } from "./mockTickets";
import { normaliseHex } from "../ui/colour";
import {
  events,
  TEMPO_DAILY_TARGET_DEFAULT,
  type CachedTicket,
  type ColourSource,
  type CommandError,
  type Connection,
  type Dashboard,
  type NotificationCounts,
  type NotificationPermission,
  type NotificationRecord,
  type NotificationSettings,
  type PanelFilter,
  type PanelRow,
  type PanelRows,
  type Space,
  type SpaceLogo,
  type SpaceSummary,
  type Status,
  type TempoConnection,
  type TempoDay,
  type TempoEntry,
  type TempoWeek,
  type Ticket,
  type UserRef,
} from "../bindings";
import { createMockAi } from "./mockAi";
import { getMockTicket, handleTicketCommand } from "./mockTicketActions";
import {
  mockAllSpaceTickets,
  mockSpaceIssueTypes,
  mockSpaceStatuses,
  mockSpaceTickets,
} from "./mockSpaceTickets";
import {
  createMockTempoLog,
  mockSpaceColour,
  tempoLoggedToday,
} from "./mockTempoLog";
import { createMockQuickActions } from "./mockQuickActions";
import { createMockIntegrations } from "./mockIntegrations";
import { createMockActivity } from "./mockActivity";
import { defaultNotificationSettings } from "../notifications/model";
import { mockMediaDataUrl } from "./mockMedia";
import { mockSearchJump, mockSearchJumpRemote, type MockJumpSeed } from "./mockJump";

const UI_STORAGE_KEY = "quay.mock.ui";
const DASHBOARDS_STORAGE_KEY = "quay.mock.dashboards";

const WORST_SPACE_NAME = "Brightwell Foods International Holding (EMEA) Region Ltd";
const WORST_CLIENT_NAME = "Featherstonehaugh-Wintersmith & Partners Ltd.";
const WORST_TITLE_250 = (
  "URGENT Halden Logistics pallet scanner rollout blocked by freight vendor manifest " +
  "awaiting depot confirmation and revised delivery window ".repeat(4)
).slice(0, 250);
const WORST_TITLE_90 = "URGENT" + "X".repeat(84);
const WORST_TITLE_250_PLAIN = (
  "Halden Logistics pallet scanner rollout blocked by freight vendor manifest " +
  "awaiting depot confirmation and revised delivery window ".repeat(4)
).slice(0, 250);
const WORST_TITLE_90_PLAIN = "HAL-" + "9".repeat(86);

const DEFAULT_CONNECTION: Connection = {
  site: "https://halden.atlassian.net/",
  email: "sam.okafor@halden.example",
  accountId: "5b10a2844c20165700ede21g",
  displayName: "Sam Okafor",
  timeZone: "Europe/London",
};

const ME: UserRef = {
  accountId: DEFAULT_CONNECTION.accountId,
  displayName: DEFAULT_CONNECTION.displayName,
  kind: "atlassian",
  email: DEFAULT_CONNECTION.email,
  avatarUrl: null,
};

const COLLEAGUE: UserRef = {
  accountId: "5b10a2844c20165700ede22p",
  displayName: "Priya Nandakumar",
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

type SpaceSeed = {
  key: string;
  name: string;
  colour: string;
  count: number | null;
  /** Extracted logo colour, or null when the logo has no usable colour. */
  logoColour?: string | null;
  /** Fallback when there is no logo colour. Defaults to `colour`. */
  automatic?: string;
  /** A custom override that starts applied. */
  override?: string;
  avatarUrl?: string | null;
};

// Service Management projects have service desk ids; INT is a software project.
const SERVICE_DESK_IDS: Record<string, string> = { HAL: "1", BRT: "2", OKA: "3", MFC: "4" };

const SPACE_SEEDS: SpaceSeed[] = [
  { key: "HAL", name: "Halden Logistics", colour: "#e4572e", count: 3, logoColour: "#e4572e" },
  { key: "BRT", name: "Brightwell Foods", colour: "#2e7dbd", count: 7, logoColour: "#2e7dbd" },
  { key: "OKA", name: "Okapi Studio", colour: "#5f8a2a", count: 0, logoColour: "#5f8a2a" },
  {
    key: "MFC",
    name: "Marlow & Finch",
    colour: "#b23a6f",
    count: 2,
    logoColour: null,
    automatic: "#8a6d3b",
    override: "#b23a6f",
    avatarUrl: "https://halden.atlassian.net/avatar/project/MFC?s=48",
  },
  { key: "INT", name: "Internal", colour: "#6b7480", count: null, logoColour: null, avatarUrl: null },
];

// Only shown with ?content=worst: a busy account with 40 Spaces, a dozen of
// them archived and named "(Inactive) ...", to exercise Settings › Spaces.
const WORST_EXTRA_SPACE_SEEDS: SpaceSeed[] = [
  { key: "ARD", name: "Alder & Finch", colour: "#2e7dbd", count: 4 },
  { key: "BLY", name: "Blyth Harbour", colour: "#0f7c86", count: 1 },
  { key: "CRW", name: "Crowmoor Estates", colour: "#9a6a00", count: 0 },
  { key: "DUN", name: "Dunmore Utilities", colour: "#5d7a1f", count: 6 },
  { key: "ELM", name: "Elmsworth Care", colour: "#b23a6f", count: 2 },
  { key: "FEN", name: "Fenwick Retail", colour: "#e4572e", count: null },
  { key: "GOR", name: "Gorseway Travel", colour: "#2b59c3", count: 9 },
  { key: "HRW", name: "Harrowgate Media", colour: "#7a3f8f", count: 3 },
  { key: "ILK", name: "Ilkley Printworks", colour: "#6b4b3e", count: 0 },
  { key: "JUN", name: "Juniper Health", colour: "#5f8a2a", count: 5 },
  { key: "KEL", name: "Kelsall Marine", colour: "#0f7c86", count: 1 },
  { key: "LAR", name: "Larkspur Schools", colour: "#c2410c", count: 0 },
  { key: "MND", name: "Manderley Foods", colour: "#6b7480", count: 8 },
  { key: "NOR", name: "Northbeck Rail", colour: "#2e7dbd", count: 2 },
  { key: "OAK", name: "Oakhurst Energy", colour: "#e4572e", count: 4 },
  { key: "PEN", name: "Penrose Legal", colour: "#4a525b", count: null },
  { key: "QUA", name: "Quarry Lane Logistics", colour: "#9a6a00", count: 1 },
  { key: "ROS", name: "Rossendale Textiles", colour: "#b23a6f", count: 0 },
  { key: "SAL", name: "Saltmarsh Ports", colour: "#0f7c86", count: 3 },
  { key: "TAM", name: "Tamar Valley Co-op", colour: "#2b59c3", count: 7 },
  { key: "ULV", name: "Ulverston Builders", colour: "#5d7a1f", count: 2 },
  { key: "VEN", name: "Vennor Analytics", colour: "#7a3f8f", count: 6 },
  { key: "WYN", name: "Wynstay Hotels", colour: "#c2410c", count: 1 },
  { key: "INB", name: "(Inactive) Bramblewood Trust", colour: "#6b7480", count: 0 },
  { key: "INC", name: "(Inactive) Coldharbour Freight", colour: "#4a525b", count: 0 },
  { key: "IND", name: "(Inactive) Draycott Interiors", colour: "#7a3f8f", count: 0 },
  { key: "INE", name: "(Inactive) Eastgate Dental", colour: "#0f7c86", count: 0 },
  { key: "INF", name: "(Inactive) Fairhaven Tours", colour: "#9a6a00", count: null },
  { key: "ING", name: "(Inactive) Gildersome Glass", colour: "#5d7a1f", count: 0 },
  { key: "INH", name: "(Inactive) Hartshead Legal", colour: "#4a525b", count: 0 },
  { key: "INI", name: "(Inactive) Ingleby Motors", colour: "#2e7dbd", count: 0 },
  { key: "INJ", name: "(Inactive) Jepson & Dale", colour: "#b23a6f", count: null },
  { key: "INK", name: "(Inactive) Kirkstall Kitchens", colour: "#c2410c", count: 0 },
  { key: "INL", name: "(Inactive) Lowther Leisure", colour: "#6b4b3e", count: 0 },
  { key: "INM", name: "(Inactive) Mossley Print", colour: "#6b7480", count: 0 },
];

const OPEN: Status = { id: "1", name: "Open", category: "toDo" };
const IN_PROGRESS: Status = { id: "2", name: "In progress", category: "inProgress" };
const WAITING: Status = { id: "3", name: "Waiting for client", category: "inProgress" };
const WORST_STATUS: Status = {
  id: "9",
  name: "Waiting for third-party vendor response",
  category: "inProgress",
};

type PanelKindName = "client" | "unassigned" | "waiting" | "other";

function asRecord(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function platformName(): "macos" | "linux" | "other" {
  const ua = typeof navigator === "undefined" ? "" : `${navigator.platform} ${navigator.userAgent}`;
  if (/mac/i.test(ua)) return "macos";
  if (/linux/i.test(ua)) return "linux";
  return "other";
}

// Title bar style: saved for the next start; the running window keeps the
// style it started with, as in the app.
const mockTitleBar = {
  saved: "system" as "system" | "combined",
};

function titleBarInfo() {
  return {
    supported: platformName() === "linux",
    saved: mockTitleBar.saved,
    active: "system" as const,
    insetLeft: 0,
    insetRight: 0,
  };
}

function normaliseSite(site: string): string {
  try {
    const url = new URL(site.includes("://") ? site : `https://${site}`);
    return `${url.protocol}//${url.host}/`;
  } catch {
    return site;
  }
}

type MockSpaceState = {
  summary: SpaceSummary;
  automatic: string;
  logoColour: string | null;
  override: string | null;
};

function applySpaceState(state: MockSpaceState): void {
  const colour = state.override ?? state.logoColour ?? state.automatic;
  const source: ColourSource = state.override
    ? "custom"
    : state.logoColour
      ? "logo"
      : "automatic";
  state.summary.colour = colour;
  state.summary.source = source;
  state.summary.space.colour = colour;
}

function makeSpaceStates(worst: boolean): MockSpaceState[] {
  const seeds = worst ? [...SPACE_SEEDS, ...WORST_EXTRA_SPACE_SEEDS] : SPACE_SEEDS;
  return seeds.map((seed, index) => {
    const name = worst && seed.key === "BRT" ? WORST_SPACE_NAME : seed.name;
    const count = worst && seed.key === "BRT" ? 1284 : seed.count;
    const logoColour = seed.logoColour === undefined ? seed.colour : seed.logoColour;
    const automatic = seed.automatic ?? seed.colour;
    const space: Space = {
      id: `space-${index + 1}`,
      key: seed.key,
      name,
      avatarUrl:
        seed.avatarUrl === undefined
          ? logoColour === null
            ? null
            : `https://halden.atlassian.net/avatar/project/${seed.key}?s=48`
          : seed.avatarUrl,
      colour: seed.colour,
      serviceDeskId: SERVICE_DESK_IDS[seed.key] ?? null,
    };
    const state: MockSpaceState = {
      summary: { space, colour: seed.colour, source: "logo", count },
      automatic,
      logoColour,
      override: seed.override ?? null,
    };
    applySpaceState(state);
    return state;
  });
}

function makeSpaces(worst: boolean): SpaceSummary[] {
  return makeSpaceStates(worst).map((state) => state.summary);
}

const SPACE_LOGO_ART: Record<string, string> = {
  HAL: '<rect width="48" height="48" fill="#ffffff"/><path d="M8 34h32v6H8zM13 22h7v12h-7zM21 14h7v20h-7zM29 25h7v9h-7z" fill="#e4572e"/>',
  BRT: '<rect width="48" height="48" fill="#ffffff"/><circle cx="24" cy="24" r="16" fill="#2e7dbd"/><path d="M14 24c6-9 14-9 20 0-6 9-14 9-20 0z" fill="#ffffff"/><circle cx="24" cy="24" r="4" fill="#2e7dbd"/>',
  OKA: '<rect width="48" height="48" fill="#ffffff"/><rect x="9" y="9" width="30" height="30" rx="5" fill="#5f8a2a"/><path d="M16 24l5 5 11-12" fill="none" stroke="#ffffff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>',
  MFC: '<rect width="48" height="48" fill="#ffffff"/><path d="M8 8h32v32H8z" fill="#111111"/><path d="M8 24h16V8h16v16H24v16H8z" fill="#ffffff"/>',
};

function spaceLogoDataUrl(key: string, colour: string): string {
  let art = SPACE_LOGO_ART[key];
  if (!art) {
    const seed = [...key].reduce((total, character) => total + character.charCodeAt(0), 0);
    const cx = 17 + (seed % 14);
    const cy = 17 + ((seed >> 2) % 14);
    art =
      `<rect width="48" height="48" fill="#ffffff"/>` +
      `<rect x="8" y="8" width="32" height="32" rx="7" fill="${colour}"/>` +
      `<circle cx="${cx}" cy="${cy}" r="7" fill="#ffffff"/>` +
      `<path d="M12 36h24" stroke="#ffffff" stroke-width="3" stroke-linecap="round"/>`;
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48">${art}</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function clientUser(index: number, worst: boolean): UserRef {
  const name = worst && index === 0 ? WORST_CLIENT_NAME : CLIENT_NAMES[index % CLIENT_NAMES.length] ?? "Client";
  return {
    accountId: `client-${index + 1}`,
    displayName: name,
    kind: "customer",
    email: null,
    avatarUrl: null,
  };
}

function panelKind(filter: PanelFilter | undefined): PanelKindName {
  const conditions = filter?.conditions ?? [];
  if (conditions.some((c) => c.kind === "quietFor")) return "waiting";
  if (conditions.some((c) => c.kind === "assignee" && c.is === "unassigned")) return "unassigned";
  if (conditions.some((c) => c.kind === "lastPublicReply" && c.from === "client")) return "client";
  return "other";
}

function jqlFor(kind: PanelKindName): string {
  switch (kind) {
    case "waiting":
      return "assignee = currentUser() AND statusCategory != Done AND updated >= -60d ORDER BY updated ASC";
    case "unassigned":
      return "assignee IS EMPTY AND statusCategory != Done AND updated >= -7d ORDER BY updated DESC";
    case "client":
      return "statusCategory != Done AND updated >= -14d ORDER BY updated DESC";
    default:
      return "updated >= -14d ORDER BY updated DESC";
  }
}

const CLIENT_TITLES = [
  "URGENT Halden go-live checklist for scanner rollout",
  "URGENT Brightwell weekly stock sync failing on Thursdays",
  "Marlow & Finch refund export missing August batch",
  "Okapi Studio contractor access awaiting sign-off",
  "Halden Logistics pallet manifest upload stuck at depot",
  "Brightwell Foods label printer offline on line two",
  "Internal portal migration reminder for the support rota",
  "Okapi Studio invoice template not loading in the portal",
];

const UNASSIGNED_TITLES = [
  "New starter access request for Brightwell Foods",
  "Scanner replacement for Halden Logistics depot",
  "Okapi Studio onboarding checklist",
  "Refund portal question from Marlow & Finch",
];

const WAITING_TITLES = [
  "Waiting on Halden Logistics for delivery sign-off",
  "Waiting on Brightwell Foods for purchase order",
  "Waiting on Okapi Studio for brand assets",
  "Waiting on Marlow & Finch for refund bank details",
];

function buildRows(
  kind: PanelKindName,
  worst: boolean,
  now: number,
  currentSpaces?: SpaceSummary[],
): PanelRow[] {
  const spaces = currentSpaces ?? makeSpaces(worst);
  const byKey = new Map(spaces.map((summary) => [summary.space.key, summary]));
  const cycle = ["HAL", "BRT", "MFC", "OKA", "INT"];

  const row = (
    index: number,
    prefix: string,
    summary: string,
    extra: {
      status: Status;
      assignee: UserRef | null;
      reporter: UserRef | null;
      lastReply: { author: UserRef; party: "client" | "team"; at: number } | null;
      prioritised: boolean;
      updatedAgo: number;
      createdAgo: number;
    },
  ): PanelRow => {
    const key = cycle[index % cycle.length] ?? "HAL";
    const summarySpace = byKey.get(key);
    const code = summarySpace?.space.key ?? "HAL";
    return {
      id: `${prefix}-${100 + index}`,
      key: `${code}-${100 + index}`,
      summary,
      spaceKey: code,
      spaceName: summarySpace?.space.name ?? code,
      colour: summarySpace?.colour ?? "#6b7480",
      status: extra.status,
      assignee: extra.assignee,
      reporter: extra.reporter,
      lastReply: extra.lastReply,
      created: now - extra.createdAgo,
      updated: now - extra.updatedAgo,
      prioritised: extra.prioritised,
    };
  };

  if (kind === "waiting") {
    return WAITING_TITLES.map((title, index) =>
      row(index, "WAIT", title, {
        status: WAITING,
        assignee: index % 2 === 0 ? ME : COLLEAGUE,
        reporter: clientUser(index, worst),
        lastReply: {
          author: index % 2 === 0 ? COLLEAGUE : ME,
          party: "team",
          at: now - (4 + index) * 86_400_000,
        },
        prioritised: false,
        updatedAgo: (5 + index) * 86_400_000,
        createdAgo: (12 + index) * 86_400_000,
      }),
    );
  }

  if (kind === "unassigned") {
    return UNASSIGNED_TITLES.map((title, index) => {
      const summary = worst && index === 0 ? WORST_TITLE_250_PLAIN : worst && index === 1 ? WORST_TITLE_90_PLAIN : title;
      return row(index, "NEW", summary, {
        status: index === 2 ? IN_PROGRESS : OPEN,
        assignee: null,
        reporter: clientUser(index + 2, worst),
        lastReply: null,
        prioritised: false,
        updatedAgo: (index + 1) * 3_600_000,
        createdAgo: (index + 1) * 7_200_000,
      });
    });
  }

  if (kind === "client") {
    return CLIENT_TITLES.map((title, index) => {
      const prioritised = index < 2;
      const summary =
        worst && index === 0
          ? WORST_TITLE_250
          : worst && index === 1
            ? WORST_TITLE_90
            : title;
      const status = worst && index === 2 ? WORST_STATUS : index === 2 ? WAITING : index % 3 === 0 ? IN_PROGRESS : OPEN;
      const customer = clientUser(worst ? index : index + 4, worst);
      return row(index, "REP", summary, {
        status,
        assignee: index % 2 === 0 ? ME : COLLEAGUE,
        reporter: customer,
        lastReply: { author: customer, party: "client", at: now - (index + 1) * 3_600_000 },
        prioritised,
        updatedAgo: (index + 1) * 2_700_000,
        createdAgo: (index + 3) * 86_400_000,
      });
    });
  }

  return [];
}

function buildPanelRows(
  filter: PanelFilter | undefined,
  limit: number,
  worst: boolean,
  currentSpaces?: SpaceSummary[],
): PanelRows {
  const now = Date.now();
  const kind = panelKind(filter);
  if (kind === "waiting" && worst) return { rows: [], total: 0, syncedAt: now };
  const rows = buildRows(kind, worst, now, currentSpaces);
  const max = Number.isFinite(limit) && limit >= 0 ? limit : 50;
  return { rows: rows.slice(0, max), total: rows.length, syncedAt: now };
}

function starterDashboard(): Dashboard {
  return {
    id: "support",
    name: "Support desk",
    icon: "grid",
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
}

function loadUi(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(UI_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "string") out[key] = value;
      }
      return out;
    }
  } catch {
    // Ignore unreadable local storage and start with empty preferences.
  }
  return {};
}

function saveUi(ui: Record<string, string>): void {
  try {
    window.localStorage.setItem(UI_STORAGE_KEY, JSON.stringify(ui));
  } catch {
    // Ignore storage failures in the browser mock.
  }
}

function loadMockDashboards(): Dashboard[] | null {
  try {
    const raw = window.localStorage.getItem(DASHBOARDS_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Dashboard[]) : null;
  } catch {
    return null;
  }
}

function saveMockDashboards(list: Dashboard[]): void {
  try {
    window.localStorage.setItem(DASHBOARDS_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // Ignore storage failures in the browser mock.
  }
}

const TEMPO_BASE_URL = "https://api.tempo.io/4";
const TEMPO_TOKEN = "mock-tempo-token";

type TodayEntrySeed = { key: string; summary: string; startMin: number; durationMin: number };

const TODAY_ENTRY_SEEDS: TodayEntrySeed[] = [
  { key: "HAL-479", summary: "Driver app route cache", startMin: 8 * 60 + 30, durationMin: 105 },
  { key: "INT-12", summary: "Daily standup", startMin: 10 * 60 + 30, durationMin: 30 },
  { key: "BRT-1039", summary: "Invoice PDF footer", startMin: 11 * 60, durationMin: 100 },
  { key: "OKA-74", summary: "Webhook retry backoff", startMin: 13 * 60 + 15, durationMin: 55 },
  { key: "MFC-214", summary: "Gift card refund balance", startMin: 14 * 60 + 10, durationMin: 55 },
];

const WORST_DURATIONS = [55, 50, 45, 50, 45, 50, 45, 50, 45, 50, 45, 50, 45, 40];
const WORST_STEPS = [0, 20, 45, 70, 95, 120, 145, 170, 195, 220, 245, 270, 295, 320];
const TEMPO_KEYS = ["HAL-479", "BRT-1039", "MFC-214", "OKA-74", "INT-12"];
const WORST_SUMMARY = (
  "Investigate intermittent pallet scanner sync failures across the Leeds depot after firmware upgrade, " +
  "including mixed refrigerated and ambient pallets with revised delivery windows and vendor confirmations. "
).repeat(2);
const WORST_DESCRIPTION =
  "Traced the scanner retry queue across the depot network, compared the failed manifest uploads with the vendor handover notes and wrote up the findings for the morning standup.";

const CACHED_TICKETS: { key: string; summary: string }[] = [
  { key: "HAL-479", summary: "Driver app route cache" },
  { key: "INT-12", summary: "Daily standup" },
  { key: "BRT-1039", summary: "Invoice PDF footer" },
  { key: "OKA-74", summary: "Webhook retry backoff" },
  { key: "MFC-214", summary: "Gift card refund balance" },
  { key: "HAL-482", summary: "Pallet scanner sync failing" },
  { key: "HAL-100", summary: "Scanner sync logs" },
  { key: "BRT-1043", summary: "Recipe import drops allergen fields" },
  { key: "MFC-219", summary: "Checkout 502" },
  { key: "INT-9", summary: "Expenses" },
  { key: "HAL-1", summary: "Pallet manifest upload stuck at depot" },
  { key: "HAL-12", summary: "Archive old delivery photos after 90 days" },
  { key: "BRT-1", summary: "Weekly stock sync failing on Thursdays" },
];

const LONG_DESCRIPTION =
  "Reproduced the midnight route cache issue on depot tablets, traced the stale manifest cache across all Leeds depots, compared timestamps with the overnight sync log and wrote up the findings for the night shift handover so the morning team can pick it up without repeating the same checks";

type DayEntrySeed = {
  key: string;
  startMin: number;
  durationMin: number;
  description: string;
};

const DAY_PATTERNS: DayEntrySeed[][] = [
  [
    {
      key: "HAL-479",
      startMin: 8 * 60 + 30,
      durationMin: 105,
      description: LONG_DESCRIPTION,
    },
    { key: "INT-12", startMin: 10 * 60 + 30, durationMin: 30, description: "Daily standup" },
    {
      key: "BRT-1039",
      startMin: 11 * 60,
      durationMin: 100,
      description: "Fixed invoice PDF footer overlap",
    },
    {
      key: "OKA-74",
      startMin: 13 * 60 + 15,
      durationMin: 55,
      description: "Webhook retry backoff",
    },
    {
      key: "MFC-214",
      startMin: 14 * 60 + 10,
      durationMin: 65,
      description: "Gift card refund balance",
    },
    { key: "INT-9", startMin: 15 * 60 + 30, durationMin: 90, description: "Expenses and receipts" },
  ],
  [
    {
      key: "HAL-479",
      startMin: 8 * 60 + 30,
      durationMin: 90,
      description: "Driver app route cache retest",
    },
    { key: "INT-12", startMin: 10 * 60 + 30, durationMin: 30, description: "Daily standup" },
    {
      key: "BRT-1043",
      startMin: 10 * 60 + 45,
      durationMin: 45,
      description: "Recipe import drops allergen fields",
    },
    {
      key: "OKA-74",
      startMin: 13 * 60,
      durationMin: 90,
      description: "Webhook retry backoff pairing",
    },
    {
      key: "MFC-214",
      startMin: 14 * 60 + 30,
      durationMin: 105,
      description: "Gift card refund balance checks",
    },
    { key: "INT-9", startMin: 16 * 60 + 15, durationMin: 75, description: "Expense claims" },
  ],
  [
    {
      key: "HAL-100",
      startMin: 8 * 60 + 30,
      durationMin: 75,
      description: "Checked the scanner sync logs",
    },
    { key: "MFC-219", startMin: 10 * 60, durationMin: 5, description: "Checked checkout 502 alert" },
    {
      key: "BRT-1039",
      startMin: 10 * 60 + 15,
      durationMin: 105,
      description: "Invoice footer overlap retest",
    },
    {
      key: "OKA-74",
      startMin: 13 * 60,
      durationMin: 120,
      description: "Webhook retry backoff and queue timing",
    },
    {
      key: "HAL-479",
      startMin: 15 * 60,
      durationMin: 90,
      description: "Route cache follow-up",
    },
  ],
  [
    {
      key: "HAL-1",
      startMin: 8 * 60 + 30,
      durationMin: 120,
      description: "Pallet manifest upload checks",
    },
    { key: "INT-12", startMin: 10 * 60 + 45, durationMin: 30, description: "Daily standup" },
    {
      key: "BRT-1",
      startMin: 11 * 60 + 15,
      durationMin: 105,
      description: "Weekly stock sync investigation",
    },
    {
      key: "MFC-214",
      startMin: 13 * 60 + 15,
      durationMin: 60,
      description: "Refund balance checks",
    },
    { key: "HAL-482", startMin: 14 * 60 + 15, durationMin: 30, description: "Scanner sync call" },
    { key: "OKA-74", startMin: 14 * 60 + 45, durationMin: 105, description: "Webhook backoff retest" },
  ],
  [
    {
      key: "HAL-479",
      startMin: 8 * 60 + 30,
      durationMin: 100,
      description: "Driver app route cache review",
    },
    { key: "INT-12", startMin: 10 * 60 + 15, durationMin: 30, description: "Daily standup" },
    {
      key: "BRT-1039",
      startMin: 10 * 60 + 45,
      durationMin: 90,
      description: "Invoice footer overlap verification",
    },
    { key: "OKA-74", startMin: 13 * 60, durationMin: 60, description: "Webhook retry follow-up" },
    {
      key: "MFC-214",
      startMin: 14 * 60,
      durationMin: 120,
      description: "Gift card refund balance testing",
    },
    { key: "INT-9", startMin: 16 * 60, durationMin: 15, description: "Expenses" },
  ],
];

const SUMMARY_BY_KEY = new Map(CACHED_TICKETS.map((ticket) => [ticket.key, ticket.summary]));

function tempoDateString(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function parseTempoDate(value: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return new Date();
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return new Date(year, month - 1, day);
}

function tempoWallClock(date: Date, minutesOfDay: number): number {
  return Date.UTC(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
    Math.floor(minutesOfDay / 60),
    minutesOfDay % 60,
  );
}

function makeTempoEntry(
  date: Date,
  dateStr: string,
  id: string,
  key: string,
  summary: string,
  startMin: number,
  durationMin: number,
  description: string,
): TempoEntry {
  const prefix = key.split("-")[0] ?? null;
  return {
    tempoId: `mock-tempo-${dateStr}-${id}`,
    issueId: `issue-${key.toLowerCase()}`,
    issueKey: key,
    issueSummary: summary,
    spaceKey: prefix,
    spaceColour: mockSpaceColour(key),
    started: tempoWallClock(date, startMin),
    durationSeconds: durationMin * 60,
    description,
  };
}

function todayEntries(date: Date, dateStr: string, worst: boolean): TempoEntry[] {
  if (worst) {
    return WORST_DURATIONS.map((durationMin, index) => {
      const key = TEMPO_KEYS[index % TEMPO_KEYS.length] ?? "HAL-479";
      const summary = `${WORST_SUMMARY}(${index + 1})`.slice(0, 250);
      return makeTempoEntry(
        date,
        dateStr,
        `w${index + 1}`,
        key,
        summary,
        8 * 60 + 30 + (WORST_STEPS[index] ?? index * 25),
        durationMin,
        WORST_DESCRIPTION,
      );
    });
  }
  return TODAY_ENTRY_SEEDS.map((seed, index) =>
    makeTempoEntry(
      date,
      dateStr,
      String(index + 1),
      seed.key,
      seed.summary,
      seed.startMin,
      seed.durationMin,
      seed.summary,
    ),
  );
}

function pastDayEntries(date: Date, dateStr: string, index: number, worst: boolean): TempoEntry[] {
  const pattern = DAY_PATTERNS[index] ?? [];
  return pattern.map((seed, slot) => {
    const summary = worst
      ? `${WORST_SUMMARY}(${slot + 1})`.slice(0, 250)
      : (SUMMARY_BY_KEY.get(seed.key) ?? seed.description);
    return makeTempoEntry(
      date,
      dateStr,
      `${slot + 1}`,
      seed.key,
      summary,
      seed.startMin,
      seed.durationMin,
      worst ? WORST_DESCRIPTION : seed.description,
    );
  });
}

function buildTempoWeek(dateParam: string, worst: boolean, dailyTarget: number): TempoWeek {
  const base = parseTempoDate(dateParam);
  const mondayOffset = (base.getDay() + 6) % 7;
  const monday = new Date(base.getFullYear(), base.getMonth(), base.getDate() - mondayOffset);
  const realToday = new Date();
  const todayStr = tempoDateString(realToday);
  const todayStart = new Date(
    realToday.getFullYear(),
    realToday.getMonth(),
    realToday.getDate(),
  ).getTime();
  const currentMonday = new Date(
    realToday.getFullYear(),
    realToday.getMonth(),
    realToday.getDate() - ((realToday.getDay() + 6) % 7),
  ).getTime();
  const days: TempoDay[] = [];
  for (let index = 0; index < 7; index += 1) {
    const date = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + index);
    const dateStr = tempoDateString(date);
    const isWeekday = index < 5;
    const targetSeconds = isWeekday ? dailyTarget : 0;
    let entries: TempoEntry[] = [];
    if (dateStr === todayStr) {
      entries = todayEntries(date, dateStr, worst);
    } else if (isWeekday && date.getTime() < todayStart) {
      entries = pastDayEntries(date, dateStr, index, worst);
    } else if (
      index === 5 &&
      date.getTime() < currentMonday &&
      date.getTime() < todayStart
    ) {
      // A Saturday entry on older weeks shows the weekend day in the strip.
      entries = [
        makeTempoEntry(
          date,
          dateStr,
          "weekend",
          "HAL-479",
          SUMMARY_BY_KEY.get("HAL-479") ?? "Driver app route cache",
          10 * 60,
          45,
          worst ? WORST_DESCRIPTION : "Weekend release check",
        ),
      ];
    }
    const merged = [...entries, ...tempoLoggedToday(dateStr)].sort(
      (a, b) => a.started - b.started || a.tempoId.localeCompare(b.tempoId),
    );
    days.push({
      date: dateStr,
      loggedSeconds: merged.reduce((sum, entry) => sum + entry.durationSeconds, 0),
      targetSeconds,
      entries: merged,
    });
  }
  return {
    days,
    loggedSeconds: days.reduce((sum, day) => sum + day.loggedSeconds, 0),
    targetSeconds: days.reduce((sum, day) => sum + day.targetSeconds, 0),
  };
}

function cachedTicketsFor(
  query: string,
  limit: number,
  spaces: SpaceSummary[],
): CachedTicket[] {
  const needle = query.trim().toLowerCase();
  const max = Math.min(50, Math.max(1, Number.isFinite(limit) ? Math.trunc(limit) : 8));
  const out: CachedTicket[] = [];
  for (const ticket of CACHED_TICKETS) {
    if (
      needle !== "" &&
      !ticket.key.toLowerCase().includes(needle) &&
      !ticket.summary.toLowerCase().includes(needle)
    ) {
      continue;
    }
    const prefix = ticket.key.split("-")[0] ?? "";
    const space = spaces.find((summary) => summary.space.key === prefix);
    out.push({
      key: ticket.key,
      summary: ticket.summary,
      spaceKey: prefix,
      spaceColour: space?.colour ?? mockSpaceColour(ticket.key),
    });
    if (out.length >= max) break;
  }
  return out;
}

function emitWorklogsChanged(): void {
  void events.cacheChanged
    .emit({ keys: [], queries: [], spaces: false, worklogs: true })
    .catch(() => {});
}

export function installMockBackend(): void {
  const params = new URLSearchParams(window.location.search);
  const worst = params.get("content") === "worst";
  // `?slow=1500` holds the Space list's first page, dashboard panel rows and
  // tickets back (tickets also skip the cache), to preview loading states.
  const slowMs = Math.min(10_000, Math.max(0, Number(params.get("slow")) || 0));
  // `?cold=1`: tickets sync hasn't reached, so no comments are cached until
  // the ticket's first full fetch. `?cold=3000` also holds that fetch 3s.
  const coldMs = Math.min(10_000, Math.max(0, Number(params.get("cold")) || 0));
  const coldComments = coldMs > 0;
  const fetchedTickets = new Set<string>();
  let connection: Connection | null = params.get("connect") === "1" ? null : copy(DEFAULT_CONNECTION);
  let dashboards: Dashboard[] = loadMockDashboards() ?? [starterDashboard()];
  let exportedDashboard: Dashboard | null = null;
  if (params.get("panel") === "tasks") {
    const first = dashboards[0];
    if (first) {
      first.panels.push({
        id: "tasks",
        title: "Tasks",
        accent: "#1d6b57",
        width: "third",
        tall: false,
        kind: { type: "tasks", listId: null },
      });
    }
  }
  const spaceStates = makeSpaceStates(worst);
  const spaces = spaceStates.map((state) => state.summary);
  // Local jump cache: dashboard-panel tickets (the issues table) plus the
  // Tempo cached tickets. Seen Space-list rows are added as lists return them.
  const jumpCacheSeeds = (): MockJumpSeed[] => {
    const seeds: MockJumpSeed[] = CACHED_TICKETS.map((ticket) => ({
      key: ticket.key,
      summary: ticket.summary,
    }));
    const now = Date.now();
    for (const kind of ["client", "unassigned", "waiting"] as const) {
      for (const row of buildRows(kind, worst, now, spaces)) {
        seeds.push({
          key: row.key,
          summary: row.summary,
          status: row.status,
          spaceKey: row.spaceKey,
          updated: row.updated,
        });
      }
    }
    return seeds;
  };
  const jumpAllSpaceSeeds = (): MockJumpSeed[] =>
    mockAllSpaceTickets(spaces, worst).map((row) => ({
      key: row.key,
      summary: row.summary,
      status: row.status,
      spaceKey: row.key.split("-")[0] ?? "",
      updated: row.updated,
    }));
  const seenJumpTickets = new Map<string, MockJumpSeed>();
  const recordJumpSeen = (
    rows: { key: string; summary: string; status: Status; updated?: number }[],
  ) => {
    rows.forEach((row, index) => {
      const key = row.key.toUpperCase();
      seenJumpTickets.set(key, {
        key,
        summary: row.summary,
        status: row.status,
        spaceKey: key.split("-")[0] ?? "",
        updated: row.updated ?? Date.now() - index * 60_000,
      });
    });
  };
  const ui = loadUi();
  const notifMode = params.get("notif");
  let notificationPermission: NotificationPermission =
    notifMode === "denied"
      ? "denied"
      : notifMode === "unsupported"
        ? "unsupported"
        : notifMode === "notdetermined"
          ? "notDetermined"
          : "authorized";
  let notificationSettings: NotificationSettings = defaultNotificationSettings();
  const mutedToday = 14;
  let nextNotificationId = 1;
  const seedNow = Date.now();
  const makeNotification = (
    seed: Pick<NotificationRecord, "event" | "ticketKey" | "ticketSummary" | "spaceKey" | "actorName" | "text" | "created"> & {
      read?: boolean;
      body?: string | null;
    },
  ): NotificationRecord => ({
    id: nextNotificationId++,
    event: seed.event,
    ticketKey: seed.ticketKey,
    ticketSummary: seed.ticketSummary,
    spaceKey: seed.spaceKey,
    actorAccountId: null,
    actorName: seed.actorName,
    actorAvatarUrl: null,
    text: seed.text,
    body: seed.body ?? null,
    created: seed.created,
    read: seed.read ?? false,
    delivered: true,
    sound: false,
    mutedReason: null,
  });
  const notifications: NotificationRecord[] = [
    makeNotification({
      event: "clientReplied",
      ticketKey: "HAL-482",
      ticketSummary: "URGENT: Pallet scanner sync failing at Leeds depot",
      spaceKey: "HAL",
      actorName: "Mark Ellis",
      text: "replied",
      created: seedNow - 6 * 60_000,
    }),
    makeNotification({
      event: "clientReplied",
      ticketKey: "MFC-219",
      ticketSummary: "URGENT: Checkout returns 502 for EU customers",
      spaceKey: "MFC",
      actorName: "Sophie Marlow",
      text: "replied",
      created: seedNow - 19 * 60_000,
    }),
    makeNotification({
      event: "colleagueReplied",
      ticketKey: "BRT-1043",
      ticketSummary: "Recipe import drops allergen fields on save",
      spaceKey: "BRT",
      actorName: "Priya Nandakumar",
      text: "replied",
      created: seedNow - 24 * 60_000,
    }),
  ];
  if (worst) {
    notifications.unshift(
      makeNotification({
        event: "clientReplied",
        ticketKey: "BRT-10482",
        ticketSummary: WORST_TITLE_250,
        spaceKey: "BRT",
        actorName: "Maximiliana Featherstonehaugh-Worthington",
        text: "replied",
        created: seedNow - 60_000,
      }),
    );
    for (let index = 0; index < 120; index += 1) {
      notifications.push(
        makeNotification({
          event: index % 3 === 0 ? "mentioned" : "clientReplied",
          ticketKey: `HAL-${99800 + index}`,
          ticketSummary: `${WORST_TITLE_250_PLAIN} (${index + 1})`,
          spaceKey: index % 2 === 0 ? "HAL" : "BRT",
          actorName: "Maximiliana Featherstonehaugh-Worthington",
          text: index % 3 === 0 ? "mentioned you" : "replied",
          created: seedNow - (index + 2) * 60_000,
          read: false,
        }),
      );
    }
  }
  const notificationCounts = (): NotificationCounts => ({
    unread: notifications.filter((record) => record.delivered && !record.read).length,
    mutedToday,
  });
  const emitNotificationCounts = () => {
    void events.notificationsChanged.emit(notificationCounts()).catch(() => {});
  };
  const emitNotificationSettings = () => {
    void events.notificationSettingsChanged
      .emit({ settings: copy(notificationSettings) })
      .catch(() => {});
  };
  const mockTickets = createMockTickets({
    worst,
    spaces,
    approversPicker: params.get("approvers") === "picker",
    rowFor: (key) =>
      (["client", "unassigned", "waiting"] as const)
        .map((kind) => buildRows(kind, worst, Date.now()).find((row) => row.key === key))
        .find((row) => row !== undefined),
  });
  let tempoDailyTarget: number = TEMPO_DAILY_TARGET_DEFAULT;
  let tempoAccount: TempoConnection | null =
    params.get("tempo") === "off"
      ? null
      : { baseUrl: TEMPO_BASE_URL, lastSynced: Date.now() - 3 * 60_000, lastError: null };
  const ticketSummary = (key: string): string => {
    const normalised = key.trim().toUpperCase();
    const cached = CACHED_TICKETS.find((ticket) => ticket.key === normalised);
    if (cached) return cached.summary;
    const row = (["client", "unassigned", "waiting"] as const)
      .map((kind) => buildRows(kind, worst, Date.now()).find((item) => item.key === normalised))
      .find((item) => item !== undefined);
    return row?.summary ?? `Support request ${normalised}`;
  };
  const mockTempoLog = createMockTempoLog({ summaryFor: ticketSummary });
  const mockAi = createMockAi({ worst, tokenStream: params.get("aistream") === "tokens" });
  const mockQuickActions = createMockQuickActions({
    spaces,
    worst,
    loadTicket: async (key) => {
      if (!key) return null;
      const existing = getMockTicket(key);
      if (existing) return existing;
      const built = await mockTickets("ticket", { key });
      return (built as Ticket | null) ?? null;
    },
  });
  const mockIntegrations = createMockIntegrations({ worst, params });
  const mockActivity = createMockActivity({
    params,
    worst,
    macos: platformName() === "macos",
    persist: true,
  });

  mockIPC(
    async (cmd, payload) => {
      const p = asRecord(payload);
      const ticketResult = handleTicketCommand(cmd, p);
      if (ticketResult !== undefined) return ticketResult;
      const tempoLogResult = mockTempoLog.handle(cmd, p, tempoAccount !== null);
      if (tempoLogResult !== undefined) return tempoLogResult;
      const aiResult = mockAi.handle(cmd, p);
      if (aiResult !== undefined) return aiResult;
      const quickActionResult = mockQuickActions.handle(cmd, p);
      if (quickActionResult !== undefined) return quickActionResult;
      const integrationResult = await mockIntegrations.handle(cmd, p);
      if (integrationResult !== undefined) return integrationResult;
      const activityResult = mockActivity.handle(cmd, p);
      if (activityResult !== undefined) return activityResult;
      switch (cmd) {
        case "app_info":
          return { version: "0.1.0", platform: platformName() };
        case "title_bar":
          return titleBarInfo();
        case "set_title_bar_style": {
          const style = p.style;
          if (style === "system" || style === "combined") mockTitleBar.saved = style;
          const info = titleBarInfo();
          void events.titleBar.emit(info).catch(() => {});
          return info;
        }
        case "title_bar_click":
        case "title_bar_scheme":
        case "restart_app":
          return null;
        case "tray_popover_ready": {
          void events.trayPopoverShown.emit({}).catch(() => {});
          return null;
        }
        case "connection":
          return connection ? copy(connection) : null;
        case "connect_jira": {
          await delay(600);
          const site = typeof p.site === "string" ? p.site.trim() : "";
          const email = typeof p.email === "string" ? p.email.trim() : "";
          const token = typeof p.token === "string" ? p.token.trim() : "";
          if (!site || !email || !token) {
            const error: CommandError = { kind: "invalid", message: "Site, email and token are all needed" };
            return Promise.reject(error);
          }
          if (token === "bad") {
            const error: CommandError = { kind: "auth", message: "Jira rejected the credentials" };
            return Promise.reject(error);
          }
          connection = {
            site: normaliseSite(site),
            email,
            accountId: DEFAULT_CONNECTION.accountId,
            displayName: DEFAULT_CONNECTION.displayName,
            timeZone: DEFAULT_CONNECTION.timeZone,
          };
          return copy(connection);
        }
        case "disconnect_jira":
          connection = null;
          return null;
        case "tempo_connection":
          return tempoAccount ? copy(tempoAccount) : null;
        case "connect_tempo": {
          await delay(400);
          const token = typeof p.token === "string" ? p.token.trim() : "";
          if (token !== TEMPO_TOKEN) {
            const error: CommandError = { kind: "auth", message: "Tempo rejected that token" };
            return Promise.reject(error);
          }
          tempoAccount = { baseUrl: TEMPO_BASE_URL, lastSynced: Date.now(), lastError: null };
          emitWorklogsChanged();
          return copy(tempoAccount);
        }
        case "disconnect_tempo":
          await delay(250);
          tempoAccount = null;
          emitWorklogsChanged();
          return null;
        case "tempo_week": {
          const date = typeof p.date === "string" ? p.date : tempoDateString(new Date());
          return buildTempoWeek(date, worst, tempoDailyTarget);
        }
        case "cached_tickets": {
          const query = typeof p.query === "string" ? p.query : "";
          const limit = typeof p.limit === "number" ? p.limit : 8;
          return cachedTicketsFor(query, limit, spaces);
        }
        case "search_jump":
          return mockSearchJump(
            p,
            spaces,
            jumpCacheSeeds(),
            Array.from(seenJumpTickets.values()),
          );
        case "search_jump_remote": {
          if (!connection) return [];
          const remoteDelay = slowMs > 0 ? slowMs : 650;
          await delay(remoteDelay);
          if (!connection) return [];
          const result = mockSearchJumpRemote(
            p,
            spaces,
            jumpCacheSeeds(),
            jumpAllSpaceSeeds(),
          );
          recordJumpSeen(result);
          return result;
        }
        case "tempo_daily_target":
          return tempoDailyTarget;
        case "set_tempo_daily_target": {
          const seconds =
            typeof p.seconds === "number" && Number.isFinite(p.seconds)
              ? p.seconds
              : TEMPO_DAILY_TARGET_DEFAULT;
          tempoDailyTarget = Math.max(0, Math.min(86_400, Math.round(seconds)));
          emitWorklogsChanged();
          return null;
        }
        case "sync_status":
          return { phase: "idle", lastSuccess: Date.now(), error: null };
        case "sync_now":
          return null;
        case "spaces":
          return copy(spaces);
        case "space_logos": {
          const logos: SpaceLogo[] = [];
          for (const state of spaceStates) {
            if (!state.summary.space.avatarUrl) continue;
            logos.push({
              key: state.summary.space.key,
              dataUrl: spaceLogoDataUrl(
                state.summary.space.key,
                state.logoColour ?? state.automatic,
              ),
            });
          }
          return copy(logos);
        }
        case "set_space_colour": {
          const key = typeof p.spaceKey === "string" ? p.spaceKey.trim().toUpperCase() : "";
          const colour = normaliseHex(p.colour);
          if (!key || !colour) {
            const error: CommandError = { kind: "invalid", message: "Use a 6-digit hex colour" };
            return Promise.reject(error);
          }
          const state = spaceStates.find((item) => item.summary.space.key === key);
          if (!state) {
            const error: CommandError = { kind: "invalid", message: "Space not found" };
            return Promise.reject(error);
          }
          state.override = colour;
          applySpaceState(state);
          void events.cacheChanged
            .emit({ keys: [], queries: [], spaces: true })
            .catch(() => {});
          return null;
        }
        case "reset_space_colour": {
          const key = typeof p.spaceKey === "string" ? p.spaceKey.trim().toUpperCase() : "";
          const state = spaceStates.find((item) => item.summary.space.key === key);
          if (!key || !state) {
            const error: CommandError = { kind: "invalid", message: "Space not found" };
            return Promise.reject(error);
          }
          state.override = null;
          applySpaceState(state);
          void events.cacheChanged
            .emit({ keys: [], queries: [], spaces: true })
            .catch(() => {});
          return null;
        }
        case "space_count_statuses":
          return ["Open"];
        case "set_space_count_statuses":
          return null;
        case "dashboards":
          return copy(dashboards);
        case "save_dashboards": {
          const next = p.dashboards;
          if (Array.isArray(next)) {
            dashboards = copy(next as Dashboard[]);
            saveMockDashboards(dashboards);
          }
          return null;
        }
        case "export_dashboard": {
          const dashboard = p.dashboard as Dashboard | undefined;
          if (dashboard) exportedDashboard = copy(dashboard);
          const stem = (dashboard?.name ?? "dashboard").replace(/[\\/:*?"<>|]+/g, "-").trim() || "dashboard";
          return `${stem}.quay-dashboard.json`;
        }
        case "import_dashboard": {
          const stamp = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
          if (exportedDashboard) {
            const source = copy(exportedDashboard);
            return {
              ...source,
              id: `imported-${stamp}`,
              name: `${source.name} (imported)`,
              panels: source.panels.map((panel, index) => ({
                ...panel,
                id: `imported-${stamp}-${index}`,
              })),
            };
          }
          const starter = starterDashboard();
          return {
            id: `imported-${stamp}`,
            name: "Imported examples",
            icon: "grid",
            panels: starter.panels.slice(0, 2).map((panel, index) => ({
              ...panel,
              id: `imported-${stamp}-${index}`,
            })),
          };
        }
        case "panel_rows": {
          if (slowMs > 0) await delay(slowMs);
          const filter = p.filter as PanelFilter | undefined;
          const limit = typeof p.limit === "number" ? p.limit : 50;
          return buildPanelRows(filter, limit, worst, spaces);
        }
        case "panel_jql":
          return jqlFor(panelKind(p.filter as PanelFilter | undefined));
        case "notification_settings": {
          if (
            notificationSettings.dnd.enabled &&
            notificationSettings.dnd.until != null &&
            notificationSettings.dnd.until <= Date.now()
          ) {
            notificationSettings = {
              ...notificationSettings,
              dnd: { ...notificationSettings.dnd, enabled: false, until: null },
            };
          }
          return copy(notificationSettings);
        }
        case "save_notification_settings": {
          const next = p.settings as NotificationSettings | undefined;
          if (next) notificationSettings = copy(next);
          emitNotificationSettings();
          return copy(notificationSettings);
        }
        case "notification_counts":
          return notificationCounts();
        case "list_notifications": {
          const limit =
            typeof p.limit === "number" && Number.isFinite(p.limit)
              ? Math.max(1, Math.min(200, Math.round(p.limit)))
              : 100;
          return copy(
            notifications
              .filter((record) => record.delivered)
              .slice()
              .sort((a, b) => b.created - a.created || b.id - a.id)
              .slice(0, limit),
          );
        }
        case "mark_notification_read": {
          const id = typeof p.id === "number" ? p.id : Number(p.id);
          const record = notifications.find((item) => item.id === id);
          if (record) record.read = true;
          emitNotificationCounts();
          return null;
        }
        case "mark_all_notifications_read": {
          for (const record of notifications) record.read = true;
          emitNotificationCounts();
          return null;
        }
        case "notification_permission": {
          if (p.request === true && notificationPermission === "notDetermined") {
            notificationPermission = "authorized";
          }
          return notificationPermission;
        }
        case "open_notification_settings":
          return null;
        case "send_test_notification": {
          if (notificationPermission === "denied") {
            return { sent: false, permission: "denied", error: null };
          }
          if (notificationPermission === "unsupported") {
            return {
              sent: false,
              permission: "unsupported",
              error: "Desktop notifications aren't available on this system yet",
            };
          }
          if (notificationPermission === "notDetermined") {
            notificationPermission = "authorized";
          }
          return { sent: true, permission: "authorized", error: null };
        }
        case "space_tickets": {
          if (slowMs > 0) await delay(slowMs);
          const result = mockSpaceTickets(p, spaces, worst);
          recordJumpSeen(result.rows);
          return result;
        }
        case "space_issue_types":
          return mockSpaceIssueTypes(p, spaces, worst);
        case "space_statuses":
          return mockSpaceStatuses(p, spaces, worst);
        case "ui_state": {
          const key = typeof p.key === "string" ? p.key : "";
          return Object.prototype.hasOwnProperty.call(ui, key) ? ui[key] ?? null : null;
        }
        case "set_ui_state": {
          const key = typeof p.key === "string" ? p.key : "";
          if (key && typeof p.value === "string") {
            ui[key] = p.value;
            saveUi(ui);
          }
          return null;
        }
        case "ticket": {
          if (slowMs > 0) return null;
          const cached = (await mockTickets(cmd, p)) as Ticket | null;
          if (!coldComments || !cached || fetchedTickets.has(cached.issue.key)) return cached;
          return { ...cached, comments: [], changelog: [] };
        }
        case "ticket_children": {
          if (slowMs > 0) await delay(slowMs);
          const result = (await mockTickets(cmd, p)) as
            | { rows?: { key: string; summary: string; status: Status; updated?: number }[] }
            | null;
          if (result?.rows) recordJumpSeen(result.rows);
          return result;
        }
        case "refresh_ticket": {
          if (slowMs > 0) await delay(slowMs);
          const coldKey = typeof p.key === "string" ? p.key : "";
          if (coldMs > 1 && !fetchedTickets.has(coldKey)) await delay(coldMs);
          const fresh = (await mockTickets(cmd, p)) as Ticket | null;
          if (fresh) fetchedTickets.add(fresh.issue.key);
          return fresh;
        }
        case "open_in_jira":
        case "open_external":
          return mockTickets(cmd, p);
        default:
          return null;
      }
    },
    { shouldMockEvents: true },
  );

  // Serve mock attachment images through convertFileSrc as generated data URLs.
  const internals = window as unknown as {
    __TAURI_INTERNALS__?: {
      convertFileSrc?: (filePath: string, protocol?: string) => string;
    };
  };
  if (internals.__TAURI_INTERNALS__) {
    internals.__TAURI_INTERNALS__.convertFileSrc = (filePath, protocol = "asset") => {
      if (protocol === "quay-media") {
        const match = /^attachment\/(\d+)$/.exec(filePath);
        const id = match?.[1] ?? "";
        const url = mockMediaDataUrl(id);
        if (url) {
          if (slowMs > 0) return `/__mock-media/${id}.svg?slow=${slowMs}`;
          return url;
        }
        return "data:image/svg+xml,";
      }
      return `${protocol}://localhost/${encodeURIComponent(filePath)}`;
    };
  }
}
