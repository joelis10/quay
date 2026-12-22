import {
  events,
  type CalendarConnection,
  type CommandError,
  type ExternalItem,
  type GitHubConnection,
  type GoogleConnection,
  type GoogleTask,
  type GoogleTaskList,
} from "../bindings";

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function invalid(message: string): CommandError {
  return { kind: "invalid", message };
}

function auth(message: string): CommandError {
  return { kind: "auth", message };
}

function network(message: string): CommandError {
  return { kind: "network", message };
}

function emitIntegrationsChanged(): void {
  void events.cacheChanged
    .emit({
      keys: [],
      queries: [],
      spaces: false,
      worklogs: false,
      integrations: true,
    })
    .catch(() => {});
}

function parseIsoDay(value: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  return { year, month, day };
}

function daysInRange(from: string, to: string): string[] {
  const start = parseIsoDay(from);
  const end = parseIsoDay(to);
  if (!start || !end) return [];
  const startDate = new Date(start.year, start.month - 1, start.day);
  const endDate = new Date(end.year, end.month - 1, end.day);
  if (startDate.getTime() > endDate.getTime()) return [];
  const out: string[] = [];
  const cursor = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
  for (let index = 0; index < 31 && cursor.getTime() <= endDate.getTime(); index += 1) {
    const month = String(cursor.getMonth() + 1).padStart(2, "0");
    const day = String(cursor.getDate()).padStart(2, "0");
    out.push(`${cursor.getFullYear()}-${month}-${day}`);
    cursor.setDate(cursor.getDate() + 1);
  }
  return out;
}

function localAt(date: string, hour: number, minute = 0): number {
  const parts = parseIsoDay(date);
  if (!parts) return Date.now();
  return new Date(parts.year, parts.month - 1, parts.day, hour, minute).getTime();
}

const WORST_EVENT =
  "Quarterly review with the Brightwell Foods regional operations team and the Halden Logistics depot managers about the scanner rollout, invoice migration, delivery windows and access requests for new starters";

function calendarItemsForRange(from: string, to: string, worst: boolean): ExternalItem[] {
  const items: ExternalItem[] = [];
  for (const date of daysInRange(from, to)) {
    const parts = parseIsoDay(date);
    const weekday = parts ? new Date(parts.year, parts.month - 1, parts.day).getDay() : 1;
    const weekend = weekday === 0 || weekday === 6;
    items.push(
      {
        id: `mock-cal-${date}-standup`,
        source: "calendar",
        kind: "event",
        title: weekend ? "Weekend cover" : "Daily standup",
        at: localAt(date, 10, 30),
        end: localAt(date, 11, 0),
        allDay: false,
        detail: weekend ? "Check the overnight depots" : "Support team check-in",
        location: "Room 1",
        calendar: "Work",
      },
      {
        id: `mock-cal-${date}-call`,
        source: "calendar",
        kind: "event",
        title: "Client call",
        at: localAt(date, 14, 15),
        end: localAt(date, 14, 45),
        allDay: false,
        detail: "Weekly account and delivery review",
        location: "Zoom",
        calendar: "Work",
      },
    );
    if (worst) {
      items.push({
        id: `mock-cal-${date}-worst`,
        source: "calendar",
        kind: "event",
        title: WORST_EVENT,
        at: localAt(date, 15, 0),
        end: localAt(date, 16, 0),
        allDay: false,
        detail: WORST_EVENT,
        location: "Leeds depot and video call",
        calendar: "Work",
      });
    }
  }
  return items;
}

function githubItemsForRange(from: string, to: string): ExternalItem[] {
  const items: ExternalItem[] = [];
  for (const date of daysInRange(from, to)) {
    const parts = parseIsoDay(date);
    const dayNumber = parts ? parts.day : 1;
    const urlBase = `https://github.com/halden/portal`;
    items.push(
      {
        id: `mock-commit-${date}-1`,
        source: "github",
        kind: "commit",
        title: "HAL-482: trim depot codes",
        repo: "halden/portal",
        url: `${urlBase}/commit/mock-${date}-1`,
        at: localAt(date, 9, 15),
        end: null,
        allDay: false,
        detail: "Branch HAL-482-trim-depot-code. Cleared the trailing space before scanner sync retries.",
      },
      {
        id: `mock-commit-${date}-2`,
        source: "github",
        kind: "commit",
        title: "Tidy webhook retry backoff",
        repo: "halden/portal",
        url: `${urlBase}/commit/mock-${date}-2`,
        at: localAt(date, 11, 20),
        end: null,
        allDay: false,
        detail: "Small retry backoff cleanup with tests.",
      },
    );
    // A run of close commits, like a busy morning: shown as one grouped card.
    {
      const burst: [number, number, string][] = [
        [13, 16, "HAL-490: scanner retry queue"],
        [13, 17, "Fix flaky retry test"],
        [13, 24, "HAL-490: log retry reasons"],
        [13, 34, "Bump scanner client"],
        [13, 56, "HAL-490: drop duplicate batches"],
        [14, 1, "Tidy depot config loader"],
        [14, 9, "Readme: retry settings"],
      ];
      burst.forEach(([hour, minute, title], index) => {
        items.push({
          id: `mock-burst-${date}-${index}`,
          source: "github",
          kind: "commit",
          title,
          repo: "halden/scanner-sync",
          url: `https://github.com/halden/scanner-sync/commit/mock-${date}-${index}`,
          at: localAt(date, hour, minute),
          end: null,
          allDay: false,
          detail: null,
        });
      });
    }
    const kind =
      dayNumber % 3 === 0
        ? "pullRequestMerged"
        : dayNumber % 3 === 1
          ? "pullRequestOpened"
          : "pullRequestReviewed";
    items.push({
      id: `mock-pr-${date}-${kind}`,
      source: "github",
      kind,
      title: kind === "pullRequestMerged" ? "Route cache refresh" : "Invoice footer overlap",
      repo: kind === "pullRequestMerged" ? "halden/portal" : "brightwell/billing",
      url:
        kind === "pullRequestMerged"
          ? "https://github.com/halden/portal/pull/231"
          : "https://github.com/brightwell/billing/pull/88",
      at: localAt(date, 15, 5),
      end: null,
      allDay: false,
      detail:
        kind === "pullRequestMerged"
          ? "Keeps routes fresh across depots."
          : "Stops the footer clipping totals on long invoices.",
      number: kind === "pullRequestMerged" ? 231 : 88,
    });
  }
  return items;
}

