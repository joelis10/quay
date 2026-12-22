import { events, type CommandError, type TempoEntry, type TicketTempo } from "../bindings";

const WRITE_DELAY_MS = 500;

const SPACE_COLOURS: Record<string, string> = {
  HAL: "#e4572e",
  BRT: "#2e7dbd",
  OKA: "#5f8a2a",
  MFC: "#b23a6f",
  INT: "#6b7480",
};

export function mockSpaceColour(key: string): string {
  const prefix = key.split("-")[0] ?? "";
  return SPACE_COLOURS[prefix] ?? "#6b7480";
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function localDateString(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function wallClockMs(dateStr: string, timeStr: string): number {
  const [year, month, day] = dateStr.split("-").map(Number);
  const [hours, minutes] = timeStr.split(":").map(Number);
  return Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1, hours ?? 0, minutes ?? 0);
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let loggedTodayEntries: TempoEntry[] = [];

/** Entries logged through the dev mock that fall on `dateStr` (`YYYY-MM-DD`). */
export function tempoLoggedToday(dateStr: string): TempoEntry[] {
  return loggedTodayEntries.filter((entry) => {
    const date = new Date(entry.started);
    const wall =
      `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
    return wall === dateStr;
  });
}

export type MockTempoLog = {
  handle: (
    cmd: string,
    payload: Record<string, unknown>,
    connected: boolean,
  ) => Promise<unknown> | undefined;
};

export function createMockTempoLog(options: {
  summaryFor?: (key: string) => string | null;
} = {}): MockTempoLog {
  const now = new Date();
  const entries = new Map<string, TempoEntry[]>();
  const logged: TempoEntry[] = [];
  loggedTodayEntries = logged;
  let nextId = 4;

  const seed = (
    key: string,
    hours: number,
    minutes: number,
    durationSeconds: number,
    description: string,
  ) => {
    const entry: TempoEntry = {
      tempoId: `mock-tempo-log-${nextId++}`,
      issueId: `issue-${key.toLowerCase()}`,
      issueKey: key,
      issueSummary: description,
      spaceKey: key.split("-")[0] ?? null,
      spaceColour: mockSpaceColour(key),
      started: Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), hours, minutes),
      durationSeconds,
      description,
    };
    const list = entries.get(key) ?? [];
    list.push(entry);
    entries.set(key, list);
  };

  seed("HAL-482", 9, 40, 4800, "Reproduced on LDS-04");
  seed("HAL-482", 13, 15, 3300, "Webhook retry backoff");
  seed("HAL-100", 9, 10, 2700, "Scanner sync logs");
  seed("HAL-100", 11, 0, 1800, "Depot code check");

  const summary = (key: string): TicketTempo => {
    const list = [...(entries.get(key) ?? [])].sort((a, b) => b.started - a.started);
    return {
      connected: true,
      totalSeconds: list.reduce((sum, entry) => sum + entry.durationSeconds, 0),
      entries: copy(list),
    };
  };

  const logTime = async (payload: Record<string, unknown>): Promise<TicketTempo> => {
    const key = typeof payload.key === "string" ? payload.key.trim().toUpperCase() : "";
    if (!key) {
      const error: CommandError = { kind: "invalid", message: "Issue key is missing" };
      throw error;
    }
    const input =
      payload.input && typeof payload.input === "object"
        ? (payload.input as Record<string, unknown>)
        : {};
    const rawDescription = typeof input.description === "string" ? input.description : "";
    await delay(WRITE_DELAY_MS);
    if (rawDescription.toLowerCase().includes("fail")) {
      const error: CommandError = { kind: "invalid", message: "Tempo rejected the worklog" };
      throw error;
    }
    const seconds = typeof input.seconds === "number" ? input.seconds : 0;
    if (!Number.isInteger(seconds) || seconds < 60 || seconds > 86_400) {
      const error: CommandError = {
        kind: "invalid",
        message: "Duration must be between 1 minute and 24 hours",
      };
      throw error;
    }
    const date = typeof input.date === "string" ? input.date : localDateString(new Date());
    const startTime = typeof input.startTime === "string" ? input.startTime : "09:00";
    const description = rawDescription.trim() || `Working on issue ${key}`;
    const entrySummary = options.summaryFor?.(key)?.trim() || description;
    const entry: TempoEntry = {
      tempoId: `mock-tempo-log-${nextId++}`,
      issueId: `issue-${key.toLowerCase()}`,
      issueKey: key,
      issueSummary: entrySummary,
      spaceKey: key.split("-")[0] ?? null,
      spaceColour: mockSpaceColour(key),
      started: wallClockMs(date, startTime),
      durationSeconds: seconds,
      description,
    };
    const list = entries.get(key) ?? [];
    list.push(entry);
    entries.set(key, list);
    logged.push(entry);
    void events.cacheChanged
      .emit({ keys: [key], queries: [], spaces: false, worklogs: true })
      .catch(() => {});
    return summary(key);
  };

  return {
    handle: (cmd, payload, connected) => {
      if (cmd === "ticket_tempo") {
        if (!connected) {
          return Promise.resolve({ connected: false, totalSeconds: 0, entries: [] });
        }
        const key = typeof payload.key === "string" ? payload.key.trim().toUpperCase() : "";
        return Promise.resolve(summary(key));
      }
      if (cmd === "log_time") {
        if (!connected) {
          const error: CommandError = { kind: "notConnected" };
          return Promise.reject(error);
        }
        return logTime(payload);
      }
      return undefined;
    },
  };
}
