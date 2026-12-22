import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearPlanCache } from "./planCache";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type {
  Panel,
  QuickActionPlan,
  QuickActionPreset,
  QuickActionResult,
} from "../bindings";
import { deferred, flushPromises } from "../ticket/actions/testFixtures";
import {
  defaultPanelRows,
  FIXTURE_ME,
  starterDashboard,
} from "../fixtures/panels";

const mocks = vi.hoisted(() => ({
  panelRows: vi.fn(),
  quickActions: vi.fn(),
  saveQuickActions: vi.fn(),
  uiState: vi.fn(),
  setUiState: vi.fn(),
  planQuickAction: vi.fn(),
  runQuickAction: vi.fn(),
  undoQuickAction: vi.fn(),
  quickActionPeople: vi.fn(),
  openInJira: vi.fn(),
  listenCache: vi.fn(),
  spaces: vi.fn(),
  quickActionStatuses: vi.fn(),
  quickActionPriorities: vi.fn(),
  quickActionResolutions: vi.fn(),
  quickActionUserFields: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    panelRows: mocks.panelRows,
    quickActions: mocks.quickActions,
    saveQuickActions: mocks.saveQuickActions,
    uiState: mocks.uiState,
    setUiState: mocks.setUiState,
    planQuickAction: mocks.planQuickAction,
    runQuickAction: mocks.runQuickAction,
    undoQuickAction: mocks.undoQuickAction,
    quickActionPeople: mocks.quickActionPeople,
    openInJira: mocks.openInJira,
    spaces: mocks.spaces,
    quickActionStatuses: mocks.quickActionStatuses,
    quickActionPriorities: mocks.quickActionPriorities,
    quickActionResolutions: mocks.quickActionResolutions,
    quickActionUserFields: mocks.quickActionUserFields,
  },
  events: { cacheChanged: { listen: mocks.listenCache } },
  PANEL_ROWS_DEFAULT: 10,
  PANEL_ROWS_MAX: 50,
  PANEL_ROWS_SENSIBLE: 25,
}));

import { resetUiStateStoreForTests } from "../data/hooks";
import { ToastHost } from "../shell/Toast";
import { TicketPanel } from "../dashboard/TicketPanel";
import { PotsHost } from "./PotsHost";

const ticketPanel = (() => {
  const panel = starterDashboard.panels.find(
    (item) => item.kind.type === "tickets",
  );
  if (!panel) throw new Error("starter dashboard has no ticket panel");
  return panel as Panel;
})();

const TAKE_PRESET: QuickActionPreset = {
  id: "take",
  name: "I'll take it",
  changes: [
    { kind: "assignee", assignee: { kind: "me" } },
    { kind: "status", status: "In progress" },
  ],
  showIn: { send: false, pots: true, actions: true },
  spaces: { all: true, keys: [] },
};
const WAIT_PRESET: QuickActionPreset = {
  id: "wait",
  name: "Waiting for client",
  changes: [{ kind: "status", status: "Waiting for customer" }],
  showIn: { send: false, pots: true, actions: true },
  spaces: { all: true, keys: [] },
};
const READY_PRESET: QuickActionPreset = {
  id: "ready",
  name: "Ready for QA",
  changes: [{ kind: "status", status: "Ready" }],
  showIn: { send: false, pots: true, actions: false },
  spaces: { all: true, keys: [] },
};

