import { describe, expect, it } from "vitest";
import type { SpaceFilters, SpaceSort, SpaceSummary } from "../bindings";
import { mockAllSpaceTickets, mockSpaceStatuses, mockSpaceTickets } from "./mockSpaceTickets";

const SPACES: SpaceSummary[] = [
  {
    space: { id: "1", key: "HAL", name: "Halden Logistics" },
    colour: "#e4572e",
    source: "logo",
    count: 3,
  },
  {
    space: { id: "2", key: "BRT", name: "Brightwell Foods" },
    colour: "#2e7dbd",
    source: "logo",
    count: 7,
  },
  {
    space: { id: "3", key: "OKA", name: "Okapi Studio" },
    colour: "#5f8a2a",
    source: "logo",
    count: 0,
  },
];

const FILTERS: SpaceFilters = {
  statusCategories: [],
  statuses: [],
  assignee: "anyone",
  issueTypes: [],
  text: null,
};

const SORT: SpaceSort = { field: "updated", direction: "desc" };

describe("mockSpaceTickets", () => {
  it("pages the normal seed in the backend's shape", () => {
    const first = mockSpaceTickets(
      { spaceKey: "HAL", filters: FILTERS, sort: SORT, pageToken: null, pageSize: 50 },
      SPACES,
      false,
    );
    expect(first.rows).toHaveLength(50);
    expect(first.rows[0]?.key).toBe("HAL-1");
    expect(first.rows[0]?.summary).toBe("Pallet scanner sync failing at Leeds depot");
    expect(first.rows[0]?.status.name).toBe("Open");
    expect(first.rows[0]?.assignee?.accountId).toBe("5b10a2844c20165700ede21g");
    expect(first.rows[0]?.issueType).toBe("Something's broken");
    expect(first.nextPageToken).toBe("50");

    const second = mockSpaceTickets(
      { spaceKey: "HAL", filters: FILTERS, sort: SORT, pageToken: first.nextPageToken, pageSize: 50 },
      SPACES,
      false,
    );
    expect(second.rows).toHaveLength(50);
    expect(second.rows[0]?.key).toBe("HAL-51");
    expect(second.nextPageToken).toBe("100");

    const third = mockSpaceTickets(
      { spaceKey: "HAL", filters: FILTERS, sort: SORT, pageToken: second.nextPageToken, pageSize: 50 },
      SPACES,
      false,
    );
    expect(third.rows).toHaveLength(20);
    expect(third.rows.at(-1)?.key).toBe("HAL-120");
    expect(third.nextPageToken).toBeNull();
  });

  it("filters by status category, assignee, type and text and sorts every field", () => {
    const done = mockSpaceTickets(
      {
        spaceKey: "HAL",
        filters: { ...FILTERS, statusCategories: ["done"] },
        sort: SORT,
        pageSize: 100,
      },
      SPACES,
      false,
    );
    expect(done.rows.length).toBeGreaterThan(0);
    expect(done.rows.every((row) => row.status.category === "done")).toBe(true);

    const mine = mockSpaceTickets(
      {
        spaceKey: "HAL",
        filters: { ...FILTERS, assignee: "me" },
        sort: SORT,
        pageSize: 100,
      },
      SPACES,
      false,
    );
    expect(mine.rows.length).toBeGreaterThan(0);
    expect(mine.rows.every((row) => row.assignee?.accountId === "5b10a2844c20165700ede21g")).toBe(true);

    const unassigned = mockSpaceTickets(
      {
        spaceKey: "HAL",
        filters: { ...FILTERS, assignee: "unassigned" },
        sort: SORT,
        pageSize: 100,
      },
      SPACES,
      false,
    );
    expect(unassigned.rows.length).toBeGreaterThan(0);
    expect(unassigned.rows.every((row) => row.assignee === null)).toBe(true);

    const type = mockSpaceTickets(
      {
        spaceKey: "HAL",
        filters: { ...FILTERS, issueTypes: ["Something's broken"] },
        sort: SORT,
        pageSize: 100,
      },
      SPACES,
      false,
    );
    expect(type.rows.length).toBeGreaterThan(0);
    expect(type.rows.every((row) => row.issueType === "Something's broken")).toBe(true);

    const search = mockSpaceTickets(
      {
        spaceKey: "HAL",
        filters: { ...FILTERS, text: "PALLET SCANNER" },
        sort: SORT,
        pageSize: 100,
      },
      SPACES,
      false,
    );
    expect(search.rows.length).toBeGreaterThan(0);
    expect(search.rows.every((row) => row.summary.toLowerCase().includes("pallet scanner"))).toBe(true);

    const byKey = mockSpaceTickets(
      { spaceKey: "HAL", filters: FILTERS, sort: { field: "key", direction: "desc" }, pageSize: 100 },
      SPACES,
      false,
    );
    expect(byKey.rows[0]?.key).toBe("HAL-120");

    const bySummary = mockSpaceTickets(
      {
        spaceKey: "HAL",
        filters: FILTERS,
        sort: { field: "summary", direction: "asc" },
        pageSize: 100,
      },
      SPACES,
      false,
    );
    const summaries = bySummary.rows.map((row) => row.summary.toLowerCase());
    expect(summaries).toEqual([...summaries].sort());

    const byPriority = mockSpaceTickets(
      {
        spaceKey: "HAL",
        filters: FILTERS,
        sort: { field: "priority", direction: "desc" },
        pageSize: 100,
      },
      SPACES,
      false,
    );
    expect(byPriority.rows[0]?.priority?.name).toBe("Highest");

    const byCreated = mockSpaceTickets(
      {
        spaceKey: "HAL",
        filters: FILTERS,
        sort: { field: "created", direction: "asc" },
        pageSize: 100,
      },
      SPACES,
      false,
    );
    expect(byCreated.rows.every((row, index, all) => index === 0 || (all[index - 1]?.created ?? 0) <= row.created)).toBe(
      true,
    );
  });

  it("returns empty rows for a Space with no tickets or an unknown key", () => {
    expect(mockSpaceTickets({ spaceKey: "OKA", filters: FILTERS, sort: SORT }, SPACES, false)).toEqual({
      rows: [],
      nextPageToken: null,
    });
    expect(mockSpaceTickets({ spaceKey: "NOPE", filters: FILTERS, sort: SORT }, SPACES, false)).toEqual({
      rows: [],
      nextPageToken: null,
    });
  });

  it("pages 1,284 tickets in the worst case and includes odd content", () => {
    let token: string | null = null;
    let pages = 0;
    const seen = new Set<string>();
    for (;;) {
      const page = mockSpaceTickets(
        { spaceKey: "BRT", filters: FILTERS, sort: SORT, pageToken: token, pageSize: 100 },
        SPACES,
        true,
      );
      pages += 1;
      for (const row of page.rows) seen.add(row.key);
      if (page.nextPageToken == null) break;
      token = page.nextPageToken;
    }
    expect(pages).toBe(13);
    expect(seen.size).toBe(1284);

    const worst = mockSpaceTickets(
      { spaceKey: "HAL", filters: FILTERS, sort: SORT, pageSize: 10 },
      SPACES,
      true,
    );
    expect(worst.rows[0]?.summary).toHaveLength(250);
    expect(worst.rows[1]?.summary).toHaveLength(90);
    expect(worst.rows[2]?.status.name).toBe("Waiting for third-party vendor response");
    expect(worst.rows[3]?.assignee?.displayName.length).toBeGreaterThan(30);
    expect(worst.rows[4]?.reporter?.displayName.length).toBeGreaterThan(30);
  });

  it("filters by status name and counts every status with the other filters", () => {
    const first = mockSpaceTickets({ spaceKey: "HAL", filters: FILTERS, sort: SORT, pageSize: 100 }, SPACES, false);
    const rest = mockSpaceTickets(
      { spaceKey: "HAL", filters: FILTERS, sort: SORT, pageSize: 100, pageToken: first.nextPageToken },
      SPACES,
      false,
    );
    const total = first.rows.length + (first.nextPageToken ? rest.rows.length : 0);
    const waiting = mockSpaceTickets(
      { spaceKey: "HAL", filters: { ...FILTERS, statuses: ["waiting for client"] }, sort: SORT, pageSize: 100 },
      SPACES,
      false,
    );
    expect(waiting.rows.length).toBeGreaterThan(0);
    expect(waiting.rows.every((row) => row.status.name === "Waiting for client")).toBe(true);
    const counted = mockSpaceStatuses({ spaceKey: "HAL", filters: { ...FILTERS, statuses: ["Open"] } }, SPACES, false);
    expect(counted.reduce((sum, item) => sum + item.count, 0)).toBe(total);
    expect(counted.find((item) => item.status.name === "Escalated")?.count).toBe(0);
    expect(counted.find((item) => item.status.name === "Waiting for client")?.count).toBe(waiting.rows.length);
  });
});


describe("mockSpaceTickets list-only ticket", () => {
  it("seeds HAL-120 only in the Space list with a distinct title", () => {
    const third = mockSpaceTickets(
      {
        spaceKey: "HAL",
        filters: FILTERS,
        sort: SORT,
        pageToken: "100",
        pageSize: 50,
      },
      SPACES,
      false,
    );
    const last = third.rows.at(-1);
    expect(last?.key).toBe("HAL-120");
    expect(last?.summary).toBe("Borrowdale pallet tracker stuck after depot tablet update");
    const all = mockAllSpaceTickets(SPACES, false);
    expect(all.some((row) => row.key === "HAL-120" && row.summary.includes("Borrowdale"))).toBe(true);
  });
});