function dueMs(offsetDays: number): number {
  const now = new Date();
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays);
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

const WORST_TASK_TITLE =
  "Prepare the weekly handover notes for the Leeds depot scanner rollout and the Brightwell invoice migration before Friday afternoon";

const WORST_TASK_NOTES =
  "Include the depot scanner figures, the revised delivery window, the list of waiting refrigerated pallets, " +
  "the vendor confirmations and the outstanding access requests for the new starters. ".repeat(3);

function makeLists(worst: boolean): GoogleTaskList[] {
  return [
    { id: "list-1", title: "My tasks" },
    { id: "list-2", title: "Work" },
    ...(worst
      ? [{ id: "list-3", title: "Work and personal errands for the Leeds depot team" }]
      : []),
  ];
}

function makeTasks(worst: boolean): Record<string, GoogleTask[]> {
  const now = Date.now();
  const task = (
    id: string,
    title: string,
    notes: string | null,
    due: number | null,
  ): GoogleTask => ({
    id,
    listId: "list-1",
    title,
    notes,
    due,
    completed: false,
    updated: now,
    webViewLink: `https://tasks.google.com/task/${id}`,
  });
  const list1: GoogleTask[] = [
    task(
      "t1",
      "Send weekly report",
      worst
        ? WORST_TASK_NOTES
        : "Include depot scanner figures and the revised delivery window for the Leeds rollout.",
      dueMs(0),
    ),
    task("t2", "Book train tickets", null, dueMs(1)),
    task("t3", "Renew domain", "Expires this week", dueMs(-1)),
    task("t4", "Review onboarding checklist", worst ? WORST_TASK_NOTES : "Two new starters", null),
    task("t5", worst ? WORST_TASK_TITLE : "Prepare Friday handover", "For the depot team", dueMs(4)),
    ...(worst
      ? [
          task("t6", WORST_TASK_TITLE, WORST_TASK_NOTES, dueMs(-3)),
          task("t7", "Order replacement scanner batteries", WORST_TASK_NOTES, dueMs(2)),
          task("t8", "Check Brightwell invoice totals", null, dueMs(8)),
          task("t9", "Archive last quarter's timesheets", WORST_TASK_NOTES, null),
          task("t10", "Call the Leeds depot manager", "Before 16:00", dueMs(0)),
          task("t11", "Update the support rota", WORST_TASK_NOTES, dueMs(15)),
          task("t12", "Sort out the shared drive permissions", null, dueMs(30)),
        ]
      : []),
  ];
  return {
    "list-1": list1,
    "list-2": [
      {
        id: "w1",
        listId: "list-2",
        title: "Prepare handover notes",
        notes: "For the Friday handover",
        due: dueMs(0),
        completed: false,
        updated: now,
        webViewLink: "https://tasks.google.com/task/w1",
      },
      {
        id: "w2",
        listId: "list-2",
        title: "Sort out expenses",
        notes: null,
        due: dueMs(2),
        completed: false,
        updated: now,
        webViewLink: "https://tasks.google.com/task/w2",
      },
    ],
    "list-3": worst
      ? [
          {
            id: "p1",
            listId: "list-3",
            title: "Pick up parcel",
            notes: "Before the depot closes",
            due: dueMs(1),
            completed: false,
            updated: now,
            webViewLink: "https://tasks.google.com/task/p1",
          },
        ]
      : [],
  };
}

