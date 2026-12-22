import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CacheChanged, Ticket } from "../bindings";

const mocks = vi.hoisted(() => ({
  ticket: vi.fn(),
  refreshTicket: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    ticket: mocks.ticket,
    refreshTicket: mocks.refreshTicket,
  },
  events: { cacheChanged: { listen: mocks.listen } },
}));

import { publishTicketUpdate } from "./ticketUpdates";
import { useTicket } from "./useTicket";

function makeTicket(overrides: Partial<Ticket["issue"]> = {}, fetchedAt: number | null = 100): Ticket {
  return {
    issue: {
      id: "10001",
      key: "HAL-1",
      spaceKey: "HAL",
      summary: "Pallet scanner sync failing",
      status: { id: "1", name: "Open", category: "toDo" },
      priority: null,
      assignee: null,
      reporter: null,
      requestType: null,
      labels: [],
      resolution: null,
      components: [],
      fixVersions: [],
      dueDate: "2027-01-15",
      requestParticipants: [],
      approvers: [],
      organizations: [],
      descriptionAdf: null,
      created: 1,
      updated: 1000,
      ...overrides,
    },
    space: null,
    comments: [],
    changelog: [],
    attachments: [],
    isRequest: false,
    fetchedAt,
    customFields: [],
    url: "https://example.test/browse/HAL-1",
  };
}

let listener: ((event: { payload: CacheChanged }) => void) | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  listener = null;
  mocks.listen.mockImplementation((callback: (event: { payload: CacheChanged }) => void) => {
    listener = callback;
    return Promise.resolve(() => {});
  });
  const base = makeTicket();
  mocks.ticket.mockResolvedValue({ status: "ok", data: base });
  mocks.refreshTicket.mockResolvedValue({ status: "ok", data: base });
});

describe("useTicket", () => {
  it("ignores returned tickets older than the one already shown and accepts published updates", async () => {
    const { result, unmount } = renderHook(() => useTicket("HAL-1"));
    await waitFor(() => expect(result.current.ticket?.issue.updated).toBe(1000));

    const newer = makeTicket({ updated: 2000, dueDate: "2027-02-01" }, 200);
    act(() => result.current.setTicket(newer));
    expect(result.current.ticket?.issue.dueDate).toBe("2027-02-01");

    // Lower updated is ignored even with a higher fetchedAt.
    const older = makeTicket({ updated: 1500, dueDate: "2027-01-15" }, 500);
    act(() => result.current.setTicket(older));
    expect(result.current.ticket?.issue.updated).toBe(2000);
    expect(result.current.ticket?.issue.dueDate).toBe("2027-02-01");

    // Equal updated falls back to fetchedAt as the tiebreak.
    const tieOlder = makeTicket({ updated: 2000, dueDate: "2027-01-15" }, 150);
    act(() => result.current.setTicket(tieOlder));
    expect(result.current.ticket?.issue.dueDate).toBe("2027-02-01");
    const tieNewer = makeTicket({ updated: 2000, dueDate: "2027-03-01" }, 250);
    act(() => result.current.setTicket(tieNewer));
    expect(result.current.ticket?.issue.dueDate).toBe("2027-03-01");

    // A write from another component (or undo after unmount) reaches the open ticket.
    const published = makeTicket({ updated: 3000, dueDate: "2027-04-01" }, 300);
    act(() => publishTicketUpdate(published));
    expect(result.current.ticket?.issue.dueDate).toBe("2027-04-01");

    // CacheChanged reloads that arrive late and older are ignored too.
    mocks.ticket.mockResolvedValue({ status: "ok", data: makeTicket({ updated: 1000 }, 100) });
    await act(async () => {
      listener?.({ payload: { keys: ["HAL-1"], queries: [], spaces: false } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.ticket?.issue.updated).toBe(3000);
    expect(result.current.ticket?.issue.dueDate).toBe("2027-04-01");
    unmount();
  });
});
