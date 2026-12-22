import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CacheChanged, Ticket, UserRef } from "../bindings";

const mocks = vi.hoisted(() => ({
  appInfo: vi.fn(),
  ticket: vi.fn(),
  refreshTicket: vi.fn(),
  openInJira: vi.fn(),
  openExternal: vi.fn(),
  ticketTempo: vi.fn(() =>
    Promise.resolve({ status: "ok", data: { connected: false, totalSeconds: 0, entries: [] } }),
  ),
  ticketChildren: vi.fn(),
  ticketFields: vi.fn(),
  listen: vi.fn(),
  uiStore: new Map<string, unknown>(),
  quickActions: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    appInfo: mocks.appInfo,
    ticket: mocks.ticket,
    refreshTicket: mocks.refreshTicket,
    openInJira: mocks.openInJira,
    openExternal: mocks.openExternal,
    ticketTempo: mocks.ticketTempo,
    ticketChildren: mocks.ticketChildren,
    ticketFields: mocks.ticketFields,
    quickActions: mocks.quickActions,
  },
  events: { cacheChanged: { listen: mocks.listen } },
}));

vi.mock("../data/hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../data/hooks")>();
  const React = await import("react");
  return {
    ...actual,
    useUiState: (key: string, fallback: unknown) => {
      const [value, setValue] = React.useState(() =>
        mocks.uiStore.has(key) ? mocks.uiStore.get(key) : fallback,
      );
      const set = (next: unknown) => {
        const resolved =
          typeof next === "function"
            ? (next as (previous: unknown) => unknown)(value)
            : next;
        mocks.uiStore.set(key, resolved);
        setValue(resolved);
      };
      return [value, set, true];
    },
    useSpaces: () => ({ data: [], loading: false, error: null, reload: () => {} }),
  };
});

vi.mock("./actions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./actions")>();
  return {
    ...actual,
    Composer: () => <div className="composer" data-testid="composer" />,
  };
});

import { AppShell } from "../shell/AppShell";
import { formatActivityTime, formatFullTime, formatRelativeTime } from "./format";
import { TicketView } from "./TicketView";

const DAY = 86_400_000;
const HOUR = 3_600_000;

const MARK: UserRef = {
  accountId: "client-1",
  displayName: "Mark Daley",
  kind: "customer",
};
const PRIYA: UserRef = {
  accountId: "acc-priya",
  displayName: "Priya Nandakumar",
  kind: "atlassian",
};
const AISHA: UserRef = {
  accountId: "acc-aisha",
  displayName: "Aisha Khan",
  kind: "atlassian",
};
const ME: UserRef = {
  accountId: "me",
  displayName: "Sam Okafor",
  kind: "atlassian",
};

