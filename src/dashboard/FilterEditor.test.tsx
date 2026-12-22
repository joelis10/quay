import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { Panel, PanelFilter } from "../bindings";
import { commands } from "../bindings";
import { FilterEditor } from "./FilterEditor";

vi.mock("../bindings", () => ({
  commands: { panelRows: vi.fn(), panelJql: vi.fn() },
  events: { cacheChanged: { listen: vi.fn() } },
  PANEL_ROWS_DEFAULT: 10,
  PANEL_ROWS_MAX: 50,
  PANEL_ROWS_SENSIBLE: 25,
}));

const panelJql = vi.mocked(commands.panelJql);
const JQL = "project in (HAL, BRT) AND statusCategory != Done";

function baseFilter(): PanelFilter {
  return {
    source: { kind: "spaces", value: ["HAL"] },
    matchMode: "all",
    conditions: [
      { kind: "lastPublicReply", negate: false, from: "client" },
      { kind: "updatedWithin", days: 14 },
      { kind: "space", negate: false, keys: ["HAL", "BRT"] },
    ],
    titleRules: [{ action: "prioritise", matcher: "contains", pattern: "URGENT" }],
    sort: "latestClientReply",
  };
}

function basePanel(): Panel {
  return {
    id: "client-replied",
    title: "Client replied",
    accent: "#e4572e",
    width: "twoThirds",
    tall: true,
    kind: { type: "tickets", compact: false, filter: baseFilter() },
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function dialog(): HTMLElement {
  return screen.getByRole("dialog", { name: "Edit panel" });
}

beforeEach(() => {
  panelJql.mockReset();
  panelJql.mockResolvedValue({ status: "ok", data: JQL });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("FilterEditor", () => {
  it("opens as an Edit panel dialog with the mockup fields and JQL", async () => {
    const { container } = render(
      <FilterEditor panel={basePanel()} onClose={vi.fn()} onSave={vi.fn()} />,
    );
    await flush();
    const dlg = dialog();
    expect((dlg as HTMLDialogElement).open || dlg.hasAttribute("open")).toBe(true);
    expect(dlg.querySelector(".dlg-h h2")?.textContent).toBe("Edit panel");

    const title = screen.getByLabelText("Title") as HTMLInputElement;
    expect(title.value).toBe("Client replied");

    const accents = within(dlg.querySelector(".accents.wide") as HTMLElement).getAllByRole("button");
    expect(accents).toHaveLength(10);
    expect(accents.slice(0, 9).map((button) => button.getAttribute("title"))).toEqual([
      "Halden orange",
      "Amber",
      "Olive",
      "Pine",
      "Teal",
      "Cobalt",
      "Plum",
      "Rose",
      "Graphite",
    ]);
    expect(accents.slice(0, 9).map((button) => (button as HTMLElement).style.getPropertyValue("--c"))).toEqual([
      "#e4572e",
      "#d39012",
      "#5f8a2a",
      "#1d6b57",
      "#0f7c86",
      "#2b59c3",
      "#7a3f8f",
      "#b8325a",
      "#4a525b",
    ]);
    expect(accents[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(accents[1]?.getAttribute("aria-pressed")).toBe("false");
    const custom = accents[9] as HTMLButtonElement;
    expect(custom.classList.contains("custom")).toBe(true);
    expect(custom.disabled).toBe(true);
    expect(custom.getAttribute("title")).toBe("Custom colour");

    const spacesButton = screen.getByRole("button", { name: "Spaces" });
    const jqlButton = screen.getByRole("button", { name: "JQL" });
    const savedFilter = screen.getByRole("button", { name: "Saved filter" }) as HTMLButtonElement;
    expect(spacesButton.getAttribute("aria-pressed")).toBe("true");
    expect(jqlButton.getAttribute("aria-pressed")).toBe("false");
    expect(savedFilter.disabled).toBe(true);
    expect((screen.getByLabelText("Spaces") as HTMLInputElement).value).toBe("HAL");
    expect(screen.queryByLabelText("JQL")).toBeNull();

    expect((screen.getByLabelText("Match") as HTMLSelectElement).value).toBe("all");
    const conditions = dlg.querySelectorAll(".cond:not(.title-rule)");
    expect(conditions).toHaveLength(3);
    const first = conditions[0] as HTMLElement;
    expect((within(first).getByLabelText("Condition") as HTMLSelectElement).value).toBe(
      "lastPublicReply",
    );
    expect((within(first).getByLabelText("Operator") as HTMLSelectElement).value).toBe("is");
    expect((within(first).getByLabelText("From") as HTMLSelectElement).value).toBe("client");
    const second = conditions[1] as HTMLElement;
    expect((within(second).getByLabelText("Days") as HTMLInputElement).value).toBe("14");
    const third = conditions[2] as HTMLElement;
    expect((within(third).getByLabelText("Space keys") as HTMLInputElement).value).toBe("HAL, BRT");

    const rule = dlg.querySelector(".cond.title-rule") as HTMLElement;
    expect((within(rule).getByLabelText("Title action") as HTMLSelectElement).value).toBe(
      "prioritise",
    );
    expect((within(rule).getByLabelText("Title matcher") as HTMLSelectElement).value).toBe(
      "contains",
    );
    expect((within(rule).getByLabelText("Title pattern") as HTMLInputElement).value).toBe("URGENT");

    expect((screen.getByLabelText("Sort") as HTMLSelectElement).value).toBe("latestClientReply");
    const rows = screen.getByLabelText("Rows") as HTMLInputElement;
    expect(rows.value).toBe("10");
    expect(rows.type).toBe("number");
    expect(rows.min).toBe("1");
    expect(rows.max).toBe("50");
    expect(rows.step).toBe("1");
    expect(rows.classList.contains("inp")).toBe(true);
    expect((screen.getByLabelText("Compact rows") as HTMLInputElement).checked).toBe(false);
    expect(dialog().querySelector(".rows-warn")).not.toBeNull();
    expect(dialog().querySelector(".rows-warn .tag.warn")).toBeNull();

    expect(panelJql).toHaveBeenCalledWith(baseFilter());
    const jql = dlg.querySelector(".dlg-f p");
    expect(jql?.textContent).toBe(JQL);
    expect(jql?.classList.contains("mono")).toBe(true);
    expect(jql?.classList.contains("jql")).toBe(true);
    expect(jql?.getAttribute("title")).toBe(JQL);
    expect(container.querySelector("#filters")).toBe(dlg);
  });

  it("edits the title and a condition and saves the new panel", async () => {
    panelJql.mockImplementation(async (filter) => ({
      status: "ok",
      data: filter.conditions.some(
        (condition) => condition.kind === "updatedWithin" && condition.days === 30,
      )
        ? "updated >= -30d"
        : JQL,
    }));
    const onSave = vi.fn();
    const onClose = vi.fn();
    render(<FilterEditor panel={basePanel()} onClose={onClose} onSave={onSave} />);
    await flush();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Renamed panel" } });

    const conditions = dialog().querySelectorAll(".cond:not(.title-rule)");
    const first = conditions[0] as HTMLElement;
    fireEvent.change(within(first).getByLabelText("Operator"), { target: { value: "not" } });
    fireEvent.change(within(first).getByLabelText("From"), { target: { value: "team" } });
    const second = conditions[1] as HTMLElement;
    fireEvent.change(within(second).getByLabelText("Days"), { target: { value: "30" } });
    await flush();
    expect(dialog().querySelector(".dlg-f p")?.textContent).toBe("updated >= -30d");

    fireEvent.click(screen.getByRole("button", { name: "Save panel" }));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    const updated = onSave.mock.calls[0]?.[0] as Panel;
    expect(updated.title).toBe("Renamed panel");
    expect(updated.id).toBe("client-replied");
    expect(updated.kind.type).toBe("tickets");
    if (updated.kind.type !== "tickets") throw new Error("expected ticket kind");
    expect(updated.kind.filter.conditions[0]).toEqual({
      kind: "lastPublicReply",
      negate: true,
      from: "team",
    });
    expect(updated.kind.filter.conditions[1]).toEqual({ kind: "updatedWithin", days: 30 });
    expect(updated.kind.filter.conditions[2]).toEqual({
      kind: "space",
      negate: false,
      keys: ["HAL", "BRT"],
    });
  });

  it("discards edits on Cancel and closes on Escape", async () => {
    const onSave = vi.fn();
    const onClose = vi.fn();
    const { unmount } = render(
      <FilterEditor panel={basePanel()} onClose={onClose} onSave={onSave} />,
    );
    await flush();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Discarded" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();
    unmount();

    const onClose2 = vi.fn();
    const onSave2 = vi.fn();
    render(<FilterEditor panel={basePanel()} onClose={onClose2} onSave={onSave2} />);
    await flush();
    fireEvent.keyDown(dialog(), { key: "Escape" });
    expect(onClose2).toHaveBeenCalledTimes(1);
    expect(onSave2).not.toHaveBeenCalled();
  });

  it("marks an invalid regex pattern aria-invalid and disables Save until fixed", async () => {
    const onSave = vi.fn();
    render(<FilterEditor panel={basePanel()} onClose={vi.fn()} onSave={onSave} />);
    await flush();
    const rule = dialog().querySelector(".cond.title-rule") as HTMLElement;
    const matcher = within(rule).getByLabelText("Title matcher");
    const pattern = within(rule).getByLabelText("Title pattern") as HTMLInputElement;
    const save = screen.getByRole("button", { name: "Save panel" }) as HTMLButtonElement;

    fireEvent.change(matcher, { target: { value: "regex" } });
    fireEvent.change(pattern, { target: { value: "(" } });
    expect(pattern.getAttribute("aria-invalid")).toBe("true");
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(pattern, { target: { value: "^URGENT" } });
    expect(pattern.hasAttribute("aria-invalid")).toBe(false);
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(onSave).toHaveBeenCalledTimes(1);
    const updated = onSave.mock.calls[0]?.[0] as Panel;
    if (updated.kind.type !== "tickets") throw new Error("expected ticket kind");
    expect(updated.kind.filter.titleRules[0]).toEqual({
      action: "prioritise",
      matcher: "regex",
      pattern: "^URGENT",
    });
  });

  it("disables Save for an existing invalid regex when opened", async () => {
    const panel = basePanel();
    if (panel.kind.type !== "tickets") throw new Error("expected ticket kind");
    panel.kind.filter.titleRules = [{ action: "exclude", matcher: "regex", pattern: "[" }];
    const onSave = vi.fn();
    render(<FilterEditor panel={panel} onClose={vi.fn()} onSave={onSave} />);
    await flush();
    expect(
      (screen.getByLabelText("Title pattern") as HTMLInputElement).getAttribute("aria-invalid"),
    ).toBe("true");
    const save = screen.getByRole("button", { name: "Save panel" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("edits accent, source, match mode, sort and compact", async () => {
    const onSave = vi.fn();
    render(<FilterEditor panel={basePanel()} onClose={vi.fn()} onSave={onSave} />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Cobalt" }));
    expect(screen.getByRole("button", { name: "Cobalt" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByRole("button", { name: "Halden orange" }).getAttribute("aria-pressed")).toBe(
      "false",
    );

    fireEvent.click(screen.getByRole("button", { name: "JQL" }));
    expect(screen.getByRole("button", { name: "JQL" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Spaces" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
    const textarea = screen.getByLabelText("JQL") as HTMLTextAreaElement;
    expect(textarea.classList.contains("mono")).toBe(true);
    fireEvent.change(textarea, { target: { value: "project = HAL" } });
    expect(textarea.value).toBe("project = HAL");
    await flush();
    expect(panelJql).toHaveBeenLastCalledWith(
      expect.objectContaining({ source: { kind: "jql", value: "project = HAL" } }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Spaces" }));
    const spaces = screen.getByLabelText("Spaces") as HTMLInputElement;
    fireEvent.change(spaces, { target: { value: "HAL, BRT" } });
    expect(spaces.value).toBe("HAL, BRT");
    fireEvent.change(screen.getByLabelText("Match"), { target: { value: "any" } });
    fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "priority" } });
    fireEvent.click(screen.getByLabelText("Compact rows"));

    fireEvent.click(screen.getByRole("button", { name: "Save panel" }));
    const updated = onSave.mock.calls[0]?.[0] as Panel;
    expect(updated.accent).toBe("#2b59c3");
    if (updated.kind.type !== "tickets") throw new Error("expected ticket kind");
    expect(updated.kind.compact).toBe(true);
    expect(updated.kind.filter.source).toEqual({ kind: "spaces", value: ["HAL", "BRT"] });
    expect(updated.kind.filter.matchMode).toBe("any");
    expect(updated.kind.filter.sort).toBe("priority");
  });

  it("edits and clamps rows and warns above 25", async () => {
    const onSave = vi.fn();
    render(<FilterEditor panel={basePanel()} onClose={vi.fn()} onSave={onSave} />);
    await flush();
    const input = screen.getByLabelText("Rows") as HTMLInputElement;
    const warn = () => dialog().querySelector(".rows-warn .tag.warn");

    fireEvent.change(input, { target: { value: "25" } });
    expect(input.value).toBe("25");
    expect(warn()).toBeNull();

    fireEvent.change(input, { target: { value: "26" } });
    expect(input.value).toBe("26");
    expect(warn()?.textContent).toBe("Over 25 rows can take a while to load");

    fireEvent.change(input, { target: { value: "999" } });
    expect(input.value).toBe("50");
    expect(warn()?.textContent).toBe("Over 25 rows can take a while to load");

    fireEvent.change(input, { target: { value: "0" } });
    expect(input.value).toBe("1");
    expect(warn()).toBeNull();

    fireEvent.change(input, { target: { value: "-4" } });
    expect(input.value).toBe("1");

    fireEvent.change(input, { target: { value: "" } });
    expect(input.value).toBe("1");

    fireEvent.change(input, { target: { value: "42" } });
    fireEvent.click(screen.getByRole("button", { name: "Save panel" }));
    const updated = onSave.mock.calls[0]?.[0] as Panel;
    expect(updated.rows).toBe(42);
  });

  it("shows no rows warning at 25 and warns at 26 for an existing panel", async () => {
    const panel = { ...basePanel(), rows: 25 };
    render(<FilterEditor panel={panel} onClose={vi.fn()} onSave={vi.fn()} />);
    await flush();
    const input = screen.getByLabelText("Rows") as HTMLInputElement;
    expect(input.value).toBe("25");
    expect(dialog().querySelector(".rows-warn .tag.warn")).toBeNull();
    fireEvent.change(input, { target: { value: "26" } });
    expect(dialog().querySelector(".rows-warn .tag.warn")?.textContent).toBe(
      "Over 25 rows can take a while to load",
    );
  });

  it("cycles the first condition through every kind and keeps its control", async () => {
    const onSave = vi.fn();
    render(<FilterEditor panel={basePanel()} onClose={vi.fn()} onSave={onSave} />);
    await flush();
    const cases: { kind: string; label: string; value: string }[] = [
      { kind: "lastPublicReply", label: "From", value: "me" },
      { kind: "quietFor", label: "Days", value: "9" },
      { kind: "updatedWithin", label: "Days", value: "21" },
      { kind: "space", label: "Space keys", value: "INT, OKA" },
      { kind: "assignee", label: "Assignee", value: "anyone" },
      { kind: "statusCategory", label: "Status category", value: "inProgress" },
      { kind: "priority", label: "Priority names", value: "High, Highest" },
    ];
    for (const item of cases) {
      const row = dialog().querySelector(".cond:not(.title-rule)") as HTMLElement;
      fireEvent.change(within(row).getByLabelText("Condition"), { target: { value: item.kind } });
      const currentRow = dialog().querySelector(".cond:not(.title-rule)") as HTMLElement;
      const control = within(currentRow).getByLabelText(item.label);
      fireEvent.change(control, { target: { value: item.value } });
      expect((control as HTMLInputElement | HTMLSelectElement).value).toBe(item.value);
    }
    const lastRow = dialog().querySelector(".cond:not(.title-rule)") as HTMLElement;
    expect((within(lastRow).getByLabelText("Priority names") as HTMLInputElement).value).toBe(
      "High, Highest",
    );
  });

  it("adds and removes conditions and title rules", async () => {
    const onSave = vi.fn();
    render(<FilterEditor panel={basePanel()} onClose={vi.fn()} onSave={onSave} />);
    await flush();
    expect(dialog().querySelectorAll(".cond:not(.title-rule)")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Add condition" }));
    expect(dialog().querySelectorAll(".cond:not(.title-rule)")).toHaveLength(4);
    const rows = dialog().querySelectorAll(".cond:not(.title-rule)");
    const last = rows[3] as HTMLElement;
    fireEvent.click(within(last).getByRole("button", { name: "Remove" }));
    expect(dialog().querySelectorAll(".cond:not(.title-rule)")).toHaveLength(3);

    expect(dialog().querySelectorAll(".cond.title-rule")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Add title rule" }));
    expect(dialog().querySelectorAll(".cond.title-rule")).toHaveLength(2);
    const rules = dialog().querySelectorAll(".cond.title-rule");
    const secondRule = rules[1] as HTMLElement;
    fireEvent.change(within(secondRule).getByLabelText("Title action"), {
      target: { value: "exclude" },
    });
    fireEvent.change(within(secondRule).getByLabelText("Title pattern"), {
      target: { value: "[Automated]" },
    });
    fireEvent.click(within(secondRule).getByRole("button", { name: "Remove" }));
    expect(dialog().querySelectorAll(".cond.title-rule")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Save panel" }));
    const updated = onSave.mock.calls[0]?.[0] as Panel;
    if (updated.kind.type !== "tickets") throw new Error("expected ticket kind");
    expect(updated.kind.filter.conditions).toHaveLength(3);
    expect(updated.kind.filter.titleRules).toHaveLength(1);
  });
});