export function createMockIntegrations({
  worst,
  params,
}: {
  worst: boolean;
  params: URLSearchParams;
}) {
  const githubParam = params.get("github");
  const calendarParam = params.get("calendar");
  const googleParam = params.get("google");
  let github: GitHubConnection | null =
    githubParam === "off"
      ? null
      : githubParam === "error"
        ? { login: "sam-okafor", lastSynced: Date.now() - 42 * 60_000, lastError: "GitHub rate limit reached, try again later" }
        : { login: "sam-okafor", lastSynced: Date.now() - 6 * 60_000, lastError: null };
  let calendar: CalendarConnection | null =
    calendarParam === "off"
      ? null
      : calendarParam === "error"
        ? {
            name: "Work",
            lastSynced: null,
            lastError: "That calendar link didn't work. Check it is the secret iCal address",
          }
        : { name: "Work", lastSynced: Date.now() - 2 * 60_000, lastError: null };
  let google: GoogleConnection | null =
    googleParam === "off"
      ? null
      : googleParam === "revoked"
        ? { lastSynced: Date.now() - 90 * 60_000, lastError: "Sign in again", needsSignIn: true }
        : googleParam === "error"
          ? { lastSynced: Date.now() - 90 * 60_000, lastError: "Can't reach Google", needsSignIn: false }
          : { lastSynced: Date.now() - 4 * 60_000, lastError: null, needsSignIn: false };
  let clientId: string | null = params.get("clientId");
  let clientSecret: string | null = null;
  const lists = makeLists(worst);
  const tasks = makeTasks(worst);
  const failWrites = params.get("tasks") === "fail";
  const emptyTasks = params.get("tasks") === "empty";

  const handle = async (cmd: string, p: Record<string, unknown>): Promise<unknown | undefined> => {
    switch (cmd) {
      case "github_connection":
        return github ? copy(github) : null;
      case "connect_github": {
        await delay(450);
        const token = typeof p.token === "string" ? p.token.trim() : "";
        if (token === "") throw invalid("A GitHub token is needed");
        if (token === "bad") throw auth("GitHub rejected that token");
        github = { login: "sam-okafor", lastSynced: Date.now(), lastError: null };
        emitIntegrationsChanged();
        return copy(github);
      }
      case "disconnect_github":
        await delay(250);
        github = null;
        emitIntegrationsChanged();
        return null;
      case "calendar_connection":
        return calendar ? copy(calendar) : null;
      case "connect_calendar": {
        await delay(450);
        const address = typeof p.address === "string" ? p.address.trim() : "";
        if (address === "") throw invalid("A calendar address is needed");
        if (!address.startsWith("https://") && !address.startsWith("http://127.0.0.1")) {
          throw invalid("Use the https address from Google Calendar's secret iCal setting");
        }
        if (address.includes("bad")) {
          throw invalid("That link isn't a Google Calendar iCal feed");
        }
        calendar = { name: "Work", lastSynced: Date.now(), lastError: null };
        emitIntegrationsChanged();
        return copy(calendar);
      }
      case "disconnect_calendar":
        await delay(250);
        calendar = null;
        emitIntegrationsChanged();
        return null;
      case "google_connection":
        return google ? copy(google) : null;
      case "google_client_id":
        return clientId && clientId.trim() !== "" ? clientId.trim() : null;
      case "set_google_client_id": {
        const value = typeof p.clientId === "string" ? p.clientId.trim() : "";
        clientId = value === "" ? null : value;
        return clientId;
      }
      case "set_google_client_secret": {
        const value = typeof p.clientSecret === "string" ? p.clientSecret.trim() : "";
        clientSecret = value === "" ? null : value;
        return null;
      }
      case "google_sign_in": {
        await delay(600);
        if (!clientId || clientId.trim() === "") {
          throw invalid("Add a Google OAuth client ID first");
        }
        if (clientId.trim() === "bad" || clientSecret === "bad") {
          throw auth("Google rejected the OAuth client ID or client secret");
        }
        google = { lastSynced: Date.now(), lastError: null, needsSignIn: false };
        emitIntegrationsChanged();
        return copy(google);
      }
      case "cancel_google_sign_in":
        return null;
      case "disconnect_google":
        await delay(250);
        google = null;
        emitIntegrationsChanged();
        return null;
      case "google_task_lists":
        return copy(lists);
      case "google_tasks": {
        const listId = typeof p.listId === "string" ? p.listId : "";
        return emptyTasks ? [] : copy(tasks[listId] ?? []);
      }
      case "set_task_completed": {
        await delay(250);
        const listId = typeof p.listId === "string" ? p.listId : "";
        const taskId = typeof p.taskId === "string" ? p.taskId : "";
        const completed = p.completed === true;
        if (failWrites) throw network("Can't reach Google");
        const list = tasks[listId] ?? [];
        const found = list.find((item) => item.id === taskId);
        if (!found) throw invalid("That task no longer exists");
        found.completed = completed;
        found.updated = Date.now();
        emitIntegrationsChanged();
        return copy(found);
      }
      case "calendar_events": {
        const from = typeof p.from === "string" ? p.from : "";
        const to = typeof p.to === "string" ? p.to : "";
        return copy(calendarItemsForRange(from, to, worst));
      }
      case "github_activity": {
        const from = typeof p.from === "string" ? p.from : "";
        const to = typeof p.to === "string" ? p.to : "";
        return copy(githubItemsForRange(from, to));
      }
      default:
        return undefined;
    }
  };

  return { handle };
}