function para(text: string): string {
  return JSON.stringify({
    type: "doc",
    version: 1,
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
}

function makeTicket(overrides: Partial<Ticket> = {}): Ticket {
  const now = Date.now();
  const created = now - 3 * DAY;
  const updated = now - HOUR;
  const base: Ticket = {
    issue: {
      id: "issue-hal-482",
      key: "HAL-482",
      spaceKey: "HAL",
      summary: "Pallet scanner sync failing at Leeds depot",
      status: { id: "3", name: "Waiting for support", category: "inProgress" },
      priority: { id: "p2", name: "High" },
      assignee: ME,
      reporter: MARK,
      requestType: "Something's broken",
      labels: ["support", "scanner"],
      resolution: null,
      components: [],
      fixVersions: [],
      dueDate: null,
      requestParticipants: [],
      approvers: [],
      organizations: [],
      descriptionAdf: para("Description body"),
      created,
      updated,
    },
    space: {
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
    },
    comments: [
      {
        id: "c1",
        issueId: "issue-hal-482",
        author: MARK,
        bodyAdf: para("Client asks for an update"),
        bodyText: "Client asks for an update",
        public: true,
        created: created + DAY,
        updated: created + DAY,
      },
      {
        id: "c2",
        issueId: "issue-hal-482",
        author: PRIYA,
        bodyAdf: para("Team public reply"),
        bodyText: "Team public reply",
        public: true,
        created: created + 2 * DAY,
        updated: created + 2 * DAY,
      },
      {
        id: "c3",
        issueId: "issue-hal-482",
        author: PRIYA,
        bodyAdf: para("Internal note body"),
        bodyText: "Internal note body",
        public: false,
        created: updated - HOUR,
        updated: updated - HOUR,
      },
    ],
    changelog: [
      {
        id: "chg-1",
        issueId: "issue-hal-482",
        author: PRIYA,
        created: created + 12 * HOUR,
        items: [{ field: "status", from: "Open", to: "Waiting for support" }],
      },
      {
        id: "chg-2",
        issueId: "issue-hal-482",
        author: AISHA,
        created: created + 18 * HOUR,
        items: [{ field: "priority", from: "Medium", to: "High" }],
      },
    ],
    attachments: [],
    isRequest: true,
    fetchedAt: now,
    customFields: [],
    url: "https://halden.atlassian.net/browse/HAL-482",
  };
  return {
    ...base,
    ...overrides,
    issue: { ...base.issue, ...(overrides.issue ?? {}) },
  };
}

function renderTicket(ticket: Ticket | null = makeTicket(), key = ticket?.issue.key ?? "HAL-482") {
  const result = render(
    <AppShell sections={[]} activeId={`ticket:${key}`} onSelect={() => {}} onAction={() => {}}>
      <TicketView ticketKey={key} me="me" meName="Sam Okafor" />
    </AppShell>,
  );
  return result;
}

let listener: ((event: { payload: CacheChanged }) => void) | null = null;
let unlisten: ReturnType<typeof vi.fn>;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  mocks.appInfo.mockReset();
  mocks.appInfo.mockResolvedValue({ status: "ok", data: { version: "0.1.0", platform: "macos" } });
  mocks.ticket.mockReset();
  mocks.refreshTicket.mockReset();
  mocks.openInJira.mockReset();
  mocks.openExternal.mockReset();
  mocks.listen.mockReset();
  mocks.ticketChildren.mockReset();
  mocks.ticketFields.mockReset();
  mocks.ticketFields.mockResolvedValue({ status: "ok", data: { fields: [] } });
  mocks.quickActions.mockReset();
  mocks.quickActions.mockResolvedValue({
    status: "ok",
    data: { version: 2, presets: [] },
  });
  mocks.uiStore.clear();
  listener = null;
  unlisten = vi.fn();
  // The ticket page and its Tempo band both listen; deliver to every listener.
  const listeners: ((event: { payload: CacheChanged }) => void)[] = [];
  mocks.listen.mockImplementation((cb: (event: { payload: CacheChanged }) => void) => {
    listeners.push(cb);
    listener = (event) => listeners.forEach((l) => l(event));
    return Promise.resolve(unlisten);
  });
  mocks.openInJira.mockResolvedValue({ status: "ok", data: null });
  mocks.openExternal.mockResolvedValue({ status: "ok", data: null });
  mocks.ticket.mockResolvedValue({ status: "ok", data: makeTicket() });
  mocks.refreshTicket.mockResolvedValue({ status: "ok", data: makeTicket() });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function collapseToEmpty(reducedMotion: boolean) {
    let resolveRefresh!: (value: { status: "ok"; data: Ticket }) => void;
    const pending = new Promise<{ status: "ok"; data: Ticket }>((resolve) => {
      resolveRefresh = resolve;
    });
    mocks.refreshTicket.mockReturnValue(pending);
    const media = vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: reducedMotion && query.includes("reduce"),
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
          onchange: null,
          dispatchEvent: () => false,
        }) as MediaQueryList,
    );
    onTestFinished(() => media.mockRestore());
    mocks.uiStore.set("ticketActivity", { filter: "replies", order: "newest" });
    const cached = { ...makeTicket(), comments: [], fetchedAt: null };
    mocks.ticket.mockResolvedValue({ status: "ok", data: cached });
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const height = this.classList.contains("tk-msgs-skel")
        ? 300
        : this.classList.contains("msgs-empty")
          ? 47
          : 0;
      return { top: 0, bottom: height, height, width: 500, left: 0, right: 500 } as DOMRect;
    });
    const { container } = renderTicket(cached);
    await waitFor(() => {
      expect(container.querySelector(".tk-msgs-skel")).not.toBeNull();
    });
    expect(container.querySelector(".tk-msgs-empty")).toBeNull();

    const fresh = { ...makeTicket(), comments: [], changelog: [] };
    await act(async () => {
      resolveRefresh({ status: "ok", data: fresh });
      await pending;
    });
    await waitFor(() => expect(container.querySelector(".tk-msgs-empty")).not.toBeNull());
    expect(container.querySelector(".tk-msgs-skel")).toBeNull();
    expect(container.querySelector(".tk-msgs-empty")?.textContent).toBe("No activity to show.");
    const heights: string[] = [];
    if (!reducedMotion) {
      // Shrinks from the outlines' height to the message's, then lets go.
      await waitFor(() => {
        const area = container.querySelector<HTMLElement>(".msgs.msgs-collapsing");
        if (area) heights.push(area.style.height);
        expect(area?.style.height).toBe("47px");
      });
      await waitFor(() => expect(container.querySelector(".msgs-collapsing")).toBeNull(), { timeout: 2000 });
    } else {
      await flush();
    }
    expect(container.querySelector(".msgs-collapsing")).toBeNull();
    expect(container.querySelector<HTMLElement>(".msgs")?.style.height).toBe("");
    rect.mockRestore();
    return heights;
  }

