import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelRow, SpaceSummary, Ticket, TicketChildren } from "../bindings";
import { createMockTickets } from "./mockTickets";
import { resetMockTickets } from "./mockTicketActions";

const emit = vi.hoisted(() => vi.fn());

vi.mock("../bindings", () => ({
  events: { cacheChanged: { emit } },
}));

const spaces: SpaceSummary[] = [
  {
    space: { id: "1", key: "HAL", name: "Halden Logistics", serviceDeskId: "1" },
    colour: "#e4572e",
    source: "logo",
    count: 3,
  },
  {
    space: { id: "2", key: "BRT", name: "Brightwell Foods", serviceDeskId: "2" },
    colour: "#2e7dbd",
    source: "logo",
    count: 7,
  },
  {
    space: { id: "3", key: "MFC", name: "Marlow & Finch", serviceDeskId: "4" },
    colour: "#b23a6f",
    source: "custom",
    count: 2,
  },
  {
    space: { id: "4", key: "OKA", name: "Okapi Studio", serviceDeskId: "3" },
    colour: "#5f8a2a",
    source: "logo",
    count: 0,
  },
  {
    space: { id: "5", key: "INT", name: "Internal" },
    colour: "#6b7480",
    source: "automatic",
    count: null,
  },
];

function row(key: string, summary = `Summary ${key}`): PanelRow {
  const now = Date.now();
  const spaceKey = key.split("-")[0] ?? "HAL";
  const space = spaces.find((item) => item.space.key === spaceKey) ?? spaces[0];
  return {
    id: `issue-${key}`,
    key,
    summary,
    spaceKey,
    spaceName: space?.space.name ?? "Space",
    colour: space?.colour ?? "#6b7480",
    status: { id: "2", name: "In progress", category: "inProgress" },
    assignee: { accountId: "acc-priya", displayName: "Priya Nandakumar", kind: "atlassian" },
    reporter: { accountId: "client-1", displayName: "Mark Daley", kind: "customer" },
    lastReply: null,
    created: now - 3 * 86_400_000,
    updated: now - 3_600_000,
    prioritised: false,
  };
}

function setup(worst = false) {
  return createMockTickets({
    worst,
    spaces,
    rowFor: (key) =>
      key === "HAL-100" && worst
        ? row(key, "x".repeat(250))
        : [row(key), row("BRT-101")].find((candidate) => candidate.key === key),
  });
}

