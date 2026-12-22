import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { CommandError, Panel, PanelFilter, PanelRow, PanelRows, UserRef } from "../bindings";
import { commands, events } from "../bindings";
import {
  compactPanelRows,
  defaultPanelRows,
  emptyPanelRows,
  fixtureNow,
  FIXTURE_ME,
  worstPanelRows,
} from "../fixtures/panels";
import {
  PANEL_REVEAL_MS,
  PANEL_SKELETON_DELAY_MS,
  TicketPanel,
} from "./TicketPanel";

vi.mock("../bindings", () => ({
  commands: { panelRows: vi.fn(), panelJql: vi.fn() },
  events: { cacheChanged: { listen: vi.fn() } },
  PANEL_ROWS_DEFAULT: 10,
  PANEL_ROWS_MAX: 50,
  PANEL_ROWS_SENSIBLE: 25,
}));

type RowsResponse =
  | { status: "ok"; data: PanelRows }
  | { status: "error"; error: CommandError };

const panelRows = vi.mocked(commands.panelRows);
const panelJql = vi.mocked(commands.panelJql);
const listen = vi.mocked(events.cacheChanged.listen);

let capturedListener: (() => void) | null = null;
let unlisten: Mock<() => void>;

function baseFilter(): PanelFilter {
  return {
    source: { kind: "spaces", value: [] },
    matchMode: "all",
    conditions: [
      { kind: "lastPublicReply", negate: false, from: "client" },
      { kind: "statusCategory", negate: true, category: "done" },
      { kind: "updatedWithin", days: 14 },
    ],
    titleRules: [{ action: "prioritise", matcher: "contains", pattern: "URGENT" }],
    sort: "latestClientReply",
  };
}

function basePanel(compact = false): Panel {
  return {
    id: "client-replied",
    title: "Client replied",
    accent: "#e4572e",
    width: "twoThirds",
    tall: true,
    kind: { type: "tickets", compact, filter: baseFilter() },
  };
}

