import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { QuickActionPreset, QuickActions, Status, UserRef } from "../bindings";
import { deferred } from "../ticket/actions/testFixtures";

const mocks = vi.hoisted(() => ({
  quickActions: vi.fn(),
  saveQuickActions: vi.fn(),
  spaces: vi.fn(),
  listenCache: vi.fn(),
  quickActionStatuses: vi.fn(),
  quickActionPriorities: vi.fn(),
  quickActionResolutions: vi.fn(),
  quickActionUserFields: vi.fn(),
  quickActionPeople: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    quickActions: mocks.quickActions,
    saveQuickActions: mocks.saveQuickActions,
    spaces: mocks.spaces,
    quickActionStatuses: mocks.quickActionStatuses,
    quickActionPriorities: mocks.quickActionPriorities,
    quickActionResolutions: mocks.quickActionResolutions,
    quickActionUserFields: mocks.quickActionUserFields,
    quickActionPeople: mocks.quickActionPeople,
  },
  events: { cacheChanged: { listen: mocks.listenCache } },
}));

import { QuickActionsSettings } from "./QuickActionsSettings";

const PRESETS: QuickActionPreset[] = [
  {
    id: "wait",
    name: "Send and wait for customer",
    changes: [{ kind: "status", status: "Waiting for customer" }],
    showIn: { send: true, pots: false, actions: true },
    spaces: { all: true, keys: [] },
  },
  {
    id: "qa",
    name: "Pass to QA with a very long preset name that clamps to two lines in the list",
    changes: [
      {
        kind: "userField",
        field: "Approvers",
        value: { kind: "person", accountId: "u-priya", displayName: "Priya Nandakumar" },
      },
    ],
    showIn: { send: false, pots: true, actions: false },
    spaces: { all: false, keys: ["HAL"] },
  },
];

const STATUSES: Status[] = [
  { id: "2", name: "Waiting for customer", category: "inProgress" },
  { id: "9", name: "Triage", category: "toDo" },
];

const PRIYA: UserRef = {
  accountId: "u-priya",
  displayName: "Priya Nandakumar",
  kind: "atlassian",
  email: "priya@example.test",
  avatarUrl: "https://example.test/priya.png",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.quickActions.mockResolvedValue({
    status: "ok",
    data: { version: 2, presets: PRESETS } satisfies QuickActions,
  });
  mocks.saveQuickActions.mockImplementation((data: QuickActions) =>
    Promise.resolve({ status: "ok", data }),
  );
  mocks.spaces.mockResolvedValue({
    status: "ok",
    data: [
      {
        space: { id: "1", key: "HAL", name: "Halden Logistics" },
        colour: "#e4572e",
        source: "logo",
        count: 3,
      },
      {
        space: { id: "2", key: "OKA", name: "Okapi Studio" },
        colour: "#5f8a2a",
        source: "logo",
        count: 0,
      },
    ],
  });
  mocks.listenCache.mockResolvedValue(() => {});
  mocks.quickActionStatuses.mockResolvedValue({ status: "ok", data: STATUSES });
  mocks.quickActionPriorities.mockResolvedValue({
    status: "ok",
    data: [
      { id: "1", name: "Highest" },
      { id: "2", name: "High" },
    ],
  });
  mocks.quickActionResolutions.mockResolvedValue({
    status: "ok",
    data: [
      { id: "1", name: "Done" },
      { id: "2", name: "Duplicate" },
    ],
  });
  mocks.quickActionUserFields.mockResolvedValue({
    status: "ok",
    data: [{ id: "customfield_10050", name: "Approvers", multi: true }],
  });
  mocks.quickActionPeople.mockResolvedValue({ status: "ok", data: [PRIYA] });
});

async function renderLoaded() {
  const utils = render(<QuickActionsSettings />);
  await screen.findByText("Send and wait for customer");
  return utils;
}