describe("TicketView loading and header", () => {
  it("shows the Space from the hint while the ticket loads, so the header keeps its shape", async () => {
    mocks.ticket.mockReturnValue(new Promise(() => {}));
    const hint = makeTicket().space ?? undefined;
    const { container } = render(
      <AppShell sections={[]} activeId="ticket:HAL-482" onSelect={() => {}} onAction={() => {}}>
        <TicketView ticketKey="HAL-482" me="me" meName="Sam Okafor" spaceHint={hint} />
      </AppShell>,
    );
    await flush();
    expect(container.querySelector(".tk-space")?.textContent).toBe("Halden Logistics");
    expect(container.querySelector(".logo")?.textContent).toBe("H");
    expect(container.querySelector(".tk-r2")).not.toBeNull();
  });

  it("shows loading outlines in the body and header with no cached ticket", async () => {
    mocks.ticket.mockReturnValue(new Promise(() => {}));
    const { container } = renderTicket();
    await flush();
    const refresh = container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]');
    expect(refresh?.querySelector(".spin")).not.toBeNull();
    expect(refresh?.disabled).toBe(true);
    const body = container.querySelector<HTMLElement>(".tk-body.tk-skel");
    expect(body).not.toBeNull();
    expect(body?.getAttribute("aria-busy")).toBe("true");
    expect(body?.classList.contains("still")).toBe(false);
    expect(body?.textContent).toBe("");
    expect(body?.querySelectorAll(".tk-msg-skel")).toHaveLength(3);
    expect(container.querySelector(".msg")).toBeNull();
    expect(container.querySelector(".event")).toBeNull();
    expect(container.querySelector(".apphead .tk-head .spin")).not.toBeNull();
    expect(container.querySelector(".apphead .tk-r1 .tk-title-skel")).not.toBeNull();
    const rows = container.querySelector(".apphead .tk-head .tk-r2");
    expect(rows?.querySelectorAll(".tk-o.pill")).toHaveLength(5);
    expect(rows?.textContent).toBe("");
  });

  it("stops the outline pulse when loading fails with nothing cached", async () => {
    mocks.ticket.mockResolvedValue({ status: "ok", data: null });
    mocks.refreshTicket.mockResolvedValue({ status: "error", error: { kind: "network" } });
    const { container } = renderTicket();
    await flush();
    await flush();
    expect(container.querySelector(".tk-body.tk-skel.still")).not.toBeNull();
  });

  it("shows the cached ticket immediately while refreshing, then swaps the spinner back", async () => {
    let resolveRefresh!: (value: { status: "ok"; data: Ticket }) => void;
    const pending = new Promise<{ status: "ok"; data: Ticket }>((resolve) => {
      resolveRefresh = resolve;
    });
    mocks.refreshTicket.mockReturnValue(pending);
    const cached = makeTicket();
    mocks.ticket.mockResolvedValue({ status: "ok", data: cached });
    const { container } = renderTicket(cached);
    await waitFor(() => {
      expect(container.querySelector(".tk-title")?.textContent).toContain("Pallet scanner");
    });
    const refresh = container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]');
    expect(refresh?.querySelector(".spin")).not.toBeNull();
    expect(container.querySelector(".msg.from-client")).not.toBeNull();
    expect(container.querySelector(".tk-body-empty")).toBeNull();

    const fresh = makeTicket();
    fresh.issue.summary = "Fresh title after refresh";
    await act(async () => {
      resolveRefresh({ status: "ok", data: fresh });
      await pending;
    });
    expect(container.querySelector(".tk-title")?.textContent).toBe("Fresh title after refresh");
    expect(refresh?.querySelector(".spin")).toBeNull();
    expect(refresh?.querySelector(".ico")).not.toBeNull();
    expect(refresh?.disabled).toBe(false);
  });

  it("shows comment outlines when the cached ticket has no comments before its first full fetch", async () => {
    let resolveRefresh!: (value: { status: "ok"; data: Ticket }) => void;
    const pending = new Promise<{ status: "ok"; data: Ticket }>((resolve) => {
      resolveRefresh = resolve;
    });
    mocks.refreshTicket.mockReturnValue(pending);
    const cached = { ...makeTicket(), comments: [], fetchedAt: null };
    mocks.ticket.mockResolvedValue({ status: "ok", data: cached });
    const { container } = renderTicket(cached);
    await waitFor(() => {
      expect(container.querySelector(".tk-title")?.textContent).toContain("Pallet scanner");
    });
    const outlines = container.querySelector(".tk-msgs-skel");
    expect(outlines?.getAttribute("aria-label")).toBe("Loading comments");
    expect(outlines?.querySelectorAll(".tk-msg-skel")).toHaveLength(3);
    expect(container.querySelector(".msg")).toBeNull();
    expect(container.querySelector(".tk-desc")).not.toBeNull();

    await act(async () => {
      resolveRefresh({ status: "ok", data: makeTicket() });
      await pending;
    });
    expect(container.querySelector(".tk-msgs-skel")).toBeNull();
    expect(container.querySelector(".msgs.msgs-reveal .msg")).not.toBeNull();
  });

  it("keeps cached comments without outlines or a fade once a ticket has been fetched", async () => {
    mocks.refreshTicket.mockReturnValue(new Promise(() => {}));
    const { container } = renderTicket(makeTicket());
    await waitFor(() => {
      expect(container.querySelector(".msg")).not.toBeNull();
    });
    expect(container.querySelector(".tk-msgs-skel")).toBeNull();
    expect(container.querySelector(".msgs-reveal")).toBeNull();
  });

  it("collapses the comment outlines to No activity to show when the fetch ends empty", async () => {
    const heights = await collapseToEmpty(false);
    expect(heights).toContain("47px");
  });

  it("swaps the outlines for No activity to show without animating when motion is reduced", async () => {
    expect(await collapseToEmpty(true)).toEqual([]);
  });

  it("drops the comment outlines when the first fetch fails", async () => {
    mocks.refreshTicket.mockResolvedValue({ status: "error", error: { kind: "network" } });
    mocks.uiStore.set("ticketActivity", { filter: "replies", order: "newest" });
    const cached = { ...makeTicket(), comments: [], fetchedAt: null };
    mocks.ticket.mockResolvedValue({ status: "ok", data: cached });
    const { container } = renderTicket(cached);
    await waitFor(() => {
      expect(container.querySelector(".tk-title")?.textContent).toContain("Pallet scanner");
    });
    await flush();
    await flush();
    expect(container.querySelector(".tk-msgs-skel")).toBeNull();
    // The activity was never loaded, so it isn't called empty.
    await waitFor(() =>
      expect(container.querySelector(".tk-msgs-empty")?.textContent).toBe("Couldn't load activity."),
    );
  });

  it("refreshes on button press and calls openInJira, with no ticket Back button", async () => {
    const { container } = renderTicket();
    await waitFor(() => expect(container.querySelector(".msg")).not.toBeNull());
    const refresh = container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]');
    let resolveRefresh!: (value: { status: "ok"; data: Ticket }) => void;
    mocks.refreshTicket.mockReturnValue(
      new Promise((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    fireEvent.click(refresh as HTMLButtonElement);
    expect(refresh?.querySelector(".spin")).not.toBeNull();
    expect(mocks.refreshTicket).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolveRefresh({ status: "ok", data: makeTicket() });
      await Promise.resolve();
    });
    expect(refresh?.querySelector(".spin")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open in Jira" }));
    expect(mocks.openInJira).toHaveBeenCalledWith("HAL-482");
    expect(container.querySelector(".tk-head .tk-r1 button[aria-label='Back']")).toBeNull();
  });

  it("shows errors as a single warn tag in the header", async () => {
    mocks.refreshTicket.mockResolvedValue({
      status: "error",
      error: { kind: "network", message: "offline" },
    });
    const { container } = renderTicket();
    await waitFor(() => {
      expect(container.querySelector(".tk-head .tag.warn")?.textContent).toBe("Can't reach Jira");
    });
    expect(container.querySelectorAll(".tk-head .tag.warn")).toHaveLength(1);
    expect(container.querySelector("dialog")).toBeNull();
  });

  it("renders the two-row tinted header, fields, description and rail details", async () => {
    const { container } = renderTicket();
    await waitFor(() => expect(container.querySelector(".apphead .tk-head")).not.toBeNull());
    expect(container.querySelector(".tk-content .tk-head")).toBeNull();
    const apphead = container.querySelector<HTMLElement>(".apphead");
    expect(apphead?.classList.contains("tinted")).toBe(true);
    expect(apphead?.style.getPropertyValue("--c")).toBe("#e4572e");
    expect(apphead?.querySelector(".tk-head .tk-r2")).not.toBeNull();
    expect(apphead?.querySelector(".tk-head .tk-r2")?.getAttribute("data-tauri-drag-region")).toBe("false");
    const root = container.querySelector<HTMLElement>(".tk-content");
    expect(root?.style.getPropertyValue("--c")).toBe("#e4572e");
    const head = container.querySelector(".apphead .tk-head");
    expect(head?.querySelector(".logo")?.textContent).toBe("H");
    expect(head?.querySelector(".tk-space")?.textContent).toBe("Halden Logistics");
    expect(head?.querySelector(".key")?.textContent).toBe("HAL-482");
    expect(head?.querySelector(".tk-title")?.textContent).toBe(
      "Pallet scanner sync failing at Leeds depot",
    );
    expect(head?.querySelector(".tk-title")?.getAttribute("title")).toBe(
      "Pallet scanner sync failing at Leeds depot",
    );
    expect(head?.querySelector(".fbtn.st")?.textContent).toBe("Waiting for support");
    expect(head?.querySelector(".tk-r2")?.textContent).toContain("PriorityHigh");
    expect(head?.querySelectorAll(".fbtn")[2]?.textContent).toContain("Assignee");
    expect(head?.querySelectorAll(".fbtn")[2]?.querySelector(".v")?.textContent).toBe("You");
    expect(head?.querySelector(".fbtn.ro")?.textContent).toContain("Something's broken");
    expect(head?.querySelector(".fbtn.ro")?.tagName).toBe("SPAN");

    const flow = container.querySelector(".flow");
    expect(flow?.querySelector(".tk-desc")?.textContent).toContain("Description body");
    expect(flow?.querySelector(".tk-desc")?.textContent).toContain("Description");
    expect(flow?.querySelectorAll(".msg.from-client")).toHaveLength(1);
    expect(flow?.querySelector(".act-h h2")?.textContent).toBe("Activity");

    const dl = container.querySelector(".rail .dl");
    const text = dl?.textContent ?? "";
    expect(text).toContain("Reporter");
    expect(text).toContain("Mark Daley");
    expect(text).toContain("Halden Logistics");
    expect(text).toContain("Request type");
    expect(text).toContain("Something's broken");
    expect(text).toContain("Labels");
    expect(text).toContain("support");
    expect(text).toContain("scanner");
    expect(text).toContain("Resolution");
    expect(text).toContain("None");
    expect(text).toContain("Space");
  });

  it("shows None for missing rail values", async () => {
    const ticket = makeTicket();
    ticket.issue.reporter = null;
    ticket.issue.requestType = null;
    ticket.issue.labels = [];
    ticket.issue.resolution = "Fixed";
    mocks.ticket.mockResolvedValue({ status: "ok", data: ticket });
    mocks.refreshTicket.mockResolvedValue({ status: "ok", data: ticket });
    const { container } = renderTicket(ticket);
    await waitFor(() => expect(container.querySelector(".rail .dl")).not.toBeNull());
    const dd = Array.from(container.querySelectorAll(".rail .dl dd"));
    expect(dd[0]?.textContent).toBe("None");
    expect(dd[1]?.textContent).toBe("None");
    expect(dd[4]?.textContent).toBe("None");
    expect(dd[5]?.textContent).toBe("Fixed");
  });
});