function planFor(presetId: string, key = "HAL-482"): QuickActionPlan {
  if (presetId === "ready") {
    return {
      ticketKey: key,
      presetId,
      presetName: READY_PRESET.name,
      blockedReason: "No Ready status in Halden Logistics",
      asks: [],
      needsFields: [],
      steps: [
        {
          change: { kind: "status", status: "Ready" },
          outcome: {
            kind: "blocked",
            reason: "No Ready status in Halden Logistics",
          },
        },
      ],
    };
  }
  if (presetId === "take") {
    return {
      ticketKey: key,
      presetId,
      presetName: TAKE_PRESET.name,
      blockedReason: null,
      asks: [],
      needsFields: [],
      steps: [
        {
          change: { kind: "assignee", assignee: { kind: "me" } },
          outcome: { kind: "apply", summary: "assigned to you" },
        },
        {
          change: { kind: "status", status: "In progress" },
          outcome: { kind: "apply", summary: "moved to In progress" },
        },
      ],
    };
  }
  return {
    ticketKey: key,
    presetId,
    presetName: WAIT_PRESET.name,
    blockedReason: null,
    asks: [],
    needsFields: [],
    steps: [
      {
        change: { kind: "status", status: "Waiting for customer" },
        outcome: { kind: "apply", summary: "moved to Waiting for customer" },
      },
    ],
  };
}

const OK_RUN: QuickActionResult = {
  ticketKey: "HAL-482",
  presetId: "take",
  presetName: TAKE_PRESET.name,
  comment: null,
  steps: [
    {
      change: { kind: "assignee", assignee: { kind: "me" } },
      status: "applied",
      message: "assigned to you",
    },
    {
      change: { kind: "status", status: "In progress" },
      status: "applied",
      message: "moved to In progress",
    },
  ],
  failed: null,
  undoToken: "undo-pot",
  ticket: null,
};

function transfer() {
  return { setData: vi.fn(), effectAllowed: "", dropEffect: "none" };
}

function renderDashboard(onOpenSettings = vi.fn(), onOpenItem = vi.fn()) {
  return render(
    <ToastHost>
      <PotsHost onOpenSettings={onOpenSettings}>
        <TicketPanel
          panel={ticketPanel}
          me={FIXTURE_ME}
          onOpenItem={onOpenItem}
        />
      </PotsHost>
    </ToastHost>,
  );
}

async function rowEl(
  container: HTMLElement,
  key = "HAL-482",
): Promise<HTMLElement> {
  await waitFor(() => expect(mocks.panelRows).toHaveBeenCalled());
  const row = container.querySelector<HTMLElement>(`.row[data-key="${key}"]`);
  await waitFor(() => expect(row).not.toBeNull());
  if (!row) throw new Error(`missing row ${key}`);
  return row;
}

