import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { SpaceSummary, SpaceTicketRow, Status, UserRef } from "../bindings";
import { commands } from "../bindings";
import { SpaceView, type SpaceViewProps } from "./SpaceView";
import { formatFullTime } from "../ticket/format";
import { resetUiStateStoreForTests } from "../data/hooks";
import { PotsHost } from "../actions/PotsHost";
import { DEFAULT_QUICK_ACTIONS } from "../actions/model";

const mocks = vi.hoisted(() => ({
  spaceTickets: vi.fn(),
  spaceIssueTypes: vi.fn(),
  spaceStatuses: vi.fn(),
  uiState: vi.fn(),
  setUiState: vi.fn(),
  panelRows: vi.fn(),
  panelJql: vi.fn(),
  quickActions: vi.fn(),
  planQuickAction: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    spaceTickets: mocks.spaceTickets,
    spaceIssueTypes: mocks.spaceIssueTypes,
    spaceStatuses: mocks.spaceStatuses,
    uiState: mocks.uiState,
    setUiState: mocks.setUiState,
    panelRows: mocks.panelRows,
    panelJql: mocks.panelJql,
    quickActions: mocks.quickActions,
    planQuickAction: mocks.planQuickAction,
  },
  events: { cacheChanged: { listen: vi.fn(), emit: vi.fn() } },
  PANEL_ROWS_DEFAULT: 10,
  PANEL_ROWS_MAX: 50,
  PANEL_ROWS_SENSIBLE: 25,
}));

type TicketsResult = Awaited<ReturnType<typeof commands.spaceTickets>>;

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const ME: UserRef = {
  accountId: "me-1",
  displayName: "Sam Okafor",
  kind: "atlassian",
  email: null,
  avatarUrl: null,
};

const COLLEAGUE: UserRef = {
  accountId: "priya-2",
  displayName: "Priya Nandakumar",
  kind: "atlassian",
  email: null,
  avatarUrl: null,
};

const OPEN: Status = { id: "1", name: "Open", category: "toDo" };
const IN_PROGRESS: Status = { id: "3", name: "In progress", category: "inProgress" };

const SPACE: SpaceSummary = {
  space: { id: "1", key: "HAL", name: "Halden Logistics" },
  colour: "#e4572e",
  source: "logo",
  count: 120,
};

function row(key: string, extra: Partial<SpaceTicketRow> = {}): SpaceTicketRow {
  const now = Date.now();
  return {
    key,
    summary: `Summary for ${key}`,
    status: OPEN,
    assignee: ME,
    priority: { id: "2", name: "High" },
    issueType: "Something's broken",
    reporter: COLLEAGUE,
    created: now - 2 * 86_400_000,
    updated: now - 60_000,
    ...extra,
  };
}

function ok(rows: SpaceTicketRow[], nextPageToken: string | null = null): TicketsResult {
  return { status: "ok", data: { rows, nextPageToken } };
}

function renderView(overrides: Partial<SpaceViewProps> = {}) {
  const onOpenItem = overrides.onOpenItem ?? vi.fn();
  const utils = render(
    <SpaceView
      spaceKey="HAL"
      space={SPACE}
      me="me-1"
      onOpenItem={onOpenItem}
      {...overrides}
    />,
  );
  return { ...utils, onOpenItem };
}

beforeEach(() => {
  resetUiStateStoreForTests();
  mocks.spaceTickets.mockReset();
  mocks.spaceIssueTypes.mockReset();
  mocks.spaceIssueTypes.mockResolvedValue({ status: "ok", data: [] });
  mocks.spaceStatuses.mockReset();
  mocks.spaceStatuses.mockResolvedValue({ status: "ok", data: [] });
  mocks.uiState.mockReset();
  mocks.setUiState.mockReset();
  mocks.quickActions.mockReset();
  mocks.planQuickAction.mockReset();
  mocks.uiState.mockResolvedValue({ status: "ok", data: null });
  mocks.setUiState.mockResolvedValue({ status: "ok", data: null });
  mocks.quickActions.mockResolvedValue({ status: "ok", data: DEFAULT_QUICK_ACTIONS });
  mocks.planQuickAction.mockResolvedValue({
    status: "ok",
    data: {
      ticketKey: "HAL-1",
      presetId: "ill-take-it",
      presetName: "I'll take it",
      blockedReason: null,
      asks: [],
      needsFields: [],
      steps: [],
    },
  });
});

function transfer() {
  return { setData: vi.fn(), effectAllowed: "", dropEffect: "none" };
}