describe("TicketView activity", () => {
  it("styles customer, team and internal messages differently in lines by default", async () => {
    const { container } = renderTicket();
    await waitFor(() => expect(container.querySelector(".msg.internal")).not.toBeNull());
    expect(container.querySelector(".msgs.lines")).not.toBeNull();
    const client = container.querySelector(".msg.from-client");
    expect(client?.textContent).toContain("Mark Daley");
    expect(client?.querySelector(".client")?.textContent).toBe("Halden Logistics");
    expect(client?.querySelector(".av.cl")).not.toBeNull();

    const internal = container.querySelector(".msg.internal");
    expect(internal?.querySelector(".tag.warn")?.textContent).toBe("Internal");
    expect(internal?.textContent).toContain("Internal note body");

    const ours = container.querySelector(".msg.ours");
    expect(ours?.textContent).toContain("Team public reply");

    const times = container.querySelectorAll(".msg-h .tk-time");
    expect(times.length).toBeGreaterThan(0);
    for (const time of Array.from(times)) {
      expect(time.tagName).toBe("BUTTON");
      expect(time.getAttribute("type")).toBe("button");
      expect(time.getAttribute("title")).toMatch(/\d{2}:\d{2}$/);
    }
  });

  it("defaults to lines when ticketMessages is unset", async () => {
    const { container } = renderTicket();
    await waitFor(() => expect(container.querySelector(".msgs.lines")).not.toBeNull());
    expect(container.querySelector(".msgs.lines .msg.from-client")).not.toBeNull();
    expect(container.querySelector(".msgs.lines .msg.internal")).not.toBeNull();
    expect(container.querySelector(".msgs.lines .msg.ours")).not.toBeNull();
    expect(container.querySelectorAll(".event").length).toBeGreaterThan(0);
  });

  it("uses cards when ticketMessages is cards", async () => {
    mocks.uiStore.set("ticketMessages", "cards");
    const { container } = renderTicket();
    await waitFor(() => expect(container.querySelector(".msg.internal")).not.toBeNull());
    expect(container.querySelector(".msgs.lines")).toBeNull();
    expect(container.querySelector(".msg.from-client .client")?.textContent).toBe("Halden Logistics");
    expect(container.querySelector(".msg.internal .tag.warn")?.textContent).toBe("Internal");
    expect(container.querySelector(".msg.ours")).not.toBeNull();
  });

  it("renders the description, events and created event in time order", async () => {
    const { container } = renderTicket();
    await waitFor(() => expect(container.querySelector(".msg.internal")).not.toBeNull());
    const msgs = container.querySelector(".msgs");
    const kinds = Array.from(msgs?.children ?? []).map((el) => el.className);
    expect(kinds.filter((c) => c.includes("msg")).length).toBe(3);
    expect(kinds.filter((c) => c === "event").length).toBe(3);
    const text = msgs?.textContent ?? "";
    expect(text).toContain("Mark Daley created the ticket");
    expect(text).toContain("Priya Nandakumar set the status to");
    expect(text).toContain("Aisha Khan changed priority from Medium to High");
    const statusPill = container.querySelector(".event .status");
    expect(statusPill?.textContent).toBe("Waiting for support");
    expect(statusPill?.getAttribute("style")).toContain("--sc");
    expect(text).not.toContain("Description body");
    expect(text).toContain("Internal note body");
    expect(container.querySelector(".tk-desc")?.textContent).toContain("Description body");
  });

  it("keeps the description first and the docked composer last in both orders", async () => {
    const { container } = renderTicket();
    await waitFor(() => expect(container.querySelector(".tk-desc")).not.toBeNull());
    const flow = () => container.querySelector(".flow") as HTMLElement;
    const classes = () => Array.from(flow().children).map((el) => el.className);
    expect(classes()).toEqual(["tk-desc", "act-h", "msgs lines", "composer-dock"]);
    expect(flow().firstElementChild?.className).toBe("tk-desc");
    expect(flow().querySelector(".tk-desc")?.textContent).toContain("Description body");

    fireEvent.click(screen.getByRole("button", { name: /Newest/ }));
    expect(classes()).toEqual(["tk-desc", "act-h", "msgs lines", "composer-dock"]);
    expect(flow().firstElementChild?.className).toBe("tk-desc");
  });

  it("renders a compact No description box when the description is missing", async () => {
    const base = makeTicket();
    const ticket = makeTicket({ issue: { ...base.issue, descriptionAdf: null } });
    mocks.ticket.mockResolvedValue({ status: "ok", data: ticket });
    mocks.refreshTicket.mockResolvedValue({ status: "ok", data: ticket });
    const { container } = renderTicket(ticket);
    await waitFor(() => expect(container.querySelector(".tk-desc")).not.toBeNull());
    const desc = container.querySelector(".tk-desc");
    expect(desc?.classList.contains("empty")).toBe(true);
    expect(desc?.textContent).toContain("Description");
    expect(desc?.querySelector(".tk-desc-empty")?.textContent).toBe("No description");
    expect(desc?.querySelector(".tk-desc-b")).toBeNull();
    expect(container.querySelector(".msgs")?.textContent).not.toContain("Description");
  });

  it("filters All, Replies, Internal and History without moving the description", async () => {
    const { container } = renderTicket();
    await waitFor(() => expect(container.querySelector(".msg.internal")).not.toBeNull());
    const button = (name: string) => screen.getByRole("button", { name });
    const desc = () => container.querySelector(".tk-desc");
    const descInList = () => container.querySelector(".msgs")?.textContent?.includes("Description body");
    expect(desc()?.textContent).toContain("Description body");

    fireEvent.click(button("Internal"));
    expect(container.querySelectorAll(".msg")).toHaveLength(1);
    expect(container.querySelector(".msg.internal")).not.toBeNull();
    expect(container.querySelector(".event")).toBeNull();
    expect(desc()?.textContent).toContain("Description body");
    expect(descInList()).toBe(false);
    expect(mocks.uiStore.get("ticketActivity")).toEqual({ filter: "internal", order: "newest" });

    fireEvent.click(button("Replies"));
    // Replies shows all messages, internal notes included.
    expect(container.querySelector(".msg.internal")).not.toBeNull();
    expect(container.querySelectorAll(".msg")).toHaveLength(3);
    expect(desc()?.textContent).toContain("Description body");
    expect(descInList()).toBe(false);
    expect(container.querySelector(".event")).toBeNull();

    fireEvent.click(button("History"));
    expect(container.querySelector(".msg")).toBeNull();
    expect(container.querySelector(".msgs.history")).not.toBeNull();
    expect(container.querySelectorAll(".event")).toHaveLength(3);
    expect(desc()?.textContent).toContain("Description body");
    expect(descInList()).toBe(false);

    fireEvent.click(button("All"));
    expect(container.querySelectorAll(".msg")).toHaveLength(3);
    expect(container.querySelectorAll(".event")).toHaveLength(3);
    expect(container.querySelector(".msgs.history")).toBeNull();
    expect(desc()?.textContent).toContain("Description body");
    expect(descInList()).toBe(false);
  });

  it("toggles order without moving the composer, and persists across tickets", async () => {
    const first = renderTicket();
    await waitFor(() => expect(first.container.querySelector(".msg")).not.toBeNull());
    const flow = () => first.container.querySelector(".flow") as HTMLElement;
    expect(Array.from(flow().children).map((el) => el.className)).toEqual([
      "tk-desc",
      "act-h",
      "msgs lines",
      "composer-dock",
    ]);
    expect(first.container.querySelector('[data-testid="composer"]')).not.toBeNull();
    expect(flow().querySelector('[data-testid="composer"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Newest/ }));
    expect(Array.from(flow().children).map((el) => el.className)).toEqual([
      "tk-desc",
      "act-h",
      "msgs lines",
      "composer-dock",
    ]);
    expect(screen.getByRole("button", { name: /Oldest/ })).toBeTruthy();
    expect(mocks.uiStore.get("ticketActivity")).toEqual({ filter: "all", order: "oldest" });

    fireEvent.click(screen.getByRole("button", { name: "Internal" }));
    expect(mocks.uiStore.get("ticketActivity")).toEqual({ filter: "internal", order: "oldest" });
    first.unmount();

    const second = renderTicket(makeTicket({ issue: { ...makeTicket().issue, key: "BRT-101" } }), "BRT-101");
    await waitFor(() => expect(second.container.querySelector(".msg")).not.toBeNull());
    expect(screen.getByRole("button", { name: "Internal" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: /Oldest/ })).toBeTruthy();
    const secondFlow = Array.from(second.container.querySelector(".flow")?.children ?? []).map(
      (el) => el.className,
    );
    expect(secondFlow[secondFlow.length - 1]).toBe("composer-dock");
  });

  it("uses Comments and hides Internal for non-request issues", async () => {
    mocks.uiStore.set("ticketActivity", { filter: "internal", order: "newest" });
    const ticket = makeTicket({ isRequest: false });
    mocks.ticket.mockResolvedValue({ status: "ok", data: ticket });
    mocks.refreshTicket.mockResolvedValue({ status: "ok", data: ticket });
    const { container } = renderTicket(ticket);
    await waitFor(() => expect(container.querySelector(".msg")).not.toBeNull());
    expect(screen.queryByRole("button", { name: "Internal" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Replies" })).toBeNull();
    expect(screen.getByRole("button", { name: "Comments" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "All" }).getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".msg.internal")).toBeNull();
    expect(container.querySelectorAll(".msg")).toHaveLength(3);
    expect(secondFlowStart(container)).toBe("tk-desc");

    fireEvent.click(screen.getByRole("button", { name: "Comments" }));
    expect(container.querySelectorAll(".msg")).toHaveLength(3);
    expect(mocks.uiStore.get("ticketActivity")).toEqual({ filter: "replies", order: "newest" });
  });

  it("keeps Replies and Internal for a service-desk ticket without a request type", async () => {
    const base = makeTicket();
    const ticket = makeTicket({
      isRequest: true,
      issue: { ...base.issue, requestType: null },
    });
    mocks.ticket.mockResolvedValue({ status: "ok", data: ticket });
    mocks.refreshTicket.mockResolvedValue({ status: "ok", data: ticket });
    const { container } = renderTicket(ticket);
    await waitFor(() => expect(container.querySelector(".msg.internal")).not.toBeNull());
    expect(screen.getByRole("button", { name: "Replies" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Internal" })).toBeTruthy();
    expect(container.querySelector(".rail .dl")?.textContent).toContain("None");

    fireEvent.click(screen.getByRole("button", { name: "Internal" }));
    expect(container.querySelectorAll(".msg")).toHaveLength(1);
    expect(container.querySelector(".msg.internal")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Replies" }));
    expect(container.querySelectorAll(".msg")).toHaveLength(3);
    expect(container.querySelector(".event")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(container.querySelectorAll(".msg")).toHaveLength(0);
    expect(container.querySelectorAll(".event")).toHaveLength(3);
  });

  it("shows No activity to show for a filter with nothing in it", async () => {
    mocks.uiStore.set("ticketActivity", { filter: "internal", order: "newest" });
    const base = makeTicket();
    const ticket = makeTicket({
      comments: base.comments.filter((comment) => comment.public),
    });
    mocks.ticket.mockResolvedValue({ status: "ok", data: ticket });
    mocks.refreshTicket.mockResolvedValue({ status: "ok", data: ticket });
    const { container } = renderTicket(ticket);
    await waitFor(() =>
      expect(container.querySelector(".tk-msgs-empty")?.textContent).toBe(
        "No activity to show.",
      ),
    );
    const empty = container.querySelector(".msgs.msgs-empty");
    expect(empty?.classList.contains("lines")).toBe(true);
    expect(container.querySelector(".msg")).toBeNull();
    expect(container.querySelector(".tk-desc")).not.toBeNull();
    expect(container.querySelector(".composer-dock")).not.toBeNull();
    expect(container.querySelector(".msgs-reveal")).toBeNull();
    // Switching to All brings the messages back without the empty state.
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(container.querySelector(".tk-msgs-empty")).toBeNull();
    expect(container.querySelectorAll(".msg")).toHaveLength(2);
  });

  it("reloads from cache on cacheChanged when keys include this ticket", async () => {
    const initial = makeTicket();
    const reloaded = makeTicket();
    reloaded.comments = [
      ...reloaded.comments,
      {
        id: "c4",
        issueId: "issue-hal-482",
        author: MARK,
        bodyAdf: para("Reloaded comment"),
        bodyText: "Reloaded comment",
        public: true,
        created: Date.now(),
        updated: Date.now(),
      },
    ];
    mocks.ticket.mockResolvedValueOnce({ status: "ok", data: initial });
    mocks.ticket.mockResolvedValue({ status: "ok", data: reloaded });
    const { container, unmount } = renderTicket(initial);
    await waitFor(() => expect(container.querySelector(".msg.internal")).not.toBeNull());
    await waitFor(() => expect(listener).not.toBeNull());

    await act(async () => {
      listener?.({ payload: { keys: ["OTHER-1"], queries: [], spaces: false } });
    });
    expect(mocks.ticket).toHaveBeenCalledTimes(1);

    await act(async () => {
      listener?.({ payload: { keys: ["HAL-482"], queries: [], spaces: false } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.ticket).toHaveBeenCalledTimes(2);
    expect(mocks.ticket).toHaveBeenLastCalledWith("HAL-482");
    expect(container.textContent).toContain("Reloaded comment");

    unmount();
    // Every listener registered (page and Tempo band) is removed.
    expect(unlisten).toHaveBeenCalledTimes(mocks.listen.mock.calls.length);
  });

  it("renders the worst case without throwing and keeps code and tables in scroll containers", async () => {
    const tags = Array.from({ length: 60 }, (_, i) => `C${i + 1}`);
    const table = JSON.stringify({
      type: "doc",
      version: 1,
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: tags.map((tag) => ({
                type: "tableHeader",
                content: [
                  { type: "paragraph", content: [{ type: "text", text: tag }] },
                ],
              })),
            },
          ],
        },
        { type: "codeBlock", content: [{ type: "text", text: "x".repeat(2000) }] },
      ],
    });
    const comments = Array.from({ length: 200 }, (_, index) => ({
      id: `wc-${index}`,
      issueId: "issue-hal-100",
      author: index % 2 === 0 ? MARK : PRIYA,
      bodyAdf: para(index === 0 ? "x".repeat(20_000) : `Comment ${index}`),
      bodyText: `Comment ${index}`,
      public: index % 5 !== 0,
      created: Date.now() - (200 - index) * 60_000,
      updated: Date.now() - (200 - index) * 60_000,
    }));
    const longTitle = "W".repeat(250);
    const ticket = makeTicket({
      issue: {
        ...makeTicket().issue,
        key: "HAL-100",
        summary: longTitle,
        descriptionAdf: table,
      },
      comments,
      changelog: Array.from({ length: 50 }, (_, index) => ({
        id: `wchg-${index}`,
        issueId: "issue-hal-100",
        author: PRIYA,
        created: Date.now() - (50 - index) * 60_000,
        items: [{ field: "labels", from: "a", to: "b" }],
      })),
    });
    mocks.ticket.mockResolvedValue({ status: "ok", data: ticket });
    mocks.refreshTicket.mockResolvedValue({ status: "ok", data: ticket });
    const { container } = renderTicket(ticket, "HAL-100");
    await waitFor(() => expect(container.querySelector(".tk-title")?.textContent).toBe(longTitle));
    const title = container.querySelector(".tk-title");
    expect(title?.textContent).toBe(longTitle);
    expect(title?.getAttribute("title")).toBe(longTitle);
    expect(container.querySelector("pre.adf-code.adf-scroll")).not.toBeNull();
    expect(container.querySelector(".adf-table-wrap.adf-scroll")).not.toBeNull();
    expect(container.querySelectorAll(".adf-table-wrap th")).toHaveLength(60);
    expect(container.querySelector("pre.adf-code")?.textContent).toBe("x".repeat(2000));
    expect(container.querySelectorAll(".msg")).toHaveLength(200);
    expect(container.querySelectorAll(".event")).toHaveLength(51);
    expect(container.querySelector(".tk-desc .adf-table-wrap.adf-scroll")).not.toBeNull();
    expect(container.querySelector(".tk-desc pre.adf-code.adf-scroll")).not.toBeNull();
  });
});

function secondFlowStart(container: HTMLElement): string | undefined {
  return container.querySelector(".flow")?.firstElementChild?.className;
}

describe("TicketView times", () => {
  it("toggles all times between absolute and relative and persists through uiState", async () => {
    const first = renderTicket();
    await waitFor(() => expect(first.container.querySelector(".tk-time")).not.toBeNull());
    const buttons = () =>
      Array.from(first.container.querySelectorAll<HTMLButtonElement>(".tk-time"));
    expect(buttons().length).toBeGreaterThan(0);
    for (const button of buttons()) {
      expect(button.getAttribute("aria-label")).toContain("Switch to relative time");
      expect(button.textContent).not.toMatch(/(ago|^now)$/);
      expect(button.getAttribute("title")).toMatch(/^(now|\d+[mhdw] ago), /);
    }

    fireEvent.click(buttons()[0] as HTMLButtonElement);
    expect(mocks.uiStore.get("ticketTimes")).toBe("relative");
    for (const button of buttons()) {
      expect(button.textContent).toMatch(/(ago|^now)$/);
      expect(button.getAttribute("aria-label")).toContain("Switch to absolute time");
      expect(button.getAttribute("title")).toMatch(/, \d{2}:\d{2}$/);
    }
    const eventTimes = first.container.querySelectorAll<HTMLButtonElement>(".event .tk-time");
    expect(eventTimes.length).toBeGreaterThan(0);
    for (const button of Array.from(eventTimes)) {
      expect(button.textContent).toMatch(/(ago|^now)$/);
    }
    first.unmount();

    const secondTicket = makeTicket({ issue: { ...makeTicket().issue, key: "BRT-101" } });
    mocks.ticket.mockResolvedValue({ status: "ok", data: secondTicket });
    mocks.refreshTicket.mockResolvedValue({ status: "ok", data: secondTicket });
    const second = renderTicket(secondTicket, "BRT-101");
    await waitFor(() => expect(second.container.querySelector(".tk-time")).not.toBeNull());
    for (const button of Array.from(second.container.querySelectorAll(".tk-time"))) {
      expect(button.textContent).toMatch(/(ago|^now)$/);
    }
    fireEvent.click(second.container.querySelector<HTMLButtonElement>(".tk-time") as HTMLButtonElement);
    expect(mocks.uiStore.get("ticketTimes")).toBe("absolute");
  });

  it("shows the other time form in the tooltip in both modes", async () => {
    const ticket = makeTicket();
    mocks.ticket.mockResolvedValue({ status: "ok", data: ticket });
    mocks.refreshTicket.mockResolvedValue({ status: "ok", data: ticket });
    const { container } = renderTicket(ticket);
    await waitFor(() =>
      expect(container.querySelector(".msg.from-client .msg-h .tk-time")).not.toBeNull(),
    );
    const button = () =>
      container.querySelector<HTMLButtonElement>(
        ".msg.from-client .msg-h .tk-time",
      ) as HTMLButtonElement;
    const commentAt = ticket.comments[0]?.created as number;
    const now = Date.now();
    const absolute = formatActivityTime(commentAt, now);
    const relative = formatRelativeTime(commentAt, now);
    const full = formatFullTime(commentAt);
    expect(button().textContent).toBe(absolute);
    expect(button().getAttribute("title")).toBe(`${relative}, ${full}`);
    expect(button().getAttribute("aria-label")).toContain(absolute);

    fireEvent.click(button());
    expect(button().textContent).toBe(relative);
    expect(button().getAttribute("title")).toBe(full);
    expect(button().getAttribute("aria-label")).toContain(relative);
  });

  it("updates relative times every minute and clears the interval on unmount", async () => {
    vi.useFakeTimers();
    try {
      const now = new Date(2026, 11, 18, 18, 0, 0).getTime();
      vi.setSystemTime(now);
      mocks.uiStore.set("ticketTimes", "relative");
      const ticket = makeTicket();
      ticket.comments = [
        {
          id: "c-now",
          issueId: "issue-hal-482",
          author: MARK,
          bodyAdf: para("Fresh comment"),
          bodyText: "Fresh comment",
          public: true,
          created: now - 30_000,
          updated: now - 30_000,
        },
      ];
      ticket.changelog = [];
      mocks.ticket.mockResolvedValue({ status: "ok", data: ticket });
      mocks.refreshTicket.mockResolvedValue({ status: "ok", data: ticket });
      const { container, unmount } = renderTicket(ticket);
      await act(async () => {
        for (let index = 0; index < 8; index += 1) await Promise.resolve();
      });
      const time = () => container.querySelector<HTMLButtonElement>(".msg-h .tk-time");
      expect(time()?.textContent).toBe("now");
      expect(vi.getTimerCount()).toBe(1);

      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });
      expect(time()?.textContent).toBe("1m ago");
      unmount();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows child tickets below the Description for a parent ticket and opens a child inside Quay", async () => {
    const onOpenTicket = vi.fn();
    const base = makeTicket();
    const epic = makeTicket({
      issue: { ...base.issue, key: "HAL-105", issueType: { name: "Theme", hierarchyLevel: 1 } },
    });
    mocks.ticket.mockResolvedValue({ status: "ok", data: epic });
    mocks.refreshTicket.mockResolvedValue({ status: "ok", data: epic });
    mocks.ticketChildren.mockResolvedValue({
      status: "ok",
      data: {
        total: 1,
        done: 0,
        rows: [
          {
            key: "HAL-106",
            summary: "Review scanner firmware logs",
            status: { id: "2", name: "In progress", category: "inProgress" },
            assignee: null,
            priority: { id: "2", name: "High" },
            issueType: "Service Request",
            reporter: null,
            created: 1,
            updated: 2,
          },
        ],
      },
    });
    const { container } = render(
      <AppShell sections={[]} activeId="ticket:HAL-105" onSelect={() => {}} onAction={() => {}}>
        <TicketView
          ticketKey="HAL-105"
          me="me"
          meName="Sam Okafor"
          onOpenTicket={onOpenTicket}
        />
      </AppShell>,
    );
    await waitFor(() => expect(mocks.ticketChildren).toHaveBeenCalledWith("HAL-105"));
    const description = container.querySelector(".tk-desc");
    const section = container.querySelector("section.ct");
    if (!description || !section) throw new Error("Description and child section should be rendered");
    expect(
      description.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const row = await screen.findByRole("button", { name: /HAL-106/ });
    expect(screen.getByText("Child tickets")).toBeTruthy();
    expect(screen.getByText("0 of 1 done")).toBeTruthy();
    fireEvent.click(row);
    expect(onOpenTicket).toHaveBeenCalledWith("HAL-106");
  });
});