function withUpdatedDays(panel: Panel, days: number): Panel {
  if (panel.kind.type !== "tickets") return panel;
  return {
    ...panel,
    kind: {
      ...panel.kind,
      filter: {
        ...panel.kind.filter,
        conditions: panel.kind.filter.conditions.map((condition) =>
          condition.kind === "updatedWithin" ? { ...condition, days } : condition,
        ),
      },
    },
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function person(accountId: string, displayName: string, kind: UserRef["kind"] = "atlassian"): UserRef {
  return { accountId, displayName, kind };
}

function rowByKey(container: HTMLElement, key: string): HTMLElement {
  const el = container.querySelector<HTMLElement>(`.row[data-key="${key}"]`);
  if (!el) throw new Error(`missing row ${key}`);
  return el;
}

beforeEach(() => {
  unlisten = vi.fn<() => void>();
  capturedListener = null;
  vi.spyOn(Date, "now").mockReturnValue(fixtureNow);
  panelRows.mockReset();
  panelJql.mockReset();
  panelJql.mockResolvedValue({ status: "ok", data: "project in (HAL, BRT)" });
  listen.mockReset();
  listen.mockImplementation((callback) => {
    capturedListener = callback as unknown as () => void;
    return Promise.resolve(unlisten);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("TicketPanel loading", () => {
  it("shows a spinner in .n and skeleton rows while syncedAt is null", async () => {
    panelRows.mockResolvedValue({
      status: "ok",
      data: { rows: [], total: 0, syncedAt: null },
    });
    const { container } = render(<TicketPanel panel={basePanel()} me={FIXTURE_ME} />);
    expect(container.querySelector(".n .spin")).not.toBeNull();
    await flush();
    expect(container.querySelector(".n .spin")).not.toBeNull();
    expect(container.querySelector(".empty-state")).toBeNull();
    const rows = container.querySelector<HTMLElement>(".rows");
    expect(rows?.classList.contains("rows-pending")).toBe(true);
    expect(rows?.style.getPropertyValue("--space")).toBe("#e4572e");
    const skeleton = container.querySelectorAll(".row-skel");
    expect(skeleton).toHaveLength(10);
    expect(skeleton[0]?.getAttribute("aria-hidden")).toBe("true");
    expect(skeleton[0]?.querySelectorAll(".skel-bar")).toHaveLength(5);
  });

  it("sizes the skeleton from the panel's rows setting, including compact panels", async () => {
    panelRows.mockResolvedValue({
      status: "ok",
      data: { rows: [], total: 0, syncedAt: null },
    });
    const { container, rerender } = render(
      <TicketPanel panel={{ ...basePanel(), rows: 4 }} me={FIXTURE_ME} />,
    );
    await flush();
    expect(container.querySelectorAll(".row-skel")).toHaveLength(4);

    rerender(
      <TicketPanel panel={{ ...basePanel(true), rows: 3 }} me={FIXTURE_ME} />,
    );
    await flush();
    const compact = container.querySelector<HTMLElement>("ul.rows.compact");
    expect(compact?.querySelectorAll(".row-skel")).toHaveLength(3);
    expect(compact?.querySelector(".row-skel .age .skel-bar")).not.toBeNull();
    expect(compact?.querySelector(".row-skel .skel-status")).toBeNull();
    expect(compact?.querySelector(".row-skel .skel-av")).toBeNull();
    expect(compact?.querySelectorAll(".row-skel:first-child .skel-bar")).toHaveLength(4);
  });

  it("renders a cached panel without a skeleton or arrival animation", async () => {
    panelRows.mockResolvedValue({ status: "ok", data: defaultPanelRows });
    const { container } = render(<TicketPanel panel={basePanel()} me={FIXTURE_ME} />);
    await flush();
    expect(container.querySelector(".row-skel")).toBeNull();
    expect(container.querySelector(".rows")?.classList.contains("rows-pending")).toBe(false);
    expect(container.querySelectorAll(".row")).toHaveLength(8);
    expect(container.querySelector(".row-in")).toBeNull();
    expect(container.querySelector<HTMLElement>(".rows")?.style.height).toBe("");
  });

  it("reveals the real height and staggers rows when arriving after the skeleton", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(fixtureNow);
    let resolveRows!: (value: RowsResponse) => void;
    panelRows.mockImplementation(
      () =>
        new Promise<RowsResponse>((resolve) => {
          resolveRows = resolve;
        }),
    );
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const height = this.classList.contains("rows")
        ? this.querySelector(".row-skel")
          ? 320
          : 180
        : 0;
      return {
        height,
        width: 0,
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 0,
        bottom: height,
        toJSON: () => ({}),
      } as DOMRect;
    };
    try {
      const { container } = render(<TicketPanel panel={basePanel()} me={FIXTURE_ME} />);
      expect(container.querySelectorAll(".row-skel")).toHaveLength(10);
      act(() => {
        vi.advanceTimersByTime(PANEL_SKELETON_DELAY_MS + 10);
      });
      await act(async () => {
        resolveRows({ status: "ok", data: defaultPanelRows });
        await Promise.resolve();
        await Promise.resolve();
      });
      const rows = container.querySelector<HTMLElement>(".rows");
      expect(rows?.style.height).toBe("180px");
      expect(rows?.style.transition).toContain(`${PANEL_REVEAL_MS}ms`);
      expect(rows?.style.overflow).toBe("hidden");
      const arrived = Array.from(container.querySelectorAll<HTMLElement>(".row.row-in"));
      expect(arrived).toHaveLength(8);
      expect(arrived[3]?.style.getPropertyValue("--i")).toBe("3");
      act(() => {
        vi.advanceTimersByTime(PANEL_REVEAL_MS + 50);
      });
      expect(rows?.style.height).toBe("");
      expect(rows?.style.transition).toBe("");
      expect(rows?.style.overflow).toBe("");
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
    }
  });

  it("skips the skeleton wave timing and reveal animations with reduced motion", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(fixtureNow);
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) => ({ matches: query.includes("reduce") }) as MediaQueryList,
    );
    let resolveRows!: (value: RowsResponse) => void;
    panelRows.mockImplementation(
      () =>
        new Promise<RowsResponse>((resolve) => {
          resolveRows = resolve;
        }),
    );
    const { container } = render(<TicketPanel panel={basePanel()} me={FIXTURE_ME} />);
    act(() => {
      vi.advanceTimersByTime(PANEL_SKELETON_DELAY_MS + 100);
    });
    await act(async () => {
      resolveRows({ status: "ok", data: defaultPanelRows });
      await Promise.resolve();
      await Promise.resolve();
    });
    const rows = container.querySelector<HTMLElement>(".rows");
    expect(rows?.style.height).toBe("");
    expect(rows?.style.transition).toBe("");
    expect(container.querySelector(".row-in")).toBeNull();
  });

  it("shows a spinner before the first result arrives, then the count", async () => {
    let resolveRows!: (value: RowsResponse) => void;
    panelRows.mockImplementation(
      () =>
        new Promise<RowsResponse>((resolve) => {
          resolveRows = resolve;
        }),
    );
    const { container } = render(<TicketPanel panel={basePanel()} me={FIXTURE_ME} />);
    expect(container.querySelector(".n .spin")).not.toBeNull();
    expect(panelRows).toHaveBeenCalledTimes(1);
    expect(panelRows).toHaveBeenCalledWith(baseFilter(), 10);
    await act(async () => {
      resolveRows({ status: "ok", data: defaultPanelRows });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector(".n .spin")).toBeNull();
    expect(container.querySelector(".n")?.textContent).toBe("8");
    expect(container.querySelector(".rows")?.classList.contains("rows-pending")).toBe(false);
  });
});

describe("TicketPanel rows", () => {
  it("renders rows with the mockup classes and attributes", async () => {
    panelRows.mockResolvedValue({ status: "ok", data: defaultPanelRows });
    const { container } = render(<TicketPanel panel={basePanel()} me={FIXTURE_ME} />);
    await flush();

    const section = container.querySelector("section.panel");
    expect(section?.className).toBe("panel span-8 rows-2");
    expect((section as HTMLElement).style.getPropertyValue("--pc")).toBe("#e4572e");
    const headingId = section?.getAttribute("aria-labelledby");
    expect(headingId).toBeTruthy();
    expect(container.querySelector(`#${headingId}`)?.textContent).toBe("Client replied");
    expect(screen.getByRole("button", { name: "Filters" })).toBeTruthy();
    const options = screen.getByRole("button", { name: "Panel options" }) as HTMLButtonElement;
    expect(options.disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    const chips = Array.from(container.querySelectorAll(".chips .chip")).map((chip) => ({
      text: chip.textContent,
      prio: chip.classList.contains("prio"),
    }));
    expect(chips).toEqual([
      { text: "Last public reply client", prio: false },
      { text: "Status category not Done", prio: false },
      { text: "Updated 14 days", prio: false },
      { text: "Title \u201cURGENT\u201d first", prio: true },
    ]);

    expect(container.querySelectorAll(".row")).toHaveLength(8);
    const first = rowByKey(container, "HAL-482");
    expect(first.classList.contains("prio")).toBe(true);
    expect(first.getAttribute("draggable")).toBe("true");
    expect(first.style.getPropertyValue("--c")).toBe("#e4572e");
    expect(first.querySelector(".key")?.textContent).toBe("HAL-482");
    const title = first.querySelector(".title");
    expect(title?.textContent).toBe("URGENT: Pallet scanner sync failing at Leeds depot");
    expect(title?.getAttribute("title")).toBe("URGENT: Pallet scanner sync failing at Leeds depot");
    const client = first.querySelector<HTMLElement>(".client");
    expect(client?.textContent).toBe("Halden Logistics");
    expect(client?.getAttribute("title")).toBe("Halden Logistics");
    expect(client?.style.getPropertyValue("--c")).toBe("#e4572e");
    const who = first.querySelector(".who");
    expect(who?.textContent).toBe("Mark Daley");
    expect(who?.getAttribute("title")).toBe("Mark Daley");
    expect(first.querySelector(".sub")?.textContent).toContain("·");
    expect(first.querySelector(".num")?.textContent).toBe("6m ago");
    const status = first.querySelector<HTMLElement>(".status");
    expect(status?.textContent).toBe("Waiting for support");
    expect(status?.style.getPropertyValue("--sc")).toBe("#d39012");
    const avatar = first.querySelector<HTMLElement>(".av");
    expect(avatar?.classList.contains("me")).toBe(true);
    expect(avatar?.textContent).toBe("ME");
    expect(avatar?.getAttribute("title")).toBe("You");

    expect(rowByKey(container, "MFC-219").classList.contains("prio")).toBe(true);
    expect(rowByKey(container, "MFC-219").querySelector<HTMLElement>(".av")?.textContent).toBe("SO");
    expect(
      rowByKey(container, "MFC-219").querySelector<HTMLElement>(".av")?.getAttribute("title"),
    ).toBe("Sam O'Neill");
    expect(rowByKey(container, "MFC-219").style.getPropertyValue("--c")).toBe("#b23a6f");
    expect(rowByKey(container, "BRT-1043").classList.contains("prio")).toBe(false);
    expect(rowByKey(container, "MFC-214").querySelector(".status")?.textContent).toBe("In progress");
    expect(
      rowByKey(container, "MFC-214").querySelector<HTMLElement>(".status")?.style.getPropertyValue("--sc"),
    ).toBe("#2e6fd1");
  });

  it("renders compact rows with key, title, sub and age", async () => {
    panelRows.mockResolvedValue({ status: "ok", data: compactPanelRows });
    const { container } = render(<TicketPanel panel={basePanel(true)} me={FIXTURE_ME} />);
    await flush();
    const list = container.querySelector("ul.rows");
    expect(list?.classList.contains("compact")).toBe(true);
    expect(container.querySelectorAll(".row")).toHaveLength(4);
    const first = rowByKey(container, "HAL-484");
    expect(first.querySelector(".age")?.textContent).toBe("12m");
    expect(first.querySelector(".status")).toBeNull();
    expect(first.querySelector(".av")).toBeNull();
    expect(first.querySelector(".num")).toBeNull();
    expect(first.querySelector(".title")?.textContent).toBe(
      "Proof of delivery photos missing on two routes",
    );
    expect(first.querySelector(".client")?.textContent).toBe("Halden Logistics");
    expect(first.querySelector(".who")?.textContent).toBe("Mark Daley");
    const avatarFree = rowByKey(container, "OKA-78");
    expect(avatarFree.querySelector(".age")?.textContent).toBe("2h");
  });

  it("renders the client, me, teammate and no-reply who text", async () => {
    const base = defaultPanelRows.rows[0];
    if (!base) throw new Error("missing fixture row");
    const rows: PanelRow[] = [
      {
        ...base,
        id: "1",
        key: "HAL-1",
        lastReply: { author: person("m", "Mark Daley", "customer"), party: "client", at: fixtureNow - 60_000 },
        reporter: person("r", "Aoife Kelly", "customer"),
      },
      {
        ...base,
        id: "2",
        key: "HAL-2",
        lastReply: { author: person(FIXTURE_ME, "Jordan Ellis"), party: "me", at: fixtureNow - 120_000 },
        reporter: person("r", "Aoife Kelly", "customer"),
      },
      {
        ...base,
        id: "3",
        key: "HAL-3",
        lastReply: { author: person("s", "Sam O'Neill"), party: "team", at: fixtureNow - 180_000 },
        reporter: person("r", "Aoife Kelly", "customer"),
      },
      {
        ...base,
        id: "4",
        key: "HAL-4",
        lastReply: null,
        reporter: person("r", "Dami Ade", "customer"),
        updated: fixtureNow - 240_000,
      },
      {
        ...base,
        id: "5",
        key: "HAL-5",
        lastReply: null,
        reporter: null,
        assignee: null,
        updated: fixtureNow - 300_000,
      },
    ];
    panelRows.mockResolvedValue({
      status: "ok",
      data: { rows, total: 5, syncedAt: fixtureNow },
    });
    const { container } = render(<TicketPanel panel={basePanel()} me={FIXTURE_ME} />);
    await flush();
    expect(rowByKey(container, "HAL-1").querySelector(".who")?.textContent).toBe("Mark Daley");
    expect(rowByKey(container, "HAL-2").querySelector(".who")?.textContent).toBe(
      "You asked Aoife Kelly",
    );
    expect(rowByKey(container, "HAL-3").querySelector(".who")?.textContent).toBe(
      "Sam asked Aoife Kelly",
    );
    expect(rowByKey(container, "HAL-4").querySelector(".who")?.textContent).toBe("Dami Ade");
    const noWho = rowByKey(container, "HAL-5");
    expect(noWho.querySelector(".who")?.textContent).toBe("");
    expect(noWho.querySelector(".who")?.getAttribute("title")).toBe("");
    const unassigned = noWho.querySelector<HTMLElement>(".av");
    expect(unassigned?.classList.contains("empty")).toBe(true);
    expect(unassigned?.textContent).toBe("");
    expect(unassigned?.getAttribute("title")).toBe("Unassigned");
  });

  it("shows the empty state only once synced with zero rows", async () => {
    panelRows.mockResolvedValue({ status: "ok", data: emptyPanelRows });
    const { container } = render(<TicketPanel panel={basePanel(true)} me={FIXTURE_ME} />);
    await flush();
    expect(container.querySelector(".n")?.textContent).toBe("0");
    const empty = container.querySelectorAll(".empty-state");
    expect(empty).toHaveLength(1);
    expect(empty[0]?.textContent).toBe("Nothing here");
  });

  it("renders the worst-case fixture with 999+ and full title attributes", async () => {
    const firstRow = worstPanelRows.rows[0];
    const secondRow = worstPanelRows.rows[1];
    expect(firstRow?.summary).toHaveLength(250);
    expect(firstRow?.spaceName).toHaveLength(56);
    expect(firstRow?.reporter?.displayName).toHaveLength(45);
    expect(secondRow?.summary).toHaveLength(90);
    expect(worstPanelRows.total).toBe(1284);

    panelRows.mockResolvedValue({ status: "ok", data: worstPanelRows });
    const { container } = render(<TicketPanel panel={basePanel()} me={FIXTURE_ME} />);
    await flush();
    expect(container.querySelector(".n")?.textContent).toBe("999+");
    expect(container.querySelectorAll(".row")).toHaveLength(4);
    const first = rowByKey(container, "BRT-10482");
    expect(first.classList.contains("prio")).toBe(true);
    const longTitle = first.querySelector<HTMLElement>(".title");
    expect(longTitle?.textContent).toBe(firstRow?.summary);
    expect(longTitle?.getAttribute("title")).toBe(firstRow?.summary);
    const longClient = first.querySelector<HTMLElement>(".client");
    expect(longClient?.textContent).toBe(firstRow?.spaceName);
    expect(longClient?.getAttribute("title")).toBe(firstRow?.spaceName);
    const longWho = first.querySelector<HTMLElement>(".who");
    expect(longWho?.textContent).toBe("Maximiliana Featherstonehaugh-Worthington III");
    expect(longWho?.getAttribute("title")).toBe("Maximiliana Featherstonehaugh-Worthington III");
    expect(first.querySelector(".num")?.textContent).toBe("11mo ago");
    expect(first.querySelector(".status")?.textContent).toBe("Waiting for third-party vendor response");

    const unbroken = rowByKey(container, "HAL-99871");
    expect(unbroken.querySelector(".title")?.getAttribute("title")).toBe(secondRow?.summary);
    expect(unbroken.querySelector(".title")?.textContent).toBe(secondRow?.summary);
    expect(unbroken.querySelector(".num")?.textContent).toBe("5w ago");
    const third = rowByKey(container, "BRT-10490");
    expect(third.querySelector(".title")?.getAttribute("title")).toBe(worstPanelRows.rows[2]?.summary);
    expect(third.querySelector<HTMLElement>(".status")?.style.getPropertyValue("--sc")).toBe(
      "#7a8aa3",
    );
    const fourth = rowByKey(container, "BRT-1031");
    expect(fourth.querySelector(".who")?.textContent).toBe("You asked Aoife Kelly");
  });
});

describe("TicketPanel reloads and errors", () => {
  it("reloads on cacheChanged after a 300ms debounce and clears the timer", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(fixtureNow);
    panelRows.mockResolvedValue({ status: "ok", data: defaultPanelRows });
    const { unmount } = render(<TicketPanel panel={basePanel()} me={FIXTURE_ME} />);
    await flush();
    expect(panelRows).toHaveBeenCalledTimes(1);
    expect(capturedListener).not.toBeNull();

    act(() => {
      capturedListener?.();
    });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(panelRows).toHaveBeenCalledTimes(1);
    act(() => {
      capturedListener?.();
    });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(panelRows).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    await flush();
    expect(panelRows).toHaveBeenCalledTimes(2);

    act(() => {
      capturedListener?.();
    });
    unmount();
    vi.advanceTimersByTime(400);
    expect(panelRows).toHaveBeenCalledTimes(2);
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("ignores a stale response from an older request", async () => {
    let resolveFirst!: (value: RowsResponse) => void;
    let resolveSecond!: (value: RowsResponse) => void;
    panelRows
      .mockImplementationOnce(
        () =>
          new Promise<RowsResponse>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<RowsResponse>((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const firstPanel = basePanel();
    const secondPanel = withUpdatedDays(firstPanel, 30);
    const { container, rerender } = render(<TicketPanel panel={firstPanel} me={FIXTURE_ME} />);
    expect(panelRows).toHaveBeenCalledTimes(1);
    rerender(<TicketPanel panel={secondPanel} me={FIXTURE_ME} />);
    expect(panelRows).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveSecond({
        status: "ok",
        data: { rows: defaultPanelRows.rows.slice(0, 2), total: 5, syncedAt: fixtureNow },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector(".n")?.textContent).toBe("5");
    expect(container.querySelectorAll(".row")).toHaveLength(2);

    await act(async () => {
      resolveFirst({
        status: "ok",
        data: { rows: defaultPanelRows.rows, total: 99, syncedAt: fixtureNow },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector(".n")?.textContent).toBe("5");
    expect(container.querySelectorAll(".row")).toHaveLength(2);
  });

  it("ignores results that arrive after unmount", async () => {
    let resolveRows!: (value: RowsResponse) => void;
    panelRows.mockImplementation(
      () =>
        new Promise<RowsResponse>((resolve) => {
          resolveRows = resolve;
        }),
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { unmount } = render(<TicketPanel panel={basePanel()} me={FIXTURE_ME} />);
    unmount();
    await act(async () => {
      resolveRows({ status: "ok", data: defaultPanelRows });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("keeps the last rows and shows ! with the error message on failure", async () => {
    panelRows
      .mockResolvedValueOnce({ status: "ok", data: defaultPanelRows })
      .mockResolvedValueOnce({
        status: "error",
        error: { kind: "network", message: "Offline" },
      });
    const firstPanel = basePanel();
    const secondPanel = withUpdatedDays(firstPanel, 30);
    const { container, rerender } = render(<TicketPanel panel={firstPanel} me={FIXTURE_ME} />);
    await flush();
    expect(container.querySelectorAll(".row")).toHaveLength(8);
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));

    rerender(<TicketPanel panel={secondPanel} me={FIXTURE_ME} />);
    await flush();
    const count = container.querySelector(".n");
    expect(count?.textContent).toBe("!");
    expect(count?.getAttribute("title")).toBe("Offline");
    expect(container.querySelectorAll(".row")).toHaveLength(8);
    expect(container.querySelector(".empty-state")).toBeNull();
    expect(container.querySelector(".chips")?.textContent).toContain("Updated 30 days");
  });

  it("shows a rejected request message in .n", async () => {
    panelRows.mockRejectedValue(new Error("Network down"));
    const { container } = render(<TicketPanel panel={basePanel()} me={FIXTURE_ME} />);
    await flush();
    const count = container.querySelector(".n");
    expect(count?.textContent).toBe("!");
    expect(count?.getAttribute("title")).toBe("Network down");
  });
});

describe("TicketPanel listener cleanup", () => {
  it("unlistens on unmount", async () => {
    panelRows.mockResolvedValue({ status: "ok", data: defaultPanelRows });
    const { unmount } = render(<TicketPanel panel={basePanel()} me={FIXTURE_ME} />);
    await flush();
    expect(listen).toHaveBeenCalledTimes(1);
    expect(unlisten).not.toHaveBeenCalled();
    unmount();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("unlistens when unmounted before listen resolves", async () => {
    panelRows.mockResolvedValue({ status: "ok", data: defaultPanelRows });
    let resolveListen!: (value: () => void) => void;
    listen.mockImplementation(
      () =>
        new Promise<() => void>((resolve) => {
          resolveListen = resolve;
        }),
    );
    const lateUnlisten = vi.fn();
    const { unmount } = render(<TicketPanel panel={basePanel()} me={FIXTURE_ME} />);
    await flush();
    unmount();
    expect(lateUnlisten).not.toHaveBeenCalled();
    await act(async () => {
      resolveListen(lateUnlisten);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(lateUnlisten).toHaveBeenCalledTimes(1);
  });
});

describe("TicketPanel collapsible chips", () => {
  it("hides chips by default and toggles them with aria-expanded and chevron class", async () => {
    panelRows.mockResolvedValue({ status: "ok", data: defaultPanelRows });
    const { container } = render(<TicketPanel panel={basePanel()} me={FIXTURE_ME} />);
    await flush();
    const toggle = screen.getByRole("button", { name: "Filters" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const controls = toggle.getAttribute("aria-controls");
    expect(controls).toBeTruthy();
    expect(container.querySelector(".chips")).toBeNull();
    expect(toggle.querySelector(".chev")?.classList.contains("expanded")).toBe(false);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.querySelector(".chev")?.classList.contains("expanded")).toBe(true);
    const chipRow = container.querySelector(".chips");
    expect(chipRow).not.toBeNull();
    expect(chipRow?.id).toBe(controls);
    expect(chipRow?.querySelectorAll(".chip")).toHaveLength(4);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.querySelector(".chev")?.classList.contains("expanded")).toBe(false);
    expect(container.querySelector(".chips")).toBeNull();
  });

  it("opens the editor from the cog at the end of the chip row", async () => {
    panelRows.mockResolvedValue({ status: "ok", data: defaultPanelRows });
    const { container } = render(<TicketPanel panel={basePanel()} me={FIXTURE_ME} />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    const cog = container.querySelector<HTMLButtonElement>(".chips .btn.icon");
    expect(cog?.getAttribute("title")).toBe("Edit panel");
    expect(cog?.getAttribute("aria-label")).toBe("Edit panel");
    expect(cog?.classList.contains("ghost")).toBe(true);
    expect(cog?.classList.contains("sm")).toBe(true);
    fireEvent.click(cog as HTMLButtonElement);
    expect(screen.getByRole("dialog", { name: "Edit panel" })).toBeTruthy();
  });

  it("shows only the cog when a filter has zero chips", async () => {
    panelRows.mockResolvedValue({ status: "ok", data: defaultPanelRows });
    const panel = basePanel();
    if (panel.kind.type !== "tickets") throw new Error("expected tickets");
    panel.kind.filter = {
      source: { kind: "spaces", value: [] },
      matchMode: "all",
      conditions: [],
      titleRules: [],
      sort: "updated",
    };
    const { container } = render(<TicketPanel panel={panel} me={FIXTURE_ME} />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    expect(container.querySelectorAll(".chips .chip")).toHaveLength(0);
    expect(container.querySelector(".chips .chip-list")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Edit panel" })).toBeTruthy();
  });

  it("starts expanded when editing and resets when editing changes", async () => {
    panelRows.mockResolvedValue({ status: "ok", data: defaultPanelRows });
    const { container, rerender } = render(
      <TicketPanel panel={basePanel()} me={FIXTURE_ME} editing />,
    );
    await flush();
    expect(screen.getByRole("button", { name: "Filters" }).getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(container.querySelector(".chips")).not.toBeNull();

    rerender(<TicketPanel panel={basePanel()} me={FIXTURE_ME} editing={false} />);
    expect(screen.getByRole("button", { name: "Filters" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
    expect(container.querySelector(".chips")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    expect(container.querySelector(".chips")).not.toBeNull();

    rerender(<TicketPanel panel={basePanel()} me={FIXTURE_ME} editing />);
    expect(screen.getByRole("button", { name: "Filters" }).getAttribute("aria-expanded")).toBe(
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    expect(screen.getByRole("button", { name: "Filters" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
  });
});

describe("TicketPanel rows limit", () => {
  it("requests the panel's rows, defaulting to 10 and clamping to 50", async () => {
    panelRows.mockResolvedValue({ status: "ok", data: defaultPanelRows });
    const first = basePanel();
    const { rerender } = render(<TicketPanel panel={first} me={FIXTURE_ME} />);
    await flush();
    expect(panelRows).toHaveBeenLastCalledWith(baseFilter(), 10);

    rerender(<TicketPanel panel={{ ...first, rows: 25 }} me={FIXTURE_ME} />);
    await flush();
    expect(panelRows).toHaveBeenLastCalledWith(baseFilter(), 25);

    rerender(<TicketPanel panel={{ ...first, rows: 999 }} me={FIXTURE_ME} />);
    await flush();
    expect(panelRows).toHaveBeenLastCalledWith(baseFilter(), 50);

    rerender(<TicketPanel panel={{ ...first, rows: 0 }} me={FIXTURE_ME} />);
    await flush();
    expect(panelRows).toHaveBeenLastCalledWith(baseFilter(), 1);
  });
});

describe("TicketPanel filter editor", () => {
  it("opens the editor from the chip row cog and saves the updated panel", async () => {
    panelRows.mockResolvedValue({ status: "ok", data: defaultPanelRows });
    const onSave = vi.fn();
    render(<TicketPanel panel={basePanel()} me={FIXTURE_ME} onSave={onSave} />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit panel" }));
    expect(screen.getByRole("dialog", { name: "Edit panel" })).toBeTruthy();
    await flush();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Renamed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save panel" }));
    expect(onSave).toHaveBeenCalledTimes(1);
    const updated = onSave.mock.calls[0]?.[0] as Panel;
    expect(updated.title).toBe("Renamed");
    expect(updated.id).toBe("client-replied");
    expect(updated.rows).toBe(10);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
