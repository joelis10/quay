import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  QuickActionChange,
  QuickActionPlan,
  QuickActionPreset,
  QuickActionResult,
  Ticket,
} from "../bindings";
import { deferred, flushPromises, makeTicket, PRIYA } from "../ticket/actions/testFixtures";

const mocks = vi.hoisted(() => ({
  appInfo: vi.fn(),
  quickActions: vi.fn(),
  saveQuickActions: vi.fn(),
  uiState: vi.fn(),
  setUiState: vi.fn(),
  planQuickAction: vi.fn(),
  runQuickAction: vi.fn(),
  undoQuickAction: vi.fn(),
  quickActionPeople: vi.fn(),
  openInJira: vi.fn(),
  spaces: vi.fn(),
  listenCache: vi.fn(),
  quickActionStatuses: vi.fn(),
  quickActionPriorities: vi.fn(),
  quickActionResolutions: vi.fn(),
  quickActionUserFields: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    appInfo: mocks.appInfo,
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
}));

import { resetUiStateStoreForTests } from "../data/hooks";
import { ToastHost } from "../shell/Toast";
import { QuickActionsMenu } from "./QuickActionsMenu";

type ToastProbeProps = { ticket: Ticket; onTicket: (ticket: Ticket) => void; onOpenSettings?: (section: "actions" | "pots") => void };

function Harness(props: ToastProbeProps) {
  return (
    <ToastHost>
      <QuickActionsMenu {...props} />
    </ToastHost>
  );
}

const WAIT_CHANGE: QuickActionChange = { kind: "status", status: "Waiting for customer" };
const TAKE_CHANGE: QuickActionChange = { kind: "status", status: "In progress" };
const READY_CHANGE: QuickActionChange = { kind: "status", status: "Ready" };

const WAIT_PRESET: QuickActionPreset = {
  id: "wait",
  name: "Send and wait for customer",
  changes: [{ kind: "replyType", reply: "internalNote" }, WAIT_CHANGE],
  showIn: { send: true, pots: false, actions: true },
  spaces: { all: true, keys: [] },
};
const TAKE_PRESET: QuickActionPreset = {
  id: "take",
  name: "I'll take it",
  changes: [{ kind: "assignee", assignee: { kind: "me" } }, TAKE_CHANGE],
  showIn: { send: false, pots: true, actions: true },
  spaces: { all: true, keys: [] },
};
const READY_PRESET: QuickActionPreset = {
  id: "ready",
  name: "Ready for QA",
  changes: [READY_CHANGE],
  showIn: { send: false, pots: true, actions: true },
  spaces: { all: true, keys: [] },
};
const OTHER_SPACE_PRESET: QuickActionPreset = {
  id: "brt",
  name: "Brightwell only",
  changes: [{ kind: "priority", priority: "High" }],
  showIn: { send: true, pots: false, actions: true },
  spaces: { all: false, keys: ["BRT"] },
};
const POTS_ONLY_PRESET: QuickActionPreset = {
  id: "pots",
  name: "Pots only",
  changes: [{ kind: "label", label: "triage" }],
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
      steps: [{ change: READY_CHANGE, outcome: { kind: "blocked", reason: "No Ready status in Halden Logistics" } }],
    };
  }
  const preset = [WAIT_PRESET, TAKE_PRESET, READY_PRESET].find((item) => item.id === presetId);
  const change = preset?.changes[preset.changes.length - 1] ?? WAIT_CHANGE;
  const summary = presetId === "take" ? "moved to In progress" : "moved to Waiting for customer";
  return {
    ticketKey: key,
    presetId,
    presetName: preset?.name ?? presetId,
    blockedReason: null,
    asks: [],
    needsFields: [],
    steps: [{ change, outcome: { kind: "apply", summary } }],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetUiStateStoreForTests();
  mocks.appInfo.mockResolvedValue({ status: "ok", data: { version: "0.1.0", platform: "macos" } });
  mocks.quickActions.mockResolvedValue({
    status: "ok",
    data: {
      version: 2,
      presets: [WAIT_PRESET, TAKE_PRESET, READY_PRESET, OTHER_SPACE_PRESET, POTS_ONLY_PRESET],
    },
  });
  mocks.saveQuickActions.mockImplementation((data: unknown) => Promise.resolve({ status: "ok", data }));
  mocks.uiState.mockResolvedValue({ status: "ok", data: null });
  mocks.setUiState.mockResolvedValue({ status: "ok", data: null });
  mocks.planQuickAction.mockImplementation((key: string, id: string) =>
    Promise.resolve({ status: "ok", data: planFor(id, key) }),
  );
  mocks.runQuickAction.mockResolvedValue({
    status: "ok",
    data: {
      ticketKey: "HAL-482",
      presetId: "wait",
      presetName: WAIT_PRESET.name,
      comment: null,
      steps: [{ change: WAIT_CHANGE, status: "applied", message: "moved to Waiting for customer" }],
      failed: null,
      undoToken: "undo-h",
      ticket: makeTicket({ key: "HAL-482", status: WAIT_CHANGE.kind === "status" ? { id: "2", name: "Waiting for customer", category: "inProgress" } : undefined }),
    } satisfies QuickActionResult,
  });
  mocks.undoQuickAction.mockResolvedValue({
    status: "ok",
    data: {
      ticketKey: "HAL-482",
      restored: ["status"],
      skipped: [],
      failed: null,
      commentKept: false,
      ticket: makeTicket({ key: "HAL-482" }),
    },
  });
  mocks.quickActionPeople.mockResolvedValue({ status: "ok", data: [PRIYA] });
  mocks.openInJira.mockResolvedValue({ status: "ok", data: null });
  mocks.spaces.mockResolvedValue({ status: "ok", data: [] });
  mocks.listenCache.mockResolvedValue(() => {});
  mocks.quickActionStatuses.mockResolvedValue({ status: "ok", data: [] });
  mocks.quickActionPriorities.mockResolvedValue({ status: "ok", data: [] });
  mocks.quickActionResolutions.mockResolvedValue({ status: "ok", data: [] });
  mocks.quickActionUserFields.mockResolvedValue({ status: "ok", data: [] });
});