beforeEach(() => {
  resetMockTickets();
  emit.mockReset();
  emit.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("mockTickets", () => {
  it("builds a request thread for every service-desk dashboard key", async () => {
    const handler = setup();
    for (const key of ["HAL-100", "BRT-101", "MFC-214", "OKA-74"]) {
      const ticket = (await handler("ticket", { key })) as Ticket;
      expect(ticket.issue.key).toBe(key);
      expect(ticket.isRequest).toBe(true);
      expect(ticket.issue.requestType).not.toBeNull();
      expect(ticket.space?.space.name).toBeTruthy();
      expect(ticket.comments.length).toBeGreaterThanOrEqual(4);
      expect(ticket.comments.length).toBeLessThanOrEqual(10);
      const hasInternal = ticket.comments.some((comment) => !comment.public);
      const hasClient = ticket.comments.some((comment) => comment.author.kind === "customer");
      const hasTeam = ticket.comments.some(
        (comment) => comment.public && comment.author.kind !== "customer",
      );
      expect(hasInternal).toBe(true);
      expect(hasClient).toBe(true);
      expect(hasTeam).toBe(true);
      const fields = new Set(ticket.changelog.flatMap((entry) => entry.items.map((item) => item.field)));
      expect(fields.has("status")).toBe(true);
      expect(fields.has("assignee")).toBe(true);
      expect(fields.has("priority")).toBe(true);
      expect(fields.has("labels")).toBe(true);
      const description = JSON.parse(ticket.issue.descriptionAdf ?? "{}") as {
        content?: { type: string }[];
      };
      const types = new Set((description.content ?? []).map((node) => node.type));
      expect(types.size).toBeGreaterThan(5);
      expect(types.has("table")).toBe(true);
      expect(types.has("codeBlock")).toBe(true);
      expect(types.has("bulletList")).toBe(true);
    }
  });

  it("treats a software-Space ticket as plain comments and has a no-comment ticket", async () => {
    const handler = setup();
    const plain = (await handler("ticket", { key: "INT-12" })) as Ticket;
    expect(plain.isRequest).toBe(false);
    expect(plain.issue.requestType).toBeNull();
    expect(plain.comments.length).toBeGreaterThanOrEqual(4);
    expect(plain.comments.every((comment) => comment.public)).toBe(true);

    const empty = (await handler("ticket", { key: "HAL-12" })) as Ticket;
    expect(empty.isRequest).toBe(true);
    expect(empty.comments).toHaveLength(0);
  });

  it("has no attachments or fetch time until the ticket's first full fetch, like the real cache", async () => {
    const handler = setup();
    const cached = (await handler("ticket", { key: "BRT-101" })) as Ticket;
    expect(cached.fetchedAt).toBeNull();
    expect(cached.attachments).toHaveLength(0);
    const promise = Promise.resolve(handler("refresh_ticket", { key: "BRT-101" }));
    await vi.runAllTimersAsync?.().catch(() => undefined);
    const fresh = (await promise) as Ticket;
    expect(fresh.fetchedAt).not.toBeNull();
    expect(fresh.attachments.length).toBeGreaterThan(0);
    const again = (await handler("ticket", { key: "BRT-101" })) as Ticket;
    expect(again.attachments.length).toBe(fresh.attachments.length);
  });

  it("builds the worst-case ticket", async () => {
    const handler = setup(true);
    const ticket = (await handler("ticket", { key: "HAL-100" })) as Ticket;
    expect(ticket.issue.summary).toHaveLength(250);
    expect(ticket.comments).toHaveLength(200);
    const longest = Math.max(...ticket.comments.map((comment) => comment.bodyText.length));
    expect(longest).toBe(20_000);
    expect(ticket.changelog).toHaveLength(50);
    const description = JSON.parse(ticket.issue.descriptionAdf ?? "{}") as {
      content?: {
        type: string;
        content?: {
          type: string;
          text?: string;
          content?: { type: string; content?: { type: string }[] }[];
        }[];
      }[];
    };
    const nodes = description.content ?? [];
    const table = nodes.find((node) => node.type === "table");
    expect(table?.content?.[0]?.content).toHaveLength(60);
    const code = nodes.find((node) => node.type === "codeBlock");
    expect(code?.content?.[0]?.text).toHaveLength(2000);
    expect(nodes.some((node) => node.type === "bulletList")).toBe(true);
  });

  it("delays refreshTicket by about 600 ms and emits cacheChanged", async () => {
    vi.useFakeTimers();
    const handler = setup();
    let settled = false;
    const promise = Promise.resolve(handler("refresh_ticket", { key: "HAL-482" })).then((value) => {
      settled = true;
      return value as Ticket;
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    const ticket = await promise;
    expect(settled).toBe(true);
    expect(ticket.issue.key).toBe("HAL-482");
    expect(emit).toHaveBeenCalledWith({ keys: ["HAL-482"], queries: [], spaces: false });
  });

  it("logs open commands instead of doing anything", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const handler = setup();
    expect(await handler("open_in_jira", { key: "HAL-482" })).toBeNull();
    expect(await handler("open_external", { url: "https://example.test" })).toBeNull();
    expect(info).toHaveBeenCalledWith("open in Jira: HAL-482");
    expect(info).toHaveBeenCalledWith("open external: https://example.test");
  });

  it("makes the HAL-105 Epic carry a hierarchy level and serves its child rows", async () => {
    const handler = setup();
    const epic = (await handler("ticket", { key: "HAL-105" })) as Ticket;
    expect(epic.issue.issueType).toEqual({ name: "Epic", hierarchyLevel: 1 });
    const normal = (await handler("ticket", { key: "HAL-100" })) as Ticket;
    expect(normal.issue.issueType).toEqual({ name: "Service Request", hierarchyLevel: 0 });

    const children = (await handler("ticket_children", { key: "HAL-105" })) as TicketChildren;
    expect(children.total).toBe(5);
    expect(children.rows.map((row) => row.key)).toEqual([
      "HAL-106",
      "HAL-107",
      "HAL-108",
      "HAL-109",
      "HAL-110",
    ]);
    expect(children.rows.every((row) => row.issueType === "Service Request")).toBe(true);
    const done = children.rows.filter((row) => row.status.category === "done");
    expect(done).toHaveLength(2);
    expect(children.rows.some((row) => row.assignee == null)).toBe(true);
    expect(children.rows.some((row) => row.priority?.name === "High")).toBe(true);

    // Normal tickets have no children; the section must not show for them.
    expect(await handler("ticket_children", { key: "HAL-100" })).toEqual({ rows: [], total: 0, done: 0 });
  });

  it("serves the approvers picker variant with one approver on the Pending QA ticket", async () => {
    const handler = createMockTickets({
      worst: false,
      spaces,
      approversPicker: true,
      rowFor: (key) => [row(key), row("BRT-101")].find((candidate) => candidate.key === key),
    });
    const pending = (await handler("ticket", { key: "HAL-100" })) as Ticket;
    expect(pending.issue.status.name).toBe("Pending QA");
    expect(pending.issue.approvers).toHaveLength(1);
    expect(pending.issue.approvers[0]?.displayName).toBe("Priya Nandakumar");
    expect(
      pending.changelog.some((entry) =>
        entry.items.some((item) => item.field === "Approvers" && item.to === "Priya Nandakumar"),
      ),
    ).toBe(true);

    resetMockTickets();
    const standard = createMockTickets({
      worst: false,
      spaces,
      rowFor: (key) => [row(key), row("BRT-101")].find((candidate) => candidate.key === key),
    });
    const standardPending = (await standard("ticket", { key: "HAL-100" })) as Ticket;
    expect(standardPending.issue.approvers.map((person) => person.displayName)).toEqual([
      "Priya Nandakumar",
      "Aisha Khan",
    ]);
  });
});