function renderWithPots(overrides: Partial<SpaceViewProps> = {}) {
  const onOpenItem = overrides.onOpenItem ?? vi.fn();
  const utils = render(
    <PotsHost>
      <SpaceView
        spaceKey="HAL"
        space={SPACE}
        me="me-1"
        onOpenItem={onOpenItem}
        {...overrides}
      />
    </PotsHost>,
  );
  return { ...utils, onOpenItem };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("SpaceView loading and rows", () => {
  it("rises in every row of the first page, not just the first few", async () => {
    const rows = Array.from({ length: 30 }, (_, index) => row(`HAL-${index + 1}`));
    mocks.spaceTickets.mockResolvedValue(ok(rows));
    const { container } = renderView();
    expect(await screen.findByText("HAL-30")).toBeTruthy();
    const arrived = container.querySelectorAll<HTMLElement>("tbody tr.sl-row.sl-in");
    expect(arrived).toHaveLength(30);
    expect(arrived[29]?.style.getPropertyValue("--i")).toBe("29");
  });

  it("keeps the toolbar and table header while loading, then renders rows and opens tickets", async () => {
    const pending = deferred<TicketsResult>();
    mocks.spaceTickets.mockReturnValue(pending.promise);
    const first = row("HAL-1", { updated: Date.now() - 60_000 });
    const second = row("HAL-2", {
      summary: "Bulk shipment CSV import",
      status: IN_PROGRESS,
      assignee: COLLEAGUE,
      priority: { id: "4", name: "Low" },
      updated: Date.now() - 2 * 3_600_000,
    });
    const { container, onOpenItem } = renderView();

    expect(screen.getByRole("toolbar", { name: "Ticket list controls" })).toBeTruthy();
    expect(screen.getByRole("table", { name: "Tickets in Halden Logistics" })).toBeTruthy();
    for (const name of ["Key", "Summary", "Status", "Assignee", "Priority", "Updated"]) {
      expect(screen.getByRole("columnheader", { name })).toBeTruthy();
    }
    for (const name of ["Type", "Reporter", "Created"]) {
      expect(screen.queryByRole("columnheader", { name })).toBeNull();
    }

    await waitFor(() => expect(mocks.spaceTickets).toHaveBeenCalledTimes(1));
    const refresh = screen.getByRole("button", { name: "Refresh" });
    expect(refresh.getAttribute("aria-busy")).toBe("true");
    expect(refresh.querySelector(".spin")).not.toBeNull();
    // Placeholder rows, one cell per visible column, hidden from screen readers.
    const skeleton = container.querySelectorAll("tbody tr.sl-skel-row");
    expect(skeleton.length).toBeGreaterThan(0);
    expect(skeleton[0]?.getAttribute("aria-hidden")).toBe("true");
    expect(skeleton[0]?.querySelectorAll("td")).toHaveLength(6);
    expect(container.querySelector("tbody tr.sl-row")).toBeNull();

    await act(async () => {
      pending.resolve(ok([first, second], "next-page"));
    });

    expect(await screen.findByText("HAL-1")).toBeTruthy();
    expect(screen.getByText("HAL-2")).toBeTruthy();
    expect(screen.getByText("2 loaded")).toBeTruthy();
    expect(container.querySelector("tbody tr.sl-skel-row")).toBeNull();
    // The first rows rise in one after another.
    const arrived = container.querySelectorAll<HTMLElement>("tbody tr.sl-row.sl-in");
    expect(arrived).toHaveLength(2);
    expect(arrived[1]?.style.getPropertyValue("--i")).toBe("1");
    expect(screen.getByRole("button", { name: "Load more" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Refresh" })?.querySelector(".spin")).toBeNull();

    const keyCell = screen.getByText("HAL-1");
    expect(keyCell.className).toBe("key");
    expect(keyCell.style.getPropertyValue("--c")).toBe("#e4572e");

    const pill = screen.getByText("Open");
    expect(pill.classList.contains("sl-pill")).toBe(true);
    expect(screen.getByText("Sam Okafor")).toBeTruthy();
    expect(screen.getByText("ME")).toBeTruthy();
    expect(screen.getByText("High")).toBeTruthy();
    expect(screen.getByText("1m ago").getAttribute("title")).toBe(formatFullTime(first.updated));

    const rowOne = container.querySelector<HTMLTableRowElement>('tr[data-key="HAL-1"]');
    const rowTwo = container.querySelector<HTMLTableRowElement>('tr[data-key="HAL-2"]');
    if (!rowOne || !rowTwo) throw new Error("rows missing");

    fireEvent.click(rowOne);
    expect(onOpenItem).toHaveBeenCalledWith("ticket:HAL-1");

    rowOne.focus();
    expect(document.activeElement).toBe(rowOne);
    fireEvent.keyDown(rowOne, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rowTwo);
    fireEvent.keyDown(rowTwo, { key: "Enter" });
    expect(onOpenItem).toHaveBeenLastCalledWith("ticket:HAL-2");
    fireEvent.keyDown(rowTwo, { key: "ArrowUp" });
    expect(document.activeElement).toBe(rowOne);
    fireEvent.keyDown(rowOne, { key: "End" });
    expect(document.activeElement).toBe(rowTwo);
  });

  it("shows an unassigned avatar and None for empty fields", async () => {
    mocks.spaceTickets.mockResolvedValue(
      ok([row("HAL-3", { assignee: null, priority: null, reporter: null, issueType: null })]),
    );
    const { container } = renderView();
    expect(await screen.findByText("HAL-3")).toBeTruthy();
    expect(container.querySelector(".sl-assignee .sl-muted")?.textContent).toBe("Unassigned");
    expect(container.querySelector(".sl-assignee .av.empty")).not.toBeNull();
    expect(screen.getAllByText("None").length).toBeGreaterThan(0);
  });
});

describe("SpaceView header", () => {
  it("renders the two-row tinted header with drag-safe controls and search at the end", async () => {
    mocks.spaceTickets.mockResolvedValue(ok([row("HAL-1")], null));
    const { container } = renderView();

    expect(screen.getByRole("heading", { level: 1, name: "Halden Logistics" })).toBeTruthy();
    expect(container.querySelector(".apphead.tinted")).not.toBeNull();
    expect(container.querySelector(".sl-logo")?.textContent).toBe("H");

    const refresh = screen.getByRole("button", { name: "Refresh" });
    expect(refresh.closest(".sl-r1")).not.toBeNull();
    expect(refresh.getAttribute("data-tauri-drag-region")).toBe("false");

    const toolbar = screen.getByRole("toolbar", { name: "Ticket list controls" });
    expect(toolbar.classList.contains("sl-r2")).toBe(true);
    expect(toolbar.getAttribute("data-tauri-drag-region")).toBe("false");
    expect(toolbar.lastElementChild?.classList.contains("sl-search")).toBe(true);
    expect(within(toolbar).getByLabelText("Search tickets")).toBeTruthy();
    for (const control of toolbar.querySelectorAll<HTMLElement>("button, input, select")) {
      expect(control.getAttribute("data-tauri-drag-region")).toBe("false");
    }
    await waitFor(() => expect(screen.getByText("All 1 loaded")).toBeTruthy());
  });
});

describe("SpaceView pots", () => {
  it("drags a row to open the pots overlay with the Space colour, key and summary", async () => {
    mocks.spaceTickets.mockResolvedValue(ok([row("HAL-1", { summary: "Pallet scanner sync" })]));
    const { container } = renderWithPots();
    const key = await screen.findByText("HAL-1");
    const rowEl = container.querySelector<HTMLElement>('tr.sl-row[data-key="HAL-1"]');
    if (!rowEl) throw new Error("missing row");
    expect(key).toBeTruthy();
    expect(rowEl.getAttribute("draggable")).toBe("true");
    expect(rowEl.tabIndex).toBe(0);

    const dataTransfer = transfer();
    fireEvent.dragStart(rowEl, { dataTransfer });
    expect(screen.queryByRole("dialog", { name: "Drop to update" })).toBeNull();

    const overlay = await screen.findByRole("dialog", { name: "Drop to update" });
    expect(dataTransfer.setData).toHaveBeenCalledWith("text/plain", "HAL-1");
    expect(overlay.classList.contains("on")).toBe(true);
    const carry = overlay.querySelector(".carry");
    expect(carry?.textContent).toContain("HAL-1");
    expect(carry?.textContent).toContain("Pallet scanner sync");
    const carryKey = overlay.querySelector<HTMLElement>(".carry .key");
    expect(carryKey?.style.getPropertyValue("--c")).toBe("#e4572e");
    expect(overlay.querySelector('[data-pot="ill-take-it"]')).not.toBeNull();
    expect(rowEl.classList.contains("dragging")).toBe(true);

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Drop to update" })).toBeNull(),
    );
    expect(rowEl.classList.contains("dragging")).toBe(false);
  });

  it("opens Move to pot from right-click at the pointer, Shift+F10 and the Menu key", async () => {
    mocks.spaceTickets.mockResolvedValue(ok([row("HAL-1")]));
    const { container } = renderWithPots();
    await screen.findByText("HAL-1");
    const rowEl = container.querySelector<HTMLElement>('tr.sl-row[data-key="HAL-1"]');
    if (!rowEl) throw new Error("missing row");

    fireEvent.contextMenu(rowEl, { clientX: 180, clientY: 220 });
    let menu = await screen.findByRole("dialog", { name: "Ticket actions" });
    expect(within(menu).getByRole("button", { name: "Move to pot" })).toBeTruthy();
    await waitFor(() => {
      expect(menu.style.left).toBe("180px");
      expect(menu.style.top).toBe("220px");
    });
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Ticket actions" })).toBeNull(),
    );

    rowEl.focus();
    fireEvent.keyDown(rowEl, { key: "F10", shiftKey: true });
    menu = await screen.findByRole("dialog", { name: "Ticket actions" });
    fireEvent.click(within(menu).getByRole("button", { name: "Move to pot" }));
    const overlay = await screen.findByRole("dialog", { name: "Drop to update" });
    expect(overlay.textContent).toContain("HAL-1");
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Drop to update" })).toBeNull(),
    );

    rowEl.focus();
    fireEvent.keyDown(rowEl, { key: "ContextMenu" });
    menu = await screen.findByRole("dialog", { name: "Ticket actions" });
    expect(within(menu).getByRole("button", { name: "Move to pot" })).toBeTruthy();
  });
});

describe("SpaceView sorting and columns", () => {
  it("sorts from column headers and the toolbar control, with aria-sort", async () => {
    mocks.spaceTickets.mockResolvedValue(ok([row("HAL-1"), row("HAL-2")]));
    renderView();
    await screen.findByText("HAL-1");

    expect(screen.getByRole("columnheader", { name: "Updated" }).getAttribute("aria-sort")).toBe(
      "descending",
    );
    expect(screen.getByRole("columnheader", { name: "Summary" }).getAttribute("aria-sort")).toBe(
      "none",
    );

    fireEvent.click(screen.getByRole("button", { name: "Summary" }));
    await waitFor(() =>
      expect(mocks.spaceTickets).toHaveBeenLastCalledWith(
        "HAL",
        expect.anything(),
        { field: "summary", direction: "asc" },
        null,
        50,
      ),
    );
    expect(screen.getByRole("columnheader", { name: "Summary" }).getAttribute("aria-sort")).toBe(
      "ascending",
    );
    expect(screen.getByRole("columnheader", { name: "Updated" }).getAttribute("aria-sort")).toBe(
      "none",
    );

    fireEvent.click(screen.getByRole("button", { name: "Summary" }));
    await waitFor(() =>
      expect(mocks.spaceTickets).toHaveBeenLastCalledWith(
        "HAL",
        expect.anything(),
        { field: "summary", direction: "desc" },
        null,
        50,
      ),
    );
    expect(screen.getByRole("columnheader", { name: "Summary" }).getAttribute("aria-sort")).toBe(
      "descending",
    );

    fireEvent.change(screen.getByLabelText("Sort by"), { target: { value: "priority" } });
    await waitFor(() =>
      expect(mocks.spaceTickets).toHaveBeenLastCalledWith(
        "HAL",
        expect.anything(),
        { field: "priority", direction: "asc" },
        null,
        50,
      ),
    );
    expect(screen.getByRole("columnheader", { name: "Priority" }).getAttribute("aria-sort")).toBe(
      "ascending",
    );

    fireEvent.click(screen.getByRole("button", { name: "Sort ascending" }));
    await waitFor(() =>
      expect(mocks.spaceTickets).toHaveBeenLastCalledWith(
        "HAL",
        expect.anything(),
        { field: "priority", direction: "desc" },
        null,
        50,
      ),
    );
    expect(screen.getByRole("button", { name: "Sort descending" })).toBeTruthy();
  });

  it("toggles optional columns through the Columns menu and locks Key and Summary", async () => {
    mocks.spaceTickets.mockResolvedValue(ok([row("HAL-1")]));
    renderView();
    await screen.findByText("HAL-1");

    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    const keyBox = screen.getByRole("checkbox", { name: "Key" }) as HTMLInputElement;
    const summaryBox = screen.getByRole("checkbox", { name: "Summary" }) as HTMLInputElement;
    const typeBox = screen.getByRole("checkbox", { name: "Type" }) as HTMLInputElement;
    expect(keyBox.checked).toBe(true);
    expect(keyBox.disabled).toBe(true);
    expect(summaryBox.checked).toBe(true);
    expect(summaryBox.disabled).toBe(true);
    expect(typeBox.checked).toBe(false);

    fireEvent.click(typeBox);
    expect(await screen.findByRole("columnheader", { name: "Type" })).toBeTruthy();
    expect(screen.getByText("Something's broken")).toBeTruthy();
    const saved = mocks.setUiState.mock.calls.at(-1)?.[1] as string | undefined;
    expect(JSON.parse(saved ?? "{}")).toMatchObject({
      columns: expect.arrayContaining(["key", "summary", "type", "updated"]),
    });

    fireEvent.click(screen.getByRole("checkbox", { name: "Updated" }));
    await waitFor(() => expect(screen.queryByRole("columnheader", { name: "Updated" })).toBeNull());
    fireEvent.click(screen.getByRole("checkbox", { name: "Updated" }));
    expect(await screen.findByRole("columnheader", { name: "Updated" })).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("checkbox", { name: "Type" })).toBeNull();
  });
});