beforeEach(() => {
  vi.clearAllMocks();
  clearPlanCache();
  resetUiStateStoreForTests();
  mocks.listenCache.mockResolvedValue(() => {});
  mocks.panelRows.mockResolvedValue({ status: "ok", data: defaultPanelRows });
  mocks.quickActions.mockResolvedValue({
    status: "ok",
    data: { version: 2, presets: [TAKE_PRESET, WAIT_PRESET, READY_PRESET] },
  });
  mocks.saveQuickActions.mockImplementation((data: unknown) =>
    Promise.resolve({ status: "ok", data }),
  );
  mocks.uiState.mockResolvedValue({ status: "ok", data: null });
  mocks.setUiState.mockResolvedValue({ status: "ok", data: null });
  mocks.planQuickAction.mockImplementation((key: string, id: string) =>
    Promise.resolve({ status: "ok", data: planFor(id, key) }),
  );
  mocks.runQuickAction.mockResolvedValue({ status: "ok", data: OK_RUN });
  mocks.undoQuickAction.mockResolvedValue({
    status: "ok",
    data: {
      ticketKey: "HAL-482",
      restored: ["assignee", "status"],
      skipped: [],
      failed: null,
      commentKept: false,
      ticket: null,
    },
  });
  mocks.quickActionPeople.mockResolvedValue({
    status: "ok",
    data: [
      {
        accountId: "acct-priya",
        displayName: "Priya Nandakumar",
        kind: "atlassian",
        email: null,
        avatarUrl: null,
      },
    ],
  });
  mocks.openInJira.mockResolvedValue({ status: "ok", data: null });
  mocks.spaces.mockResolvedValue({ status: "ok", data: [] });
  mocks.quickActionStatuses.mockResolvedValue({ status: "ok", data: [] });
  mocks.quickActionPriorities.mockResolvedValue({ status: "ok", data: [] });
  mocks.quickActionResolutions.mockResolvedValue({ status: "ok", data: [] });
  mocks.quickActionUserFields.mockResolvedValue({ status: "ok", data: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Pots on dashboard rows", () => {
  it("explains a drop on a pot that turns out to be unavailable, and Close dismisses it", async () => {
    const readyPlan = deferred<{ status: "ok"; data: QuickActionPlan }>();
    mocks.planQuickAction.mockImplementation((key: string, id: string) =>
      id === "ready"
        ? readyPlan.promise
        : Promise.resolve({ status: "ok", data: planFor(id, key) }),
    );
    const { container } = renderDashboard(vi.fn());
    const row = await rowEl(container);
    const dataTransfer = transfer();
    fireEvent.dragStart(row, { dataTransfer });
    const overlay = await screen.findByRole("dialog", {
      name: "Drop to update",
    });
    const readyPot = overlay.querySelector<HTMLElement>('[data-pot="ready"]');
    if (!readyPot) throw new Error("missing pot");
    // Dropped while the pot is still being worked out.
    fireEvent.dragOver(readyPot, { dataTransfer });
    fireEvent.drop(readyPot, { dataTransfer });
    fireEvent.dragEnd(row, { dataTransfer });
    expect(
      screen.getByRole("dialog", { name: "Drop to update" }),
    ).not.toBeNull();
    await act(async () => {
      readyPlan.resolve({ status: "ok", data: planFor("ready") });
      await flushPromises();
    });
    const notice = await screen.findByRole("dialog", {
      name: "Nothing changed",
    });
    expect(notice.textContent).toContain(
      "can\u2019t be used on HAL-482: No Ready status in Halden Logistics.",
    );
    expect(notice.textContent).toContain(
      "Try dragging the ticket again, into a different pot.",
    );
    expect(screen.queryByRole("dialog", { name: "Drop to update" })).toBeNull();
    expect(mocks.runQuickAction).not.toHaveBeenCalled();
    fireEvent.click(within(notice).getByRole("button", { name: "Close" }));
    expect(
      screen.queryByRole("dialog", { name: "Nothing changed" }),
    ).toBeNull();
  });

  it("shows a remembered plan at once, still asks Jira again, and notices when a pot works again", async () => {
    const { container } = renderDashboard(vi.fn());
    const row = await rowEl(container);
    fireEvent.dragStart(row, { dataTransfer: transfer() });
    let overlay = await screen.findByRole("dialog", { name: "Drop to update" });
    await waitFor(() =>
      expect(
        overlay.querySelector('[data-pot="ready"]')?.classList.contains("off"),
      ).toBe(true),
    );
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Drop to update" }),
      ).toBeNull(),
    );

    // The Space has since gained the status: Jira now says the pot works.
    const fresh = deferred<{ status: "ok"; data: QuickActionPlan }>();
    mocks.planQuickAction.mockImplementation((key: string, id: string) =>
      id === "ready"
        ? fresh.promise
        : Promise.resolve({ status: "ok", data: planFor(id, key) }),
    );
    mocks.planQuickAction.mockClear();
    fireEvent.dragStart(row, { dataTransfer: transfer() });
    overlay = await screen.findByRole("dialog", { name: "Drop to update" });
    const readyPot = overlay.querySelector<HTMLElement>('[data-pot="ready"]');
    // Remembered answer straight away, with a spinner while it's checked again.
    expect(readyPot?.classList.contains("off")).toBe(true);
    expect(readyPot?.querySelector(".pot-spin .spin")).not.toBeNull();
    await waitFor(() =>
      expect(mocks.planQuickAction).toHaveBeenCalledWith("HAL-482", "ready"),
    );
    await act(async () => {
      fresh.resolve({
        status: "ok",
        data: { ...planFor("ready"), blockedReason: null, steps: [] },
      });
      await flushPromises();
    });
    await waitFor(() =>
      expect(readyPot?.classList.contains("off")).toBe(false),
    );
    expect(readyPot?.querySelector(".why")).toBeNull();
  });

  it("opens the overlay while dragging, resolves pots lazily, runs on drop and toasts with Undo", async () => {
    const readyPlan = deferred<{ status: "ok"; data: QuickActionPlan }>();
    mocks.planQuickAction.mockImplementation((key: string, id: string) =>
      id === "ready"
        ? readyPlan.promise
        : Promise.resolve({ status: "ok", data: planFor(id, key) }),
    );
    const write = deferred<{ status: "ok"; data: QuickActionResult }>();
    mocks.runQuickAction.mockReturnValue(write.promise);
    const onOpenSettings = vi.fn();
    const onOpenItem = vi.fn();
    const { container } = renderDashboard(onOpenSettings, onOpenItem);
    const row = await rowEl(container);
    expect(row.getAttribute("draggable")).toBe("true");

    const dataTransfer = transfer();
    fireEvent.dragStart(row, { dataTransfer });
    const overlay = await screen.findByRole("dialog", {
      name: "Drop to update",
    });
    expect(overlay.classList.contains("on")).toBe(true);
    const carry = overlay.querySelector(".carry");
    expect(carry?.textContent).toContain("HAL-482");
    expect(carry?.textContent).toContain(
      defaultPanelRows.rows[0]?.summary ?? "",
    );
    const gridStyle =
      overlay.querySelector(".pots-grid")?.getAttribute("style") ?? "";
    expect(gridStyle).toContain("grid-template-columns: repeat(3,");
    expect(gridStyle).toContain("grid-template-rows: repeat(2,");
    expect(overlay.querySelectorAll(".pot")).toHaveLength(3);

    await waitFor(() => {
      expect(mocks.planQuickAction).toHaveBeenCalledWith("HAL-482", "take");
      expect(mocks.planQuickAction).toHaveBeenCalledWith("HAL-482", "wait");
      expect(mocks.planQuickAction).toHaveBeenCalledWith("HAL-482", "ready");
    });
    const takePot = overlay.querySelector<HTMLElement>('[data-pot="take"]');
    const readyPot = overlay.querySelector<HTMLElement>('[data-pot="ready"]');
    if (!takePot || !readyPot) throw new Error("missing pots");
    // Unknown plan: enabled with a small spinner, never greyed yet.
    expect(readyPot.classList.contains("off")).toBe(false);
    expect(readyPot.querySelector(".pot-spin .spin")).not.toBeNull();

    await act(async () => {
      readyPlan.resolve({ status: "ok", data: planFor("ready") });
      await flushPromises();
    });
    await waitFor(() => expect(readyPot.classList.contains("off")).toBe(true));
    expect(readyPot.querySelector(".why")?.textContent).toBe(
      "No Ready status in Halden Logistics",
    );
    expect(takePot.classList.contains("off")).toBe(false);
    expect(takePot.querySelector(".why")).toBeNull();
    expect(takePot.querySelector("h3")?.textContent).toBe("I'll take it");

    fireEvent.dragOver(takePot, { dataTransfer, clientY: 10 });
    expect(takePot.classList.contains("over")).toBe(true);
    fireEvent.drop(takePot, { dataTransfer, clientY: 10 });
    fireEvent.dragEnd(row, { dataTransfer });
    await waitFor(() => expect(mocks.runQuickAction).toHaveBeenCalledTimes(1));
    expect(mocks.runQuickAction).toHaveBeenCalledWith(
      "HAL-482",
      "take",
      expect.objectContaining({
        comment: null,
        replyType: null,
        fromSend: false,
        asks: {},
        fields: {},
        skipMissingFields: false,
      }),
    );
    // dragend after a handled drop keeps the overlay while the run is in flight.
    expect(
      screen
        .getByRole("dialog", { name: "Drop to update" })
        .querySelector(".pot.running .pot-spin .spin"),
    ).not.toBeNull();

    await act(async () => {
      write.resolve({ status: "ok", data: OK_RUN });
      await flushPromises();
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Drop to update" }),
      ).toBeNull(),
    );
    expect(screen.getByRole("status").textContent).toContain(
      "assigned to you, moved to In progress",
    );
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(mocks.undoQuickAction).toHaveBeenCalledWith("HAL-482", "undo-pot"),
    );
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(
        "Restored assignee, status",
      ),
    );

    // A plain click still opens the ticket as before.
    fireEvent.click(row);
    expect(onOpenItem).toHaveBeenCalledWith("ticket:HAL-482");
    expect(onOpenSettings).not.toHaveBeenCalled();
  });

  it("drags a compact chip with the key and summary instead of the whole row", async () => {
    const { container } = renderDashboard(vi.fn());
    const row = await rowEl(container);
    const setDragImage = vi.fn();
    fireEvent.dragStart(row, {
      dataTransfer: { ...transfer(), setDragImage },
      clientX: 300,
      clientY: 200,
    });
    expect(setDragImage).toHaveBeenCalledTimes(1);
    const [chip, x, y] = setDragImage.mock.calls[0] as [
      HTMLElement,
      number,
      number,
    ];
    expect(chip.className).toBe("drag-chip");
    expect(chip.querySelector(".key")?.textContent).toBe(
      row.querySelector(".key")?.textContent,
    );
    expect(chip.querySelector(".drag-chip-t")?.textContent).toBe(
      row.querySelector(".title")?.textContent,
    );
    expect([x, y]).toEqual([14, 16]);
    expect(chip.isConnected).toBe(true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(chip.isConnected).toBe(false);
  });

  it("opens the overlay only after dragstart returns, and not at all for a drag that ends at once", async () => {
    const { container } = renderDashboard(vi.fn());
    const row = await rowEl(container);
    // WebKit cancels a drag if the page is covered while dragstart runs.
    fireEvent.dragStart(row, { dataTransfer: transfer() });
    expect(screen.queryByRole("dialog", { name: "Drop to update" })).toBeNull();
    fireEvent.dragEnd(row);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(screen.queryByRole("dialog", { name: "Drop to update" })).toBeNull();

    fireEvent.dragStart(row, { dataTransfer: transfer() });
    expect(
      await screen.findByRole("dialog", { name: "Drop to update" }),
    ).not.toBeNull();
  });

  it("cancels with Esc, uses the stored layout and links Edit pots to Settings", async () => {
    const stored = JSON.stringify({
      layout: "2x2",
      order: [],
      ifSpaceCant: "grey",
      ifMoreFields: "ask",
    });
    mocks.uiState.mockImplementation((key: string) =>
      Promise.resolve({ status: "ok", data: key === "pots" ? stored : null }),
    );
    const onOpenSettings = vi.fn();
    const { container } = renderDashboard(onOpenSettings);
    const row = await rowEl(container);
    fireEvent.dragStart(row, { dataTransfer: transfer() });
    const overlay = await screen.findByRole("dialog", {
      name: "Drop to update",
    });
    expect(
      overlay.querySelector(".pots-grid")?.getAttribute("style"),
    ).toContain("grid-template-columns: repeat(2,");
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Drop to update" }),
      ).toBeNull(),
    );
    expect(mocks.runQuickAction).not.toHaveBeenCalled();

    fireEvent.dragStart(row, { dataTransfer: transfer() });
    const again = await screen.findByRole("dialog", { name: "Drop to update" });
    fireEvent.click(within(again).getByRole("button", { name: "Edit pots" }));
    expect(onOpenSettings).toHaveBeenCalledWith("pots");
    expect(screen.queryByRole("dialog", { name: "Drop to update" })).toBeNull();
  });

  it("opens from the row context menu by keyboard and navigates pots with arrows and Enter", async () => {
    const { container } = renderDashboard();
    const row = await rowEl(container);
    row.focus();
    fireEvent.keyDown(row, { key: "F10", shiftKey: true });
    const rowMenu = await screen.findByRole("dialog", {
      name: "Ticket actions",
    });
    const move = within(rowMenu).getByRole("button", { name: "Move to pot" });
    fireEvent.click(move);
    const overlay = await screen.findByRole("dialog", {
      name: "Drop to update",
    });
    await waitFor(() =>
      expect(overlay.querySelectorAll(".pot").length).toBe(3),
    );
    await waitFor(() =>
      expect((document.activeElement as HTMLElement | null)?.dataset.pot).toBe(
        "take",
      ),
    );
    const take = overlay.querySelector<HTMLElement>(
      '[data-pot="take"]',
    ) as HTMLElement;
    const wait = overlay.querySelector<HTMLElement>(
      '[data-pot="wait"]',
    ) as HTMLElement;
    fireEvent.keyDown(take, { key: "ArrowDown" });
    expect(document.activeElement).toBe(wait);
    fireEvent.keyDown(wait, { key: "ArrowRight" });
    expect(document.activeElement).toBe(take);
    fireEvent.keyDown(take, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(wait);
    fireEvent.keyDown(wait, { key: "Enter" });
    await waitFor(() => expect(mocks.runQuickAction).toHaveBeenCalledTimes(1));
    expect(mocks.runQuickAction.mock.calls[0]?.[1]).toBe("wait");
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Drop to update" }),
      ).toBeNull(),
    );
  });

  it("asks for a person in an anchored picker before running from a pot", async () => {
    const askPreset: QuickActionPreset = {
      id: "ask",
      name: "Pass to someone",
      changes: [{ kind: "assignee", assignee: { kind: "ask" } }],
      showIn: { send: false, pots: true, actions: false },
      spaces: { all: true, keys: [] },
    };
    mocks.quickActions.mockResolvedValue({
      status: "ok",
      data: { version: 2, presets: [askPreset] },
    });
    mocks.planQuickAction.mockResolvedValue({
      status: "ok",
      data: {
        ticketKey: "HAL-482",
        presetId: "ask",
        presetName: "Pass to someone",
        blockedReason: null,
        asks: [{ field: "assignee", label: "Assignee" }],
        needsFields: [],
        steps: [
          {
            change: { kind: "assignee", assignee: { kind: "ask" } },
            outcome: { kind: "ask", field: "assignee", label: "Assignee" },
          },
        ],
      },
    });
    const { container } = renderDashboard();
    const row = await rowEl(container);
    fireEvent.dragStart(row, { dataTransfer: transfer() });
    const overlay = await screen.findByRole("dialog", {
      name: "Drop to update",
    });
    const pot = await waitFor(() => {
      const el = overlay.querySelector<HTMLElement>('[data-pot="ask"]');
      if (!el) throw new Error("pot not rendered yet");
      return el;
    });
    await waitFor(() => expect(pot.querySelector(".pot-spin")).toBeNull());
    fireEvent.drop(pot, { dataTransfer: transfer(), clientY: 10 });
    fireEvent.dragEnd(row, { dataTransfer: transfer() });
    const picker = await screen.findByRole("dialog", { name: "Pick Assignee" });
    const option = await within(picker).findByRole("option", {
      name: /Priya Nandakumar/,
    });
    fireEvent.click(option);
    await waitFor(() => expect(mocks.runQuickAction).toHaveBeenCalledTimes(1));
    expect(mocks.runQuickAction).toHaveBeenCalledWith(
      "HAL-482",
      "ask",
      expect.objectContaining({
        asks: { assignee: "acct-priya" },
        comment: null,
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Drop to update" }),
      ).toBeNull(),
    );
  });
});