function waitTicket() {
  return makeTicket({ key: "HAL-482", status: { id: "1", name: "Waiting for support", category: "toDo" } });
}

describe("QuickActionsMenu", () => {
  it("lists actions presets for this Space, greys blocked ones with the why and plans lazily", async () => {
    const waitPlan = deferred<{ status: "ok"; data: QuickActionPlan }>();
    mocks.planQuickAction.mockImplementation((key: string, id: string) =>
      id === "wait"
        ? waitPlan.promise
        : Promise.resolve({ status: "ok", data: planFor(id, key) }),
    );
    const onOpenSettings = vi.fn();
    render(<Harness ticket={waitTicket()} onTicket={vi.fn()} onOpenSettings={onOpenSettings} />);
    await waitFor(() => expect(mocks.quickActions).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Quick actions" }));
    const menu = await screen.findByRole("menu", { name: "Quick actions" });
    const waitItem = await within(menu).findByRole("menuitem", {
      name: /Send and wait for customer/,
    });
    expect(waitItem.querySelector(".spin")).not.toBeNull();
    expect(waitItem.textContent).toContain("Status: Waiting for customer");
    expect(waitItem.textContent).not.toContain("Reply type");
    expect((waitItem as HTMLButtonElement).disabled).toBe(false);

    expect(within(menu).queryByText(/Brightwell only/)).toBeNull();
    expect(within(menu).queryByText(/Pots only/)).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: /I'll take it/ })).toBeTruthy();

    const readyItem = await within(menu).findByRole("menuitem", { name: /Ready for QA/ });
    await waitFor(() => expect((readyItem as HTMLButtonElement).disabled).toBe(true));
    expect(readyItem.textContent).toContain("No Ready status in Halden Logistics");
    expect(mocks.planQuickAction).toHaveBeenCalledWith("HAL-482", "wait");
    expect(mocks.planQuickAction).toHaveBeenCalledWith("HAL-482", "take");
    expect(mocks.planQuickAction).toHaveBeenCalledWith("HAL-482", "ready");
    expect(mocks.planQuickAction).not.toHaveBeenCalledWith("HAL-482", "brt");
    expect(mocks.planQuickAction).not.toHaveBeenCalledWith("HAL-482", "pots");

    await act(async () => {
      waitPlan.resolve({ status: "ok", data: planFor("wait") });
      await flushPromises();
    });
    await waitFor(() => expect(waitItem.querySelector(".spin")).toBeNull());

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Manage presets" }));
    expect(onOpenSettings).toHaveBeenCalledWith("actions");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("explains a preset chosen before it was known to be unavailable, and runs nothing", async () => {
    const readyPlan = deferred<{ status: "ok"; data: QuickActionPlan }>();
    mocks.planQuickAction.mockImplementation((key: string, id: string) =>
      id === "ready" ? readyPlan.promise : Promise.resolve({ status: "ok", data: planFor(id, key) }),
    );
    render(<Harness ticket={waitTicket()} onTicket={vi.fn()} />);
    await waitFor(() => expect(mocks.quickActions).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Quick actions" }));
    const menu = await screen.findByRole("menu", { name: "Quick actions" });
    // Still being checked, so it can be chosen.
    fireEvent.click(await within(menu).findByRole("menuitem", { name: /Ready for QA/ }));
    await act(async () => {
      readyPlan.resolve({ status: "ok", data: planFor("ready") });
      await flushPromises();
    });
    const notice = await screen.findByRole("dialog", { name: "Nothing changed" });
    expect(notice.textContent).toContain("No Ready status in Halden Logistics.");
    expect(notice.textContent).toContain("Choose a different quick action.");
    expect(mocks.runQuickAction).not.toHaveBeenCalled();
    fireEvent.click(within(notice).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Nothing changed" })).toBeNull();
  });

  it("runs without a comment, keeps the label with a spinner, refreshes the ticket and offers Undo", async () => {
    const write = deferred<{ status: "ok"; data: QuickActionResult }>();
    mocks.runQuickAction.mockReturnValue(write.promise);
    const fresh = makeTicket({ key: "HAL-482", status: { id: "3", name: "In progress", category: "inProgress" } });
    const afterUndo = makeTicket({ key: "HAL-482" });
    mocks.undoQuickAction.mockResolvedValue({
      status: "ok",
      data: {
        ticketKey: "HAL-482",
        restored: ["assignee", "status"],
        skipped: [],
        failed: null,
        commentKept: false,
        ticket: afterUndo,
      },
    });
    const onTicket = vi.fn();
    render(<Harness ticket={waitTicket()} onTicket={onTicket} />);
    await waitFor(() => expect(mocks.quickActions).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Quick actions" }));
    const menu = await screen.findByRole("menu", { name: "Quick actions" });
    fireEvent.click(await within(menu).findByRole("menuitem", { name: /I'll take it/ }));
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
    const button = screen.getByRole("button", { name: "Quick actions" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.querySelector(".spin")).not.toBeNull();
    expect(button.textContent).toBe("Quick actions");

    await act(async () => {
      write.resolve({
        status: "ok",
        data: {
          ticketKey: "HAL-482",
          presetId: "take",
          presetName: TAKE_PRESET.name,
          comment: null,
          steps: [
            { change: { kind: "assignee", assignee: { kind: "me" } }, status: "applied", message: "assigned to you" },
            { change: TAKE_CHANGE, status: "applied", message: "moved to In progress" },
          ],
          failed: null,
          undoToken: "undo-take",
          ticket: fresh,
        },
      });
      await flushPromises();
    });
    expect(onTicket).toHaveBeenCalledWith(fresh);
    expect(screen.getByRole("status").textContent).toContain("assigned to you, moved to In progress");
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(mocks.undoQuickAction).toHaveBeenCalledWith("HAL-482", "undo-take"));
    await waitFor(() => expect(onTicket).toHaveBeenCalledWith(afterUndo));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain("Restored assignee, status"),
    );
  });

  it("opens with Cmd+., ignores typing in inputs, works with keyboard and returns focus on Esc", async () => {
    const onTicket = vi.fn();
    render(
      <ToastHost>
        <input aria-label="Draft field" />
        <QuickActionsMenu ticket={waitTicket()} onTicket={onTicket} />
      </ToastHost>,
    );
    await waitFor(() => expect(mocks.quickActions).toHaveBeenCalled());
    const input = screen.getByLabelText("Draft field");
    input.focus();
    fireEvent.keyDown(input, { key: ".", metaKey: true });
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.keyDown(document.body, { key: ".", metaKey: true });
    const menu = await screen.findByRole("menu", { name: "Quick actions" });
    const first = await within(menu).findByRole("menuitem", {
      name: /Send and wait for customer/,
    });
    await waitFor(() => expect(document.activeElement).toBe(first));
    fireEvent.keyDown(first, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    const trigger = screen.getByRole("button", { name: "Quick actions" });
    expect(document.activeElement).toBe(trigger);

    fireEvent.keyDown(document.body, { key: ".", metaKey: true });
    const again = await screen.findByRole("menu", { name: "Quick actions" });
    const item = await within(again).findByRole("menuitem", {
      name: /Send and wait for customer/,
    });
    await waitFor(() => expect(document.activeElement).toBe(item));
    fireEvent.keyDown(item, { key: "Enter" });
    await waitFor(() => expect(mocks.runQuickAction).toHaveBeenCalledTimes(1));
    expect(mocks.runQuickAction.mock.calls[0]?.[1]).toBe("wait");
  });

  it("asks for a person in an anchored picker before running", async () => {
    const askPreset: QuickActionPreset = {
      id: "ask",
      name: "Pass to someone",
      changes: [{ kind: "assignee", assignee: { kind: "ask" } }],
      showIn: { send: false, pots: false, actions: true },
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
    render(<Harness ticket={waitTicket()} onTicket={vi.fn()} />);
    await waitFor(() => expect(mocks.quickActions).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Quick actions" }));
    const menu = await screen.findByRole("menu", { name: "Quick actions" });
    fireEvent.click(await within(menu).findByRole("menuitem", { name: /Pass to someone/ }));
    const picker = await screen.findByRole("dialog", { name: "Pick Assignee" });
    const option = await within(picker).findByRole("option", { name: /Priya Nandakumar/ });
    fireEvent.click(option);
    await waitFor(() => expect(mocks.runQuickAction).toHaveBeenCalledTimes(1));
    expect(mocks.runQuickAction).toHaveBeenCalledWith(
      "HAL-482",
      "ask",
      expect.objectContaining({ asks: { assignee: "acct-priya" }, comment: null }),
    );
  });

  it("follows the Pots Skip policies for blocked changes and missing fields", async () => {
    const skipPreset: QuickActionPreset = {
      id: "skip",
      name: "Skip missing",
      changes: [{ kind: "resolution", resolution: "Done" }],
      showIn: { send: false, pots: false, actions: true },
      spaces: { all: true, keys: [] },
    };
    mocks.uiState.mockImplementation((key: string) =>
      Promise.resolve({
        status: "ok",
        data:
          key === "pots"
            ? JSON.stringify({ layout: "2x3", order: [], ifSpaceCant: "skip", ifMoreFields: "skip" })
            : null,
      }),
    );
    mocks.quickActions.mockResolvedValue({
      status: "ok",
      data: { version: 2, presets: [skipPreset] },
    });
    mocks.planQuickAction.mockResolvedValue({
      status: "ok",
      data: {
        ticketKey: "HAL-482",
        presetId: "skip",
        presetName: "Skip missing",
        blockedReason: "No Done resolution in Halden Logistics",
        asks: [],
        needsFields: [
          { key: "resolution", name: "Resolution", kind: "resolution", multi: false, options: [] },
        ],
        steps: [],
      },
    });
    render(<Harness ticket={waitTicket()} onTicket={vi.fn()} />);
    await waitFor(() => expect(mocks.quickActions).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Quick actions" }));
    const menu = await screen.findByRole("menu", { name: "Quick actions" });
    const item = await within(menu).findByRole("menuitem", { name: /Skip missing/ });
    await waitFor(() => expect(item.querySelector(".spin")).toBeNull());
    expect((item as HTMLButtonElement).disabled).toBe(false);
    expect(item.querySelector(".qa-why")).toBeNull();
    fireEvent.click(item);
    await waitFor(() => expect(mocks.runQuickAction).toHaveBeenCalledTimes(1));
    expect(mocks.runQuickAction).toHaveBeenCalledWith(
      "HAL-482",
      "skip",
      expect.objectContaining({ skipMissingFields: true, fields: {} }),
    );
    expect(screen.queryByRole("dialog", { name: "More fields needed" })).toBeNull();
  });

  it("shows a partial failure as a toast listing what was done", async () => {
    mocks.runQuickAction.mockResolvedValue({
      status: "ok",
      data: {
        ticketKey: "HAL-482",
        presetId: "take",
        presetName: TAKE_PRESET.name,
        comment: null,
        steps: [
          { change: { kind: "priority", priority: "High" }, status: "applied", message: "set priority to High" },
          {
            change: TAKE_CHANGE,
            status: "failed",
            message: "Couldn't change the status: Jira returned 500: Internal server error",
          },
        ],
        failed: "Couldn't change the status: Jira returned 500: Internal server error",
        undoToken: null,
        ticket: null,
      },
    });
    const onTicket = vi.fn();
    render(<Harness ticket={waitTicket()} onTicket={onTicket} />);
    await waitFor(() => expect(mocks.quickActions).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Quick actions" }));
    const menu = await screen.findByRole("menu", { name: "Quick actions" });
    fireEvent.click(await within(menu).findByRole("menuitem", { name: /I'll take it/ }));
    await waitFor(() => expect(mocks.runQuickAction).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      const text = screen.getByRole("status").textContent ?? "";
      expect(text).toContain("Couldn't change the status");
      expect(text).toContain("Done: set priority to High.");
    });
    expect(onTicket).not.toHaveBeenCalled();
  });
});