describe("SpaceView filters and search", () => {
  it("keeps every Space type in the Type menu after ticking one, and can tick several", async () => {
    mocks.spaceIssueTypes.mockResolvedValue({
      status: "ok",
      data: [
        { name: "[System] Change", count: 0 },
        { name: "Bug", count: 4 },
        { name: "Service Request", count: 2 },
        { name: "Task", count: 7 },
      ],
    });
    // The server filters by type, so after ticking Task only Task rows come back.
    mocks.spaceTickets.mockImplementation((_key: string, filters: { issueTypes: string[] }) =>
      Promise.resolve(
        ok(
          filters.issueTypes.length === 0
            ? [row("HAL-1", { issueType: "Task" }), row("HAL-2", { issueType: "Bug" })]
            : [row("HAL-1", { issueType: "Task" })],
        ),
      ),
    );
    renderView();
    const toolbar = screen.getByRole("toolbar", { name: "Ticket list controls" });
    await screen.findByText("HAL-1");
    expect(mocks.spaceIssueTypes).toHaveBeenCalledWith(
      "HAL",
      expect.objectContaining({ issueTypes: [], assignee: "anyone" }),
    );

    fireEvent.click(within(toolbar).getByRole("button", { name: /^Type/ }));
    // Counts next to each type; types with no tickets are left out.
    await screen.findByRole("checkbox", { name: "Task, 7 tickets" });
    expect(screen.getByRole("checkbox", { name: "Bug, 4 tickets" })).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: /System/ })).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: /^Task/ }));
    await waitFor(() =>
      expect(mocks.spaceTickets).toHaveBeenLastCalledWith(
        "HAL",
        expect.objectContaining({ issueTypes: ["Task"] }),
        expect.anything(),
        null,
        50,
      ),
    );
    await waitFor(() => expect(screen.queryByText("HAL-2")).toBeNull());
    for (const name of [/^Bug/, /^Service Request/, /^Task/]) {
      expect(screen.getByRole("checkbox", { name })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole("checkbox", { name: /^Service Request/ }));
    await waitFor(() =>
      expect(mocks.spaceTickets).toHaveBeenLastCalledWith(
        "HAL",
        expect.objectContaining({ issueTypes: ["Task", "Service Request"] }),
        expect.anything(),
        null,
        50,
      ),
    );
    expect((screen.getByRole("checkbox", { name: /^Task/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: /^Service Request/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: /^Bug/ }) as HTMLInputElement).checked).toBe(false);
  });

  it("recounts types when the other filters change or the menu reopens, and keeps a ticked type at 0", async () => {
    mocks.spaceIssueTypes.mockImplementation((_key: string, filters: { assignee: string }) =>
      Promise.resolve({
        status: "ok",
        data:
          filters.assignee === "unassigned"
            ? [
                { name: "Bug", count: 0 },
                { name: "Task", count: 1 },
              ]
            : [
                { name: "Bug", count: 3 },
                { name: "Task", count: 5 },
              ],
      }),
    );
    mocks.spaceTickets.mockResolvedValue(ok([row("HAL-1", { issueType: "Task" })]));
    renderView();
    const toolbar = screen.getByRole("toolbar", { name: "Ticket list controls" });
    await screen.findByText("HAL-1");
    const typeButton = within(toolbar).getByRole("button", { name: /^Type/ });
    fireEvent.click(typeButton);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Bug, 3 tickets" }));
    fireEvent.keyDown(document, { key: "Escape" });

    fireEvent.change(screen.getByLabelText("Assignee"), { target: { value: "unassigned" } });
    await waitFor(() =>
      expect(mocks.spaceIssueTypes).toHaveBeenLastCalledWith(
        "HAL",
        expect.objectContaining({ assignee: "unassigned", issueTypes: [] }),
      ),
    );
    const calls = mocks.spaceIssueTypes.mock.calls.length;
    fireEvent.click(typeButton);
    await waitFor(() => expect(mocks.spaceIssueTypes.mock.calls.length).toBe(calls + 1));
    // Bug has no unassigned tickets but is ticked, so it stays to be unticked.
    expect(await screen.findByRole("checkbox", { name: "Bug, 0 tickets" })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "Task, 1 ticket" })).toBeTruthy();
  });

  it("closes a filter menu on a click anywhere outside it, even where mousedown is stopped", async () => {
    mocks.spaceTickets.mockResolvedValue(ok([row("HAL-1", { issueType: "Task" })]));
    renderView();
    const toolbar = screen.getByRole("toolbar", { name: "Ticket list controls" });
    await screen.findByText("HAL-1");
    const typeButton = within(toolbar).getByRole("button", { name: /^Type/ });

    // Elsewhere in the toolbar row.
    fireEvent.click(typeButton);
    expect(screen.getByRole("group", { name: "Issue type" })).toBeTruthy();
    fireEvent.mouseDown(toolbar);
    expect(screen.queryByRole("group", { name: "Issue type" })).toBeNull();

    // Inside the menu stays open.
    fireEvent.click(typeButton);
    fireEvent.mouseDown(screen.getByRole("checkbox", { name: "Task" }));
    expect(screen.getByRole("group", { name: "Issue type" })).toBeTruthy();

    // The title bar's drag region stops mousedown before it bubbles to the
    // document's listeners, like Tauri's drag script.
    expect(screen.getByRole("group", { name: "Issue type" })).toBeTruthy();
    const stop = (event: Event) => event.stopPropagation();
    document.body.addEventListener("mousedown", stop);
    fireEvent.mouseDown(document.body);
    document.body.removeEventListener("mousedown", stop);
    expect(screen.queryByRole("group", { name: "Issue type" })).toBeNull();
  });

  it("lists the Space's statuses under their categories with counts, hiding empty ones unless ticked", async () => {
    const WAITING: Status = { id: "3", name: "Waiting for client", category: "inProgress" };
    const ESCALATED: Status = { id: "6", name: "Escalated", category: "inProgress" };
    const RESOLVED: Status = { id: "4", name: "Resolved", category: "done" };
    mocks.spaceStatuses.mockImplementation((_key: string, filters: { statuses: string[]; assignee: string }) =>
      Promise.resolve({
        status: "ok",
        data: [
          { status: OPEN, count: 5 },
          { status: IN_PROGRESS, count: 3 },
          { status: WAITING, count: filters.assignee === "unassigned" ? 0 : 2 },
          { status: ESCALATED, count: 0 },
          { status: RESOLVED, count: 9 },
        ],
      }),
    );
    mocks.spaceTickets.mockResolvedValue(ok([row("HAL-1")]));
    renderView();
    const toolbar = screen.getByRole("toolbar", { name: "Ticket list controls" });
    await screen.findByText("HAL-1");
    expect(mocks.spaceStatuses).toHaveBeenCalledWith("HAL", expect.objectContaining({ statuses: [] }));

    fireEvent.click(within(toolbar).getByRole("button", { name: /^Status/ }));
    const menu = screen.getByRole("group", { name: "Status" });
    await within(menu).findByRole("checkbox", { name: "Open, 5 tickets" });
    const groups = within(menu).getAllByRole("group");
    expect(groups.map((group) => group.getAttribute("aria-label"))).toEqual(["To do", "In progress", "Done"]);
    expect(within(groups[1] as HTMLElement).getAllByRole("checkbox").map((box) => box.getAttribute("aria-label"))).toEqual([
      "In progress, 3 tickets",
      "Waiting for client, 2 tickets",
    ]);
    expect(within(menu).queryByRole("checkbox", { name: /Escalated/ })).toBeNull();
    // The status pill is shown, coloured like the table's.
    expect(menu.querySelector(".sl-pill")?.textContent).toBe("Open");

    fireEvent.click(within(menu).getByRole("checkbox", { name: "Waiting for client, 2 tickets" }));
    fireEvent.click(within(menu).getByRole("checkbox", { name: "Resolved, 9 tickets" }));
    await waitFor(() =>
      expect(mocks.spaceTickets).toHaveBeenLastCalledWith(
        "HAL",
        expect.objectContaining({ statuses: ["Waiting for client", "Resolved"] }),
        expect.anything(),
        null,
        50,
      ),
    );
    expect(within(toolbar).getByRole("button", { name: /^Status/ }).textContent).toContain("2 selected");
    // Counts ignore the status filter itself.
    expect(mocks.spaceStatuses).toHaveBeenLastCalledWith("HAL", expect.objectContaining({ statuses: [] }));
    fireEvent.keyDown(document, { key: "Escape" });

    // No unassigned tickets are waiting, but it's ticked, so it stays to be unticked.
    fireEvent.change(screen.getByLabelText("Assignee"), { target: { value: "unassigned" } });
    fireEvent.click(within(toolbar).getByRole("button", { name: /^Status/ }));
    expect(await screen.findByRole("checkbox", { name: "Waiting for client, 0 tickets" })).toBeTruthy();
  });

  it("falls back to the loaded rows' types when the Space's types can't be read", async () => {
    mocks.spaceIssueTypes.mockResolvedValue({ status: "error", error: { kind: "network" } });
    mocks.spaceTickets.mockResolvedValue(ok([row("HAL-1", { issueType: "Task" }), row("HAL-2", { issueType: "task" })]));
    renderView();
    const toolbar = screen.getByRole("toolbar", { name: "Ticket list controls" });
    await screen.findByText("HAL-1");
    fireEvent.click(within(toolbar).getByRole("button", { name: /^Type/ }));
    expect(screen.getAllByRole("checkbox", { name: /^task$/i })).toHaveLength(1);
  });

  it("applies status, assignee and type filters and debounces text search", async () => {
    mocks.spaceTickets.mockResolvedValue(
      ok([
        row("HAL-1", { issueType: "Something's broken" }),
        row("HAL-2", { issueType: "Task" }),
        row("HAL-3", { issueType: "Service Request" }),
      ]),
    );
    renderView();
    const toolbar = screen.getByRole("toolbar", { name: "Ticket list controls" });
    await screen.findByText("HAL-1");

    // Before the Space's statuses load, the loaded rows' statuses.
    fireEvent.click(within(toolbar).getByRole("button", { name: /^Status/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Open" }));
    await waitFor(() =>
      expect(mocks.spaceTickets).toHaveBeenLastCalledWith(
        "HAL",
        expect.objectContaining({ statuses: ["Open"], statusCategories: [] }),
        expect.anything(),
        null,
        50,
      ),
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "Open" }));
    await waitFor(() =>
      expect(mocks.spaceTickets).toHaveBeenLastCalledWith(
        "HAL",
        expect.objectContaining({ statuses: [] }),
        expect.anything(),
        null,
        50,
      ),
    );
    fireEvent.keyDown(document, { key: "Escape" });

    fireEvent.change(screen.getByLabelText("Assignee"), { target: { value: "unassigned" } });
    await waitFor(() =>
      expect(mocks.spaceTickets).toHaveBeenLastCalledWith(
        "HAL",
        expect.objectContaining({ assignee: "unassigned" }),
        expect.anything(),
        null,
        50,
      ),
    );

    fireEvent.click(within(toolbar).getByRole("button", { name: /^Type/ }));
    expect(screen.getByRole("checkbox", { name: "Task" })).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Task" }));
    await waitFor(() =>
      expect(mocks.spaceTickets).toHaveBeenLastCalledWith(
        "HAL",
        expect.objectContaining({ issueTypes: ["Task"] }),
        expect.anything(),
        null,
        50,
      ),
    );
    fireEvent.keyDown(document, { key: "Escape" });

    const search = screen.getByLabelText("Search tickets") as HTMLInputElement;
    const callsBefore = mocks.spaceTickets.mock.calls.length;
    fireEvent.change(search, { target: { value: "  pallet scanner  " } });
    expect(search.value).toBe("  pallet scanner  ");
    expect(mocks.spaceTickets.mock.calls.length).toBe(callsBefore);
    await waitFor(
      () =>
        expect(mocks.spaceTickets).toHaveBeenLastCalledWith(
          "HAL",
          expect.objectContaining({ text: "pallet scanner" }),
          expect.anything(),
          null,
          50,
        ),
      { timeout: 1200 },
    );
    const saved = mocks.setUiState.mock.calls.at(-1)?.[1] as string | undefined;
    expect(JSON.parse(saved ?? "{}")).toMatchObject({
      filters: { text: "  pallet scanner  " },
    });
  });

  it("shows the empty state and clears filters", async () => {
    mocks.spaceTickets.mockImplementation(
      async (_spaceKey: string, filters: { text?: string | null } | null) =>
        filters?.text === "zzz" ? ok([], null) : ok([row("HAL-1")], null),
    );
    renderView();
    await screen.findByText("HAL-1");

    const search = screen.getByLabelText("Search tickets") as HTMLInputElement;
    fireEvent.change(search, { target: { value: "zzz" } });
    expect(await screen.findByText("No tickets match these filters", {}, { timeout: 1200 })).toBeTruthy();
    expect(screen.queryByRole("columnheader", { name: "Key" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(search.value).toBe("");
    expect(await screen.findByText("HAL-1")).toBeTruthy();
    await waitFor(() =>
      expect(mocks.spaceTickets).toHaveBeenLastCalledWith(
        "HAL",
        expect.objectContaining({ text: null, statuses: [], issueTypes: [], assignee: "anyone" }),
        expect.anything(),
        null,
        50,
      ),
    );
    expect(screen.queryByText("No tickets match these filters")).toBeNull();
  });

  it("cleans up the pending search timer on unmount", async () => {
    mocks.spaceTickets.mockResolvedValue(ok([row("HAL-1")]));
    const { unmount } = renderView();
    await screen.findByText("HAL-1");
    const callsBefore = mocks.spaceTickets.mock.calls.length;
    fireEvent.change(screen.getByLabelText("Search tickets"), { target: { value: "later" } });
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 320));
    expect(mocks.spaceTickets.mock.calls.length).toBe(callsBefore);
  });

  it("hydrates stored preferences from the single spaceList ui key", async () => {
    mocks.uiState.mockResolvedValue({
      status: "ok",
      data: JSON.stringify({
        columns: ["key", "summary", "type", "updated"],
        sort: { field: "summary", direction: "asc" },
        filters: { statuses: ["Resolved"], assignee: "me", issueTypes: ["Task"], text: "pallet" },
      }),
    });
    mocks.spaceTickets.mockResolvedValue(ok([row("HAL-1")]));
    renderView();
    await waitFor(() => expect(mocks.spaceTickets).toHaveBeenCalledTimes(1));
    expect(mocks.spaceTickets).toHaveBeenCalledWith(
      "HAL",
      { statusCategories: [], statuses: ["Resolved"], assignee: "me", issueTypes: ["Task"], text: "pallet" },
      { field: "summary", direction: "asc" },
      null,
      50,
    );
    expect(mocks.uiState).toHaveBeenCalledWith("spaceList");
    expect((screen.getByLabelText("Search tickets") as HTMLInputElement).value).toBe("pallet");
    expect(screen.getByRole("columnheader", { name: "Type" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Summary" }).getAttribute("aria-sort")).toBe(
      "ascending",
    );
  });
});

describe("SpaceView errors and paging", () => {
  it("shows errorText above the table with a retry", async () => {
    mocks.spaceTickets
      .mockResolvedValueOnce({ status: "error", error: { kind: "invalid", message: "JQL rejected" } })
      .mockResolvedValueOnce(ok([row("HAL-1")]));
    renderView();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("JQL rejected");
    expect(screen.getByRole("table")).toBeTruthy();
    expect(screen.queryByText("No tickets match these filters")).toBeNull();
    expect(screen.queryByText("HAL-1")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("HAL-1")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("loads more rows, shows a spinner in the button, and refreshes from the first page", async () => {
    const more = deferred<TicketsResult>();
    const refreshed = deferred<TicketsResult>();
    mocks.spaceTickets
      .mockResolvedValueOnce(ok([row("HAL-1")], "next-page"))
      .mockReturnValueOnce(more.promise)
      .mockReturnValueOnce(refreshed.promise);
    const { container } = renderView();
    await screen.findByText("HAL-1");
    expect(screen.getByText("1 loaded")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(mocks.spaceTickets).toHaveBeenCalledTimes(2));
    expect(mocks.spaceTickets).toHaveBeenLastCalledWith(
      "HAL",
      expect.anything(),
      expect.anything(),
      "next-page",
      50,
    );
    const moreButton = screen.getByRole("button", { name: /Loading/ }) as HTMLButtonElement;
    expect(moreButton.disabled).toBe(true);
    expect(container.querySelector(".sl-more .spin")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Refresh" }).querySelector(".spin")).toBeNull();

    await act(async () => {
      more.resolve(ok([row("HAL-2")], null));
    });
    expect(await screen.findByText("HAL-2")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Load more/ })).toBeNull();
    expect(screen.getByText("All 2 loaded")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(mocks.spaceTickets).toHaveBeenCalledTimes(3));
    expect(mocks.spaceTickets).toHaveBeenLastCalledWith(
      "HAL",
      expect.anything(),
      expect.anything(),
      null,
      50,
    );
    const refresh = screen.getByRole("button", { name: "Refresh" });
    expect(refresh.getAttribute("aria-busy")).toBe("true");
    expect(refresh.querySelector(".spin")).not.toBeNull();
    expect(screen.getByText("HAL-1")).toBeTruthy();

    await act(async () => {
      refreshed.resolve(ok([row("HAL-3")], null));
    });
    expect(await screen.findByText("HAL-3")).toBeTruthy();
    expect(screen.queryByText("HAL-1")).toBeNull();
    expect(screen.getByText("All 1 loaded")).toBeTruthy();
  });
});
