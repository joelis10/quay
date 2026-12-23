import {
  events,
  type AccessibilityState,
  type ActivityRule,
  type ActivityRuleDraft,
  type ActivityRuleKind,
  type ActivityRuleList,
  type ActivityContext,
  type ActivitySpan,
  type CurrentActivity,
  type InstalledBrowserInfo,
  type RecentActivityApp,
  type RecentActivitySite,
  type TrayActivity,
  type TrackingMode,
  type TrackingSettings,
  type TrackingStatus,
} from "../bindings";
import { normaliseShortcutText } from "../timesheet/shortcut";
import { mockBrowserDelay, mockInstalledBrowsers } from "./mockBrowsers";

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function localDateString(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function parseDate(value: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

function localAtSeconds(date: string, secondsOfDay: number): number {
  const parts = parseDate(date);
  if (!parts) return Date.now();
  const midnight = new Date(parts.year, parts.month - 1, parts.day).getTime();
  return midnight + Math.round(secondsOfDay * 1000);
}

type ActivitySeed = {
  start: string;
  end: string;
  appId: string;
  appName: string;
  title: string | null;
  url?: string;
  site?: string;
  ticketKey?: string;
  ticketSummary?: string;
};

const APP = {
  code: { appId: "com.microsoft.VSCode", appName: "VS Code" },
  chrome: { appId: "com.google.Chrome", appName: "Chrome" },
  zoom: { appId: "us.zoom.xos", appName: "Zoom" },
  terminal: { appId: "com.apple.Terminal", appName: "Terminal" },
  slack: { appId: "com.tinyspeck.slackmacgap", appName: "Slack" },
  mail: { appId: "com.apple.mail", appName: "Mail" },
  quay: { appId: "app.quay.desktop", appName: "Quay" },
} as const;

const LONG_TITLE =
  "Brightwell Foods invoice PDF footer overlaps the totals on page 2 whenever the customer has more than forty line items, and the account manager wants the credit note before Friday";

function page(
  url: string,
  title: string,
  seed: { start: string; end: string; appId: string; appName: string },
): ActivitySeed {
  let site = url;
  try {
    site = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    // keep the literal host
  }
  return { ...seed, title, url, site };
}

function ticket(
  start: string,
  end: string,
  ticketKey: string,
  ticketSummary: string,
): ActivitySeed {
  return { start, end, ...APP.quay, title: null, ticketKey, ticketSummary };
}

function baseSeeds(worst: boolean): ActivitySeed[] {
  return [
    {
      start: "07:50",
      end: "08:24",
      ...APP.mail,
      title: "Inbox · Halden night shift handover",
    },
    {
      start: "08:31",
      end: "09:20",
      ...APP.code,
      title: "halden-driver-app · src/features/routes/cache.ts",
    },
    page(
      "https://jira.halden.example/browse/HAL-479",
      worst ? LONG_TITLE : "Driver app shows yesterday's routes · HAL-479",
      { start: "09:20", end: "09:52", ...APP.chrome },
    ),
    ticket("09:52", "10:12", "HAL-479", "Driver app shows yesterday's routes"),
    page("https://docs.halden.example/scanner/sync", "Depot scanner sync guide", {
      start: "10:12",
      end: "10:30",
      ...APP.chrome,
    }),
    {
      start: "10:30",
      end: "11:00",
      ...APP.zoom,
      title: "Daily standup",
    },
    page(
      "https://jira.brightwell.example/browse/BRT-1039",
      "Invoice PDF footer overlaps the totals · BRT-1039",
      { start: "11:02", end: "11:36", ...APP.chrome },
    ),
    ticket("11:36", "11:50", "BRT-1039", "Invoice PDF footer overlaps the totals"),
    {
      start: "11:50",
      end: "12:38",
      ...APP.code,
      title: "brightwell-invoicing · src/invoice/footer.ts",
    },
    page(
      "https://jira.mfc.example/browse/MFC-214",
      "Gift card balance not refreshing · MFC-214",
      { start: "14:10", end: "15:02", ...APP.chrome },
    ),
    {
      start: "15:06",
      end: "15:58",
      ...APP.code,
      title: "halden-scanner · HAL-482-trim-depot-code",
    },
    page(
      "https://jira.brightwell.example/browse/BRT-1043",
      "Recipe import drops allergen fields · BRT-1043",
      { start: "15:58", end: "16:10", ...APP.chrome },
    ),
    {
      start: "16:10",
      end: "16:40",
      ...APP.zoom,
      title: "Brightwell weekly",
    },
    page(
      "https://jira.halden.example/browse/HAL-482",
      "Pallet scanner sync failing · HAL-482",
      { start: "16:40", end: "16:52", ...APP.chrome },
    ),
  ];
}

/** Twelve short switches between 13:15 and 13:20, folded into one card. */
function rapidSeeds(): ActivitySeed[] {
  const entries: ActivitySeed[] = [
    page("https://support.brightwell.example/queue", "Support queue · #halden", {
      start: "00:00",
      end: "00:00",
      ...APP.chrome,
    }),
    {
      start: "00:00",
      end: "00:00",
      ...APP.slack,
      title: "#support · pallet scanner",
    },
    {
      start: "00:00",
      end: "00:00",
      ...APP.terminal,
      title: "npm run test:sync",
    },
    {
      start: "00:00",
      end: "00:00",
      ...APP.code,
      title: "halden-scanner · src/depot.ts",
    },
    page("https://jira.halden.example/browse/HAL-482", "Pallet scanner sync failing · HAL-482", {
      start: "00:00",
      end: "00:00",
      ...APP.chrome,
    }),
    {
      start: "00:00",
      end: "00:00",
      ...APP.slack,
      title: "#brightwell · invoice footer",
    },
  ];
  const start = 13 * 60 + 15;
  const spanSeconds = 25;
  const out: ActivitySeed[] = [];
  for (let index = 0; index < 12; index += 1) {
    const entry = entries[index % entries.length];
    if (!entry) continue;
    const from = start * 60 + index * spanSeconds;
    const to = from + spanSeconds;
    const clock = (seconds: number) =>
      `${pad2(Math.floor(seconds / 3600))}:${pad2(Math.floor((seconds % 3600) / 60))}:${pad2(seconds % 60)}`;
    out.push({ ...entry, start: clock(from), end: clock(to) });
  }
  return out;
}

function clockToSeconds(value: string): number {
  const [hours, minutes, seconds] = value.split(":").map(Number);
  return (hours ?? 0) * 3600 + (minutes ?? 0) * 60 + (seconds ?? 0);
}

function buildSpans(date: string, worst: boolean): ActivitySpan[] {
  const seeds: ActivitySeed[] = [
    ...baseSeeds(worst),
    ...rapidSeeds(),
    {
      start: "13:20",
      end: "14:08",
      ...APP.code,
      title: "brightwell-invoicing · src/invoice/footer.ts",
    },
  ];
  return seeds
    .map((seed, index) => ({
      id: index + 1,
      started: localAtSeconds(date, clockToSeconds(seed.start)),
      ended: localAtSeconds(date, clockToSeconds(seed.end)),
      appId: seed.appId,
      appName: seed.appName,
      title: seed.title,
      url: seed.url ?? null,
      site: seed.site ?? null,
      ticketKey: seed.ticketKey ?? null,
      ticketSummary: seed.ticketSummary ?? null,
    }))
    .sort((a, b) => a.started - b.started || a.id - b.id);
}

function normaliseMockSite(value: string): string | null {
  let host = value.trim().toLowerCase();
  if (!host || /\s/.test(host)) return null;
  const scheme = host.indexOf("://");
  if (scheme >= 0) host = host.slice(scheme + 3);
  host = host.replace(/^\/\//, "");
  host = host.split(/[/?#]/, 1)[0] ?? "";
  host = host.slice(host.lastIndexOf("@") + 1);
  const port = /^([^:]+):\d+$/.exec(host);
  if (port?.[1]) host = port[1];
  host = host.replace(/\.$/, "");
  // Convert internationalised hostnames to punycode via the URL parser.
  if (Array.from(host).some((ch) => ch.charCodeAt(0) > 0x7f)) {
    try {
      host = new URL(`https://${host}/`).hostname;
    } catch {
      return null;
    }
  }
  host = host.replace(/^www\./, "");
  if (!host.includes(".") || host.length > 200 || host.includes("..")) return null;
  if (!/^[a-z0-9.-]+$/.test(host)) return null;
  const labels = host.split(".");
  if (
    labels.some(
      (label) => label === "" || label.length > 63 || label.startsWith("-") || label.endsWith("-"),
    )
  ) {
    return null;
  }
  const tld = labels[labels.length - 1] ?? "";
  const validTld = /^[a-z]{2,}$/.test(tld) || /^xn--[a-z0-9-]+$/.test(tld);
  if (!validTld) return null;
  return host;
}

function mockSiteMatches(ruleValue: string, site: string): boolean {
  const rule = normaliseMockSite(ruleValue);
  const target = normaliseMockSite(site);
  if (!rule || !target) return false;
  return target === rule || target.endsWith(`.${rule}`);
}

function mockRuleMatches(rule: ActivityRule, span: ActivitySpan): boolean {
  const value = rule.value.trim();
  if (!value) return false;
  switch (rule.kind) {
    case "app":
      return value.toLowerCase() === span.appId.trim().toLowerCase();
    case "title":
      return (span.title ?? "").toLowerCase().includes(value.toLowerCase());
    case "site":
      return span.site != null && mockSiteMatches(value, span.site);
  }
}

function mockRulesAllow(rules: ActivityRule[], span: ActivitySpan): boolean {
  if (rules.some((rule) => rule.list === "ignore" && mockRuleMatches(rule, span))) return false;
  const only = rules.filter((rule) => rule.list === "only");
  if (only.length === 0) return true;
  return only.some((rule) => mockRuleMatches(rule, span));
}

const SHORTEST_OPTIONS = [30, 60, 120, 300];
const DISABLED_BROWSERS_KEY = "quay.mock.disabledBrowsers";

function normaliseDisabledBrowsers(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const list = value
    .filter((id): id is string => typeof id === "string")
    .map((id) => id.trim())
    .filter((id) => id !== "");
  return list.filter(
    (id, index) => list.findIndex((other) => other.toLowerCase() === id.toLowerCase()) === index,
  );
}

function readPersistedDisabledBrowsers(): string[] | null {
  try {
    const raw = window.localStorage.getItem(DISABLED_BROWSERS_KEY);
    if (!raw) return null;
    return normaliseDisabledBrowsers(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

function persistDisabledBrowsers(browsers: string[]): void {
  try {
    window.localStorage.setItem(DISABLED_BROWSERS_KEY, JSON.stringify(browsers));
  } catch {
    // Preview-only persistence; ignore storage failures.
  }
}

export type MockActivity = {
  handle: (cmd: string, payload: Record<string, unknown>) => Promise<unknown> | undefined;
};

export function createMockActivity(options: {
  params: URLSearchParams;
  worst: boolean;
  macos: boolean;
  persist?: boolean;
}): MockActivity {
  const flag = options.params.get("tracking");
  const example = options.macos ? "⌥⌘T" : "Ctrl+Alt+T";
  const unsupported = flag === "unsupported";
  const paused = flag === "paused" || flag === "onDemand";
  const supported = !unsupported;
  const activityEnabled = flag !== "off" && supported;
  let accessibility: AccessibilityState = unsupported
    ? "unsupported"
    : flag === "denied"
      ? "notAllowed"
      : "allowed";
  let settings: TrackingSettings = {
    mode: flag === "off" || unsupported ? "off" : paused ? "onDemand" : "automatic",
    shortcut: options.macos ? "⌥⌘T" : "Ctrl+Alt+T",
    idlePauseMinutes: 5,
    retentionDays: 30,
    shortestActivitySeconds: 60,
    disabledBrowsers: [],
    readBrowserSites: false,
    readChromiumHistory: false,
  };
  if (options.persist) {
    const persisted = readPersistedDisabledBrowsers();
    if (persisted) settings = { ...settings, disabledBrowsers: persisted };
  }
  let onDemandRecording = false;
  let keepRunning = true;
  let browserCatalog: InstalledBrowserInfo[] | null = null;
  const trayAvailable = options.params.get("tray") !== "off";
  const currentStarted = Date.now() - 7 * 60_000;
  const spansByDate = new Map<string, ActivitySpan[]>();
  if (flag !== "off" && !unsupported) {
    spansByDate.set(localDateString(new Date()), buildSpans(localDateString(new Date()), options.worst));
  }
  let rules: ActivityRule[] = [
    { id: 1, list: "ignore", kind: "app", name: "Spotify", value: "com.spotify.client" },
    { id: 2, list: "ignore", kind: "app", name: "Messages", value: "com.apple.MobileSMS" },
    { id: 3, list: "ignore", kind: "title", name: "Private windows", value: "Private" },
    { id: 4, list: "ignore", kind: "site", name: "Videos", value: "youtube.com" },
  ];
  let nextRuleId = 5;
  let activityContext: ActivityContext | null = null;
  let contextSpan: ActivitySpan | null = null;
  let nextContextSpanId = 10_000;

  const status = (): TrackingStatus => ({
    mode: settings.mode,
    recording:
      supported &&
      (settings.mode === "automatic" || (settings.mode === "onDemand" && onDemandRecording)),
    supported,
    accessibility,
    idlePause: supported ? "available" : "unavailable",
  });

  const emitStatus = () => {
    void events.trackingStatusChanged.emit({ status: status() }).catch(() => {});
  };
  const emitActivityChanged = () => {
    void events.cacheChanged
      .emit({ keys: [], queries: [], spaces: false, activity: true })
      .catch(() => {});
  };

  const browserDisabled = (appId: string): boolean =>
    (settings.disabledBrowsers ?? []).some((id) => id.trim().toLowerCase() === appId.trim().toLowerCase());

  const activeSpans = (date: string): ActivitySpan[] => {
    if (!activityEnabled) return [];
    const base = spansByDate.get(date) ?? [];
    const withContext =
      contextSpan && localDateString(new Date(contextSpan.started)) === date
        ? [...base, contextSpan]
        : base;
    return copy(
      withContext
        .filter((span) => mockRulesAllow(rules, span))
        .map((span) => ({
          ...span,
          title: accessibility === "allowed" ? span.title : null,
          url: accessibility === "allowed" ? span.url : null,
          site: accessibility === "allowed" ? span.site : null,
        })),
    );
  };

  const allActiveSpans = (): ActivitySpan[] => {
    if (!activityEnabled) return [];
    const dates = new Set(spansByDate.keys());
    if (contextSpan) dates.add(localDateString(new Date(contextSpan.started)));
    return [...dates].flatMap((date) => activeSpans(date));
  };

  return {
    handle: (cmd, p) => {
      switch (cmd) {
        case "tracking_settings":
          return Promise.resolve(copy(settings));
        case "save_tracking_settings": {
          const incoming = p.settings as TrackingSettings | undefined;
          if (!incoming || typeof incoming !== "object") {
            return Promise.reject({ kind: "invalid", message: "Tracking settings are missing" });
          }
          const mode: TrackingMode = incoming.mode;
          if (mode !== "automatic" && mode !== "onDemand" && mode !== "off") {
            return Promise.reject({ kind: "invalid", message: "Unknown tracking mode" });
          }
          const shortcut = normaliseShortcutText(String(incoming.shortcut ?? ""), options.macos);
          if (shortcut === null) {
            return Promise.reject({
              kind: "invalid",
              message: `Use one key with modifiers, like ${example}`,
            });
          }
          const previousMode = settings.mode;
          settings = {
            mode,
            shortcut,
            idlePauseMinutes: [5, 10, 15].includes(incoming.idlePauseMinutes)
              ? incoming.idlePauseMinutes
              : 5,
            retentionDays: [7, 30, 90].includes(incoming.retentionDays)
              ? incoming.retentionDays
              : 30,
            shortestActivitySeconds: SHORTEST_OPTIONS.includes(incoming.shortestActivitySeconds)
              ? incoming.shortestActivitySeconds
              : 60,
            disabledBrowsers: Array.isArray(incoming.disabledBrowsers)
              ? incoming.disabledBrowsers
                  .filter((id): id is string => typeof id === "string")
                  .map((id) => id.trim())
                  .filter((id, index, list) =>
                    id !== "" && list.findIndex((other) => other.toLowerCase() === id.toLowerCase()) === index,
                  )
              : [],
            readBrowserSites: incoming.readBrowserSites === true,
            readChromiumHistory: incoming.readChromiumHistory === true,
          };
          if (mode !== "onDemand" || previousMode !== "onDemand") onDemandRecording = false;
          emitStatus();
          return Promise.resolve(copy(settings));
        }
        case "set_disabled_browsers": {
          settings = {
            ...settings,
            disabledBrowsers: normaliseDisabledBrowsers(p.browsers),
          };
          if (options.persist) persistDisabledBrowsers(settings.disabledBrowsers ?? []);
          emitStatus();
          return Promise.resolve(copy(settings));
        }
        case "set_read_browser_sites": {
          settings = { ...settings, readBrowserSites: p.enabled === true };
          return Promise.resolve(copy(settings));
        }
        case "set_read_chromium_history": {
          settings = { ...settings, readChromiumHistory: p.enabled === true };
          return Promise.resolve(copy(settings));
        }
        case "tracking_status":
          return Promise.resolve(status());
        case "set_tracking_mode": {
          const mode = p.mode as TrackingMode;
          if (mode !== "automatic" && mode !== "onDemand" && mode !== "off") {
            return Promise.reject({ kind: "invalid", message: "Unknown tracking mode" });
          }
          const previousMode = settings.mode;
          settings = { ...settings, mode };
          if (mode !== "onDemand" || previousMode !== "onDemand") onDemandRecording = false;
          emitStatus();
          return Promise.resolve(copy(settings));
        }
        case "tray_available":
          return Promise.resolve(trayAvailable);
        case "set_tracking_recording": {
          if (settings.mode !== "onDemand") {
            return Promise.reject({
              kind: "invalid",
              message: "Switch tracking to On demand first",
            });
          }
          onDemandRecording = p.recording === true;
          emitStatus();
          return Promise.resolve(status());
        }
        case "request_activity_permission": {
          if (supported) accessibility = "allowed";
          emitStatus();
          return Promise.resolve(status());
        }
        case "open_activity_settings":
          return Promise.resolve(null);
        case "set_activity_context": {
          const raw = p.context as ActivityContext | null | undefined;
          if (raw === null || raw === undefined) {
            activityContext = null;
            contextSpan = null;
            emitActivityChanged();
            return Promise.resolve(null);
          }
          const ticketKey = String(raw.ticketKey ?? "").trim().toUpperCase();
          if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(ticketKey)) {
            return Promise.reject({ kind: "invalid", message: "Enter a ticket key like HAL-482" });
          }
          const summary = String(raw.summary ?? "").trim();
          if (!activityContext || activityContext.ticketKey !== ticketKey || activityContext.summary !== summary) {
            activityContext = { ticketKey, summary };
            const started = Date.now();
            contextSpan = {
              id: nextContextSpanId++,
              started,
              ended: started + 5_000,
              appId: "app.quay.desktop",
              appName: "Quay",
              title: null,
              url: null,
              site: null,
              ticketKey,
              ticketSummary: summary,
            };
            emitActivityChanged();
          }
          return Promise.resolve(null);
        }
        case "activity_spans": {
          const date = typeof p.date === "string" ? p.date : "";
          if (!parseDate(date)) {
            return Promise.reject({
              kind: "invalid",
              message: "Date must use the YYYY-MM-DD format",
            });
          }
          return Promise.resolve(activeSpans(date));
        }
        case "installed_browsers": {
          if (p.refresh === true || browserCatalog === null) {
            browserCatalog = mockInstalledBrowsers(options.params, p.refresh === true);
          }
          const browsers = copy(browserCatalog);
          const wait = mockBrowserDelay(options.params);
          return wait > 0
            ? new Promise((resolve) => setTimeout(() => resolve(browsers), wait))
            : Promise.resolve(browsers);
        }
        case "tray_activity": {
          const date = typeof p.date === "string" ? p.date : "";
          if (!parseDate(date)) {
            return Promise.reject({
              kind: "invalid",
              message: "Date must use the YYYY-MM-DD format",
            });
          }
          const today = localDateString(new Date());
          const currentStatus = status();
          let todayTrackedMs = 0;
          for (const span of spansByDate.get(date) ?? []) {
            const started = span.started;
            const ended = Math.min(span.ended, Date.now());
            if (ended > started) todayTrackedMs += ended - started;
          }
          let current: CurrentActivity | null = null;
          const currentApp = APP.chrome;
          if (currentStatus.recording && date === today && !browserDisabled(currentApp.appId)) {
            const dayStart = localAtSeconds(date, 0);
            const elapsed = Math.max(0, Date.now() - Math.max(currentStarted, dayStart));
            todayTrackedMs += elapsed;
            current = {
              appId: currentApp.appId,
              appName: currentApp.appName,
              title:
                accessibility === "allowed"
                  ? options.worst
                    ? LONG_TITLE
                    : "Driver app shows yesterday's routes · HAL-479"
                  : null,
              site: accessibility === "allowed" ? "jira.halden.example" : null,
              ticketKey: null,
              ticketSummary: null,
              started: currentStarted,
            };
          }
          const result: TrayActivity = {
            current,
            todayTrackedMs: Math.round(todayTrackedMs),
          };
          return Promise.resolve(copy(result));
        }
        case "keep_running":
          return Promise.resolve(keepRunning);
        case "set_keep_running": {
          keepRunning = p.enabled === true;
          return Promise.resolve(keepRunning);
        }
        case "activity_rules":
          return Promise.resolve(copy(rules));
        case "add_activity_rule": {
          const draft = p.rule as ActivityRuleDraft | undefined;
          if (!draft || typeof draft !== "object") {
            return Promise.reject({ kind: "invalid", message: "Rule is missing" });
          }
          const list: ActivityRuleList = draft.list === "only" ? "only" : "ignore";
          const kind: ActivityRuleKind =
            draft.kind === "title" ? "title" : draft.kind === "site" ? "site" : "app";
          const name = String(draft.name ?? "").trim();
          const rawValue = String(draft.value ?? "").trim();
          if (!name) return Promise.reject({ kind: "invalid", message: "Give the rule a name" });
          if (!rawValue) {
            return Promise.reject({
              kind: "invalid",
              message:
                kind === "site"
                  ? "Enter a domain, like youtube.com"
                  : "Enter a bundle id or title text",
            });
          }
          const value = kind === "site" ? normaliseMockSite(rawValue) : rawValue;
          if (value === null) {
            return Promise.reject({
              kind: "invalid",
              message: "Enter a domain, like youtube.com",
            });
          }
          const existing = rules.find(
            (rule) =>
              rule.list === list &&
              rule.kind === kind &&
              rule.value.toLowerCase() === value.toLowerCase(),
          );
          if (existing) {
            existing.name = name;
            existing.value = value;
            emitActivityChanged();
            return Promise.resolve(copy(existing));
          }
          const rule: ActivityRule = { id: nextRuleId++, list, kind, name, value };
          rules.push(rule);
          emitActivityChanged();
          return Promise.resolve(copy(rule));
        }
        case "remove_activity_rule": {
          const id = Number(p.id);
          rules = rules.filter((rule) => rule.id !== id);
          emitActivityChanged();
          return Promise.resolve(null);
        }
        case "activity_recent_apps": {
          const limit =
            typeof p.limit === "number" && Number.isFinite(p.limit)
              ? Math.max(1, Math.min(20, Math.trunc(p.limit)))
              : 10;
          const byApp = new Map<string, RecentActivityApp>();
          for (const span of allActiveSpans()) {
            if (span.ticketKey) continue;
            const seen = byApp.get(span.appId);
            if (!seen || span.ended > seen.lastUsed) {
              byApp.set(span.appId, {
                appId: span.appId,
                appName: span.appName,
                lastUsed: span.ended,
              });
            }
          }
          const sorted = [...byApp.values()].sort(
            (a, b) => b.lastUsed - a.lastUsed || a.appName.localeCompare(b.appName),
          );
          return Promise.resolve(copy(sorted.slice(0, limit)));
        }
        case "activity_recent_sites": {
          const limit =
            typeof p.limit === "number" && Number.isFinite(p.limit)
              ? Math.max(1, Math.min(20, Math.trunc(p.limit)))
              : 10;
          const bySite = new Map<string, RecentActivitySite>();
          for (const span of allActiveSpans()) {
            const site = span.site?.trim();
            if (!site) continue;
            const seen = bySite.get(site);
            if (!seen || span.ended > seen.lastUsed) {
              bySite.set(site, { site, lastUsed: span.ended });
            }
          }
          const sorted = [...bySite.values()].sort(
            (a, b) => b.lastUsed - a.lastUsed || a.site.localeCompare(b.site),
          );
          return Promise.resolve(copy(sorted.slice(0, limit)));
        }
        case "delete_activity_day": {
          const date = typeof p.date === "string" ? p.date : "";
          if (!parseDate(date)) {
            return Promise.reject({
              kind: "invalid",
              message: "Date must use the YYYY-MM-DD format",
            });
          }
          spansByDate.delete(date);
          emitActivityChanged();
          return Promise.resolve(null);
        }
        default:
          return undefined;
      }
    },
  };
}
