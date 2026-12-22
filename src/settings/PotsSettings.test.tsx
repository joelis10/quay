import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { QuickActionPreset, QuickActions } from "../bindings";

const mocks = vi.hoisted(() => ({
  quickActions: vi.fn(),
  saveQuickActions: vi.fn(),
  uiState: vi.fn(),
  setUiState: vi.fn(),
  listenCache: vi.fn(),
  uiStore: new Map<string, unknown>(),
}));

vi.mock("../bindings", () => ({
  commands: {
    quickActions: mocks.quickActions,
    saveQuickActions: mocks.saveQuickActions,
    uiState: mocks.uiState,
    setUiState: mocks.setUiState,
  },
  events: { cacheChanged: { listen: mocks.listenCache } },
}));

import { resetUiStateStoreForTests } from "../data/hooks";
import { PotsSettings } from "./PotsSettings";
import { DEFAULT_POTS_SETTINGS, type PotsSettingsState } from "../actions/model";

const PRESETS: QuickActionPreset[] = [
  {
    id: "take",
    name: "I'll take it",
    changes: [
      { kind: "assignee", assignee: { kind: "me" } },
      { kind: "status", status: "In progress" },
    ],
    showIn: { send: false, pots: true, actions: true },
    spaces: { all: true, keys: [] },
  },
  {
    id: "wait",
    name: "Send and wait for customer",
    changes: [{ kind: "status", status: "Waiting for customer" }],
    showIn: { send: true, pots: false, actions: true },
    spaces: { all: true, keys: [] },
  },
  {
    id: "resolve",
    name: "Send and resolve",
    changes: [
      { kind: "status", status: "Resolved" },
      { kind: "resolution", resolution: "Done" },
    ],
    showIn: { send: true, pots: true, actions: true },
    spaces: { all: true, keys: [] },
  },
];

function storedPots(): PotsSettingsState | undefined {
  return mocks.uiStore.get("pots") as PotsSettingsState | undefined;
}

async function renderLoaded() {
  const utils = render(<PotsSettings onOpenSettings={vi.fn()} />);
  await screen.findByRole("list", { name: "Pots" });
  return utils;
}

function rowIds(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll<HTMLElement>(".pot-row")).map(
    (row) => row.dataset.id ?? "",
  );
}

function row(id: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`.pot-row[data-id="${id}"]`);
  if (!el) throw new Error(`missing row ${id}`);
  return el;
}

function rect(height = 52): DOMRect {
  return {
    top: 0,
    bottom: height,
    left: 0,
    right: 600,
    width: 600,
    height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect;
}

function fireDrag(el: Element, type: string, extra: Record<string, unknown> = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, extra);
  fireEvent(el, event);
}