describe("QuickActionsSettings", () => {
  it("lists presets with clamped names, one-line descriptions and Send/Pots/Actions tags", async () => {
    const { container } = await renderLoaded();
    expect(screen.getByRole("heading", { name: "Quick actions" })).toBeTruthy();
    const rows = container.querySelectorAll<HTMLElement>(".preset-row");
    expect(rows).toHaveLength(2);
    const first = rows[0] as HTMLElement;
    expect(within(first).getByText("Send and wait for customer")).toBeTruthy();
    expect(first.querySelector(".d")?.textContent).toBe("Status: Waiting for customer");
    expect(Array.from(first.querySelectorAll(".tags .tag")).map((tag) => tag.textContent)).toEqual([
      "Send",
      "Actions",
    ]);
    expect(within(first).getByRole("button", { name: "Edit Send and wait for customer" })).toBeTruthy();

    const second = rows[1] as HTMLElement;
    expect(second.querySelector(".d")?.textContent).toBe("Approvers: Priya Nandakumar");
    expect(Array.from(second.querySelectorAll(".tags .tag")).map((tag) => tag.textContent)).toEqual([
      "Pots",
    ]);
    expect(screen.getByRole("button", { name: "New preset" })).toBeTruthy();
  });

  it("shows spinners in lookup controls and fills them from the user's account", async () => {
    const statuses = deferred<{ status: "ok"; data: Status[] }>();
    mocks.quickActionStatuses.mockReturnValue(statuses.promise);
    const priorities = deferred<{ status: "ok"; data: { id: string; name: string }[] }>();
    mocks.quickActionPriorities.mockReturnValue(priorities.promise);
    await renderLoaded();

    fireEvent.click(screen.getByRole("button", { name: "Edit Send and wait for customer" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit preset" });
    const valueCell = dialog.querySelectorAll(".chg")[0] as HTMLElement;
    expect(valueCell.querySelector(".ctl-loading .spin")).not.toBeNull();
    expect(valueCell.textContent).toContain("Loading statuses");
    // Stable control height: the loading control is the same select-height box.
    expect(valueCell.querySelector(".sel.ctl-loading")).not.toBeNull();

    statuses.resolve({ status: "ok", data: STATUSES });
    priorities.resolve({ status: "ok", data: [{ id: "1", name: "Highest" }] });
    const statusSelect = await within(valueCell).findByLabelText("Status value 1");
    expect(Array.from((statusSelect as HTMLSelectElement).options).map((option) => option.value)).toEqual([
      "",
      "Triage",
      "Waiting for customer",
    ]);
    expect((statusSelect as HTMLSelectElement).value).toBe("Waiting for customer");

    // Adding a priority change uses the priorities from the account, not a fixed list.
    fireEvent.click(within(dialog).getByRole("button", { name: "Add change" }));
    const rows = dialog.querySelectorAll(".chg");
    expect(rows).toHaveLength(2);
    const secondRow = rows[1] as HTMLElement;
    fireEvent.change(within(secondRow).getByLabelText("Field 2"), {
      target: { value: "priority" },
    });
    const prioritySelect = (await within(secondRow).findByLabelText(
      "Priority value 2",
    )) as HTMLSelectElement;
    expect(Array.from(prioritySelect.options).map((option) => option.value)).toEqual([
      "",
      "Highest",
    ]);
  });

  it("shows the chosen person's name in the select beside a muted Change button, inside the row", async () => {
    await renderLoaded();
    fireEvent.click(
      screen.getByRole("button", { name: /Edit Pass to QA with a very long preset name/ }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Edit preset" });
    const change = dialog.querySelector(".chg") as HTMLElement;
    const select = (await within(change).findByLabelText(
      "Approvers value 1",
    )) as HTMLSelectElement;
    expect(select.value).toBe("person");
    expect(select.selectedOptions[0]?.textContent).toBe("Priya Nandakumar");
    expect(Array.from(select.options).map((option) => option.value)).toEqual([
      "ask",
      "me",
      "sameAsAssignee",
      "person",
      "choose",
    ]);
    expect(select.options[4]?.textContent).toBe("Choose a person…");
    expect(within(change).getByRole("button", { name: "Change" })).toBeTruthy();
    expect(change.querySelector(".person-chosen")).toBeNull();
    expect(change.querySelector(".people-picker")).toBeNull();
    // One select and one inline text button: nothing wraps onto another line.
    expect(change.querySelectorAll(".chg-val .person-cell > *")).toHaveLength(2);
    expect(change.querySelectorAll(".chg-val > *")).toHaveLength(1);
  });

  it("searches people as you type in a modal, picks a value and closes the modal", async () => {
    await renderLoaded();
    fireEvent.click(
      screen.getByRole("button", { name: /Edit Pass to QA with a very long preset name/ }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Edit preset" });
    const change = dialog.querySelector(".chg") as HTMLElement;
    const changeButton = await within(change).findByRole("button", { name: "Change" });
    changeButton.focus();
    fireEvent.click(changeButton);

    const picker = await screen.findByRole("dialog", { name: "Choose a person" });
    expect(change.querySelector(".people-picker")).toBeNull();
    const search = await within(picker).findByRole("searchbox", { name: "Search people" });
    await within(picker).findByText("Priya Nandakumar");
    const opt = picker.querySelector(".people-opt") as HTMLElement;
    expect(opt.querySelector("img.av")?.getAttribute("src")).toBe(
      "https://example.test/priya.png",
    );

    fireEvent.change(search, { target: { value: "pri" } });
    await waitFor(
      () => expect(mocks.quickActionPeople).toHaveBeenCalledWith("pri", ["HAL"]),
      { timeout: 1500 },
    );
    await within(picker).findByText("Priya Nandakumar");
    fireEvent.click(within(picker).getByRole("option", { name: /Priya Nandakumar/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose a person" })).toBeNull());
    expect(screen.getByRole("dialog", { name: "Edit preset" })).toBeTruthy();
    expect(change.querySelector(".people-picker")).toBeNull();
    const select = within(change).getByLabelText("Approvers value 1") as HTMLSelectElement;
    expect(select.value).toBe("person");
    expect(select.selectedOptions[0]?.textContent).toBe("Priya Nandakumar");
    expect(within(change).getByRole("button", { name: "Change" })).toBeTruthy();
  });

  it("chooses an assignee in the people modal and saves the usual person shape", async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole("button", { name: "Edit Send and wait for customer" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit preset" });
    const change = dialog.querySelector(".chg") as HTMLElement;
    fireEvent.change(within(change).getByLabelText("Field 1"), {
      target: { value: "assignee" },
    });
    const select = (await within(change).findByLabelText(
      "Assignee value 1",
    )) as HTMLSelectElement;
    expect(select.value).toBe("ask");
    select.focus();
    fireEvent.change(select, { target: { value: "choose" } });

    const picker = await screen.findByRole("dialog", { name: "Choose a person" });
    expect(select.value).toBe("ask");
    expect(select.selectedOptions[0]?.textContent).toBe("Ask each time");
    fireEvent.click(await within(picker).findByRole("option", { name: /Priya Nandakumar/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose a person" })).toBeNull());
    expect(select.value).toBe("person");
    expect(select.selectedOptions[0]?.textContent).toBe("Priya Nandakumar");
    expect(within(change).getByRole("button", { name: "Change" })).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Save preset" }));
    await waitFor(() => expect(mocks.saveQuickActions).toHaveBeenCalledTimes(1));
    const saved = mocks.saveQuickActions.mock.calls[0]?.[0] as QuickActions;
    const edited = saved.presets.find((preset) => preset.id === "wait") as QuickActionPreset;
    expect(edited.changes).toEqual([
      {
        kind: "assignee",
        assignee: {
          kind: "person",
          accountId: "u-priya",
          displayName: "Priya Nandakumar",
        },
      },
    ]);
  });

  it("cancelling the people modal keeps the previous value and Esc returns focus to the opener", async () => {
    await renderLoaded();
    fireEvent.click(
      screen.getByRole("button", { name: /Edit Pass to QA with a very long preset name/ }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Edit preset" });
    const change = dialog.querySelector(".chg") as HTMLElement;
    const select = (await within(change).findByLabelText(
      "Approvers value 1",
    )) as HTMLSelectElement;
    select.focus();
    fireEvent.change(select, { target: { value: "choose" } });

    let picker = await screen.findByRole("dialog", { name: "Choose a person" });
    expect(select.value).toBe("person");
    expect(select.selectedOptions[0]?.textContent).toBe("Priya Nandakumar");
    const search = await within(picker).findByRole("searchbox", { name: "Search people" });
    fireEvent.keyDown(search, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose a person" })).toBeNull());
    expect(screen.getByRole("dialog", { name: "Edit preset" })).toBeTruthy();
    expect(select.value).toBe("person");
    expect(select.selectedOptions[0]?.textContent).toBe("Priya Nandakumar");
    expect(document.activeElement).toBe(select);

    // Esc from the Change button also closes only the people modal.
    const changeButton = within(change).getByRole("button", { name: "Change" });
    changeButton.focus();
    fireEvent.click(changeButton);
    picker = await screen.findByRole("dialog", { name: "Choose a person" });
    fireEvent.keyDown(within(picker).getByRole("searchbox", { name: "Search people" }), {
      key: "Escape",
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose a person" })).toBeNull());
    expect(screen.getByRole("dialog", { name: "Edit preset" })).toBeTruthy();
    expect(document.activeElement).toBe(changeButton);

    // A backdrop press closes only the people modal too.
    fireEvent.click(changeButton);
    picker = await screen.findByRole("dialog", { name: "Choose a person" });
    fireEvent.click(picker);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose a person" })).toBeNull());
    expect(screen.getByRole("dialog", { name: "Edit preset" })).toBeTruthy();
    expect(document.activeElement).toBe(changeButton);
  });

  it("cancelling after choosing 'Choose a person…' on a non-person value reverts the select", async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole("button", { name: "Edit Send and wait for customer" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit preset" });
    const change = dialog.querySelector(".chg") as HTMLElement;
    fireEvent.change(within(change).getByLabelText("Field 1"), {
      target: { value: "assignee" },
    });
    const select = (await within(change).findByLabelText(
      "Assignee value 1",
    )) as HTMLSelectElement;
    expect(select.value).toBe("ask");
    select.focus();
    fireEvent.change(select, { target: { value: "choose" } });
    const picker = await screen.findByRole("dialog", { name: "Choose a person" });
    expect(select.value).toBe("ask");
    fireEvent.keyDown(within(picker).getByRole("searchbox", { name: "Search people" }), {
      key: "Escape",
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose a person" })).toBeNull());
    expect(select.value).toBe("ask");
    expect(select.selectedOptions[0]?.textContent).toBe("Ask each time");
    expect(document.activeElement).toBe(select);
  });

  it("flags a person value with an empty account id on save", async () => {
    mocks.quickActions.mockResolvedValue({
      status: "ok",
      data: {
        version: 2,
        presets: [
          {
            id: "broken",
            name: "Broken assignee",
            changes: [
              {
                kind: "assignee",
                assignee: { kind: "person", accountId: "  ", displayName: "Priya Nandakumar" },
              },
            ],
            showIn: { send: true, pots: false, actions: true },
            spaces: { all: true, keys: [] },
          } satisfies QuickActionPreset,
        ],
      } satisfies QuickActions,
    });
    render(<QuickActionsSettings />);
    await screen.findByText("Broken assignee");
    fireEvent.click(screen.getByRole("button", { name: "Edit Broken assignee" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit preset" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save preset" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Pick a person");
    expect(mocks.saveQuickActions).not.toHaveBeenCalled();
  });

  it("validates a new preset and saves it with the chosen locations and Spaces", async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole("button", { name: "New preset" }));
    const dialog = await screen.findByRole("dialog", { name: "New preset" });
    expect(mocks.quickActionStatuses).toHaveBeenCalledWith([]);

    fireEvent.click(within(dialog).getByRole("button", { name: "Save preset" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Give the preset a name");

    fireEvent.change(within(dialog).getByLabelText("Name"), {
      target: { value: "Triage quickly" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save preset" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Pick a status");

    const statusSelect = await within(dialog).findByLabelText("Status value 1");
    fireEvent.change(statusSelect, { target: { value: "Triage" } });
    fireEvent.click(within(dialog).getByLabelText("Pots"));
    fireEvent.click(within(dialog).getByLabelText("Actions menu"));

    // The scope boxes load from the account's Spaces.
    await within(dialog).findByText("Halden Logistics");
    fireEvent.click(within(dialog).getByLabelText("All Spaces"));
    expect(mocks.quickActionStatuses).toHaveBeenLastCalledWith(["HAL", "OKA"]);
    fireEvent.click(within(dialog).getByLabelText("Okapi Studio"));

    fireEvent.click(within(dialog).getByRole("button", { name: "Save preset" }));
    await waitFor(() => expect(mocks.saveQuickActions).toHaveBeenCalledTimes(1));
    const saved = mocks.saveQuickActions.mock.calls[0]?.[0] as QuickActions;
    expect(saved.version).toBe(2);
    expect(saved.presets).toHaveLength(3);
    const created = saved.presets[2] as QuickActionPreset;
    expect(created.name).toBe("Triage quickly");
    expect(created.changes).toEqual([{ kind: "status", status: "Triage" }]);
    expect(created.showIn).toEqual({ send: true, pots: true, actions: false });
    expect(created.spaces).toEqual({ all: false, keys: ["HAL"] });
    expect(created.id).toMatch(/^qa-/);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("confirms before deleting a preset", async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole("button", { name: "Edit Send and wait for customer" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit preset" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(within(dialog).getByText("Delete this preset?")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep" }));
    expect(within(dialog).queryByText("Delete this preset?")).toBeNull();
    expect(mocks.saveQuickActions).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete preset" }));
    await waitFor(() => expect(mocks.saveQuickActions).toHaveBeenCalledTimes(1));
    const saved = mocks.saveQuickActions.mock.calls[0]?.[0] as QuickActions;
    expect(saved.presets.map((preset) => preset.id)).toEqual(["qa"]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