function transfer() {
  return { setData: vi.fn(), effectAllowed: "", dropEffect: "" };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetUiStateStoreForTests();
  mocks.uiStore.clear();
  mocks.listenCache.mockResolvedValue(() => {});
  mocks.uiState.mockImplementation((key: string) =>
    Promise.resolve({
      status: "ok",
      data: mocks.uiStore.has(key) ? JSON.stringify(mocks.uiStore.get(key)) : null,
    }),
  );
  mocks.setUiState.mockImplementation((key: string, value: string) => {
    mocks.uiStore.set(key, JSON.parse(value) as unknown);
    return Promise.resolve({ status: "ok", data: null });
  });
  mocks.quickActions.mockResolvedValue({
    status: "ok",
    data: { version: 2, presets: PRESETS } satisfies QuickActions,
  });
  mocks.saveQuickActions.mockImplementation((data: QuickActions) =>
    Promise.resolve({ status: "ok", data }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PotsSettings", () => {
  it("shows layout, policies, preset order and the edit link", async () => {
    const onOpenSettings = vi.fn();
    render(<PotsSettings onOpenSettings={onOpenSettings} />);
    await screen.findByRole("list", { name: "Pots" });
    expect(screen.getByRole("heading", { level: 2, name: "Pots" })).toBeTruthy();

    const layout = screen.getByRole("group", { name: "Pots layout" });
    expect(within(layout).getByRole("button", { name: "2 × 3" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(
      (screen.getByLabelText("If a Space can't make a change") as HTMLSelectElement).value,
    ).toBe("grey");
    expect((screen.getByLabelText("If Jira needs more fields") as HTMLSelectElement).value).toBe(
      "ask",
    );

    expect(rowIds(document.body)).toEqual(["take", "wait", "resolve"]);
    expect(
      (within(row("take")).getByRole("checkbox") as HTMLInputElement).checked,
    ).toBe(true);
    expect(
      (within(row("wait")).getByRole("checkbox") as HTMLInputElement).checked,
    ).toBe(false);
    expect(row("take").textContent).toContain("Status: In progress");

    fireEvent.click(screen.getByRole("button", { name: "Edit quick actions" }));
    expect(onOpenSettings).toHaveBeenCalledWith("actions");
  });

  it("stores layout and policies in the pots ui key", async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole("button", { name: "3 × 3" }));
    expect(storedPots()?.layout).toBe("3x3");
    fireEvent.click(screen.getByRole("button", { name: "2 × 2" }));
    expect(storedPots()?.layout).toBe("2x2");
    expect(storedPots()?.ifSpaceCant).toBe(DEFAULT_POTS_SETTINGS.ifSpaceCant);

    fireEvent.change(screen.getByLabelText("If a Space can't make a change"), {
      target: { value: "skip" },
    });
    fireEvent.change(screen.getByLabelText("If Jira needs more fields"), {
      target: { value: "skip" },
    });
    expect(storedPots()?.ifSpaceCant).toBe("skip");
    expect(storedPots()?.ifMoreFields).toBe("skip");
  });

  it("uses stored order and appends presets not in it", async () => {
    mocks.uiStore.set("pots", { order: ["resolve", "take"] });
    await renderLoaded();
    expect(rowIds(document.body)).toEqual(["resolve", "take", "wait"]);
  });

  it("turns a preset into a pot and persists showIn.pots", async () => {
    await renderLoaded();
    const wait = row("wait");
    fireEvent.click(within(wait).getByRole("checkbox"));
    await waitFor(() => expect(mocks.saveQuickActions).toHaveBeenCalledTimes(1));
    const saved = mocks.saveQuickActions.mock.calls[0]?.[0] as QuickActions;
    expect(saved.presets.find((preset) => preset.id === "wait")?.showIn.pots).toBe(true);
    await waitFor(() =>
      expect((within(row("wait")).getByRole("checkbox") as HTMLInputElement).checked).toBe(true),
    );
  });

  it("reorders presets with Alt+Arrow keys and stores the order", async () => {
    await renderLoaded();
    const wait = row("wait");
    wait.focus();
    fireEvent.keyDown(wait, { key: "ArrowUp", altKey: true });
    expect(storedPots()?.order).toEqual(["wait", "take", "resolve"]);
    expect(screen.getByRole("status").textContent).toBe("Moved Send and wait for customer to position 1 of 3");
    await waitFor(() => expect(document.activeElement).toBe(row("wait")));
    expect(rowIds(document.body)).toEqual(["wait", "take", "resolve"]);

    const resolve = row("resolve");
    resolve.focus();
    fireEvent.keyDown(resolve, { key: "ArrowDown", altKey: true });
    expect(storedPots()?.order).toEqual(["wait", "take", "resolve"]);
    expect(screen.getByRole("status").textContent).toBe("Send and resolve is already last");
  });

  it("reorders presets by dragging a row onto another", async () => {
    await renderLoaded();
    const take = row("take");
    const resolve = row("resolve");
    vi.spyOn(resolve, "getBoundingClientRect").mockReturnValue(rect());
    const dataTransfer = transfer();
    fireDrag(take, "dragstart", { dataTransfer });
    fireDrag(resolve, "dragover", { dataTransfer, clientY: 40 });
    fireDrag(resolve, "drop", { dataTransfer, clientY: 40 });
    expect(storedPots()?.order).toEqual(["wait", "resolve", "take"]);
    fireDrag(take, "dragend", { dataTransfer });
  });
});
