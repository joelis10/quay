import { describe, expect, it } from "vitest";
import type { SpaceSummary } from "../bindings";
import { mockSearchJump, mockSearchJumpRemote } from "./mockJump";

function summary(key: string, name: string, colour: string): SpaceSummary {
  return {
    space: { id: key, key, name },
    colour,
    source: "logo",
    count: 0,
  };
}

const spaces = [
  summary("HAL", "Halden Logistics", "#e4572e"),
  summary("BRT", "Brightwell Foods", "#2e7dbd"),
  summary("MFC", "Marlow & Finch", "#b23a6f"),
  summary("OKA", "Okapi Studio", "#5f8a2a"),
  summary("INT", "Internal", "#6b7480"),
];

const cached = [
  { key: "HAL-479", summary: "Driver app route cache" },
  { key: "INT-12", summary: "Daily standup" },
  { key: "BRT-1039", summary: "Invoice PDF footer" },
  { key: "HAL-482", summary: "Pallet scanner sync failing" },
  { key: "HAL-100", summary: "Scanner sync logs" },
  { key: "BRT-1043", summary: "Recipe import drops allergen fields" },
  { key: "MFC-219", summary: "Checkout 502" },
  { key: "HAL-1", summary: "Pallet manifest upload stuck at depot" },
  { key: "HAL-12", summary: "Archive old delivery photos after 90 days" },
];

describe("mockSearchJump", () => {
  it("shows key matches before title matches and Spaces after tickets", () => {
    const result = mockSearchJump({ query: "hal", limit: 8, spaceLimit: 4 }, spaces, cached);
    expect(result.tickets).toHaveLength(8);
    const keys = result.tickets.map((ticket) => ticket.key);
    expect(keys.slice(0, 5).every((key) => key.startsWith("HAL-"))).toBe(true);
    expect(keys).toContain("BRT-1044");
    expect(result.tickets.find((ticket) => ticket.key === "HAL-100")?.spaceColour).toBe("#e4572e");
    expect(result.spaces).toEqual([
      { key: "HAL", name: "Halden Logistics", colour: "#e4572e" },
    ]);
  });

  it("orders exact keys then prefixes case-insensitively", () => {
    const result = mockSearchJump({ query: "hal-1", limit: 8, spaceLimit: 4 }, spaces, cached);
    expect(result.tickets.map((ticket) => ticket.key)).toEqual([
      "HAL-1",
      "HAL-100",
      "HAL-12",
    ]);
  });

  it("matches title words and Space names or keys", () => {
    const title = mockSearchJump({ query: "refund", limit: 8, spaceLimit: 4 }, spaces, cached);
    expect(title.tickets.map((ticket) => ticket.key)).toContain("MFC-220");
    const spaceByKey = mockSearchJump({ query: "b", limit: 8, spaceLimit: 4 }, spaces, cached);
    expect(spaceByKey.spaces.map((item) => item.key)).toEqual(["BRT"]);
    const spaceByName = mockSearchJump({ query: "finch", limit: 8, spaceLimit: 4 }, spaces, cached);
    expect(spaceByName.spaces.map((item) => item.key)).toEqual(["MFC"]);
  });

  it("limits results and honours the current Space for bare numbers", () => {
    const seeds = [
      { key: "HAL-100", summary: "Halden one" },
      { key: "BRT-100", summary: "Brightwell one" },
    ];
    const ambiguous = mockSearchJump({ query: "100", limit: 8, spaceLimit: 4 }, spaces, seeds);
    expect(ambiguous.tickets).toEqual([]);
    const inSpace = mockSearchJump(
      { query: "100", limit: 8, spaceLimit: 4, currentSpace: "brt" },
      spaces,
      seeds,
    );
    expect(inSpace.tickets.map((ticket) => ticket.key)).toEqual(["BRT-100"]);
    const limited = mockSearchJump({ query: "hal", limit: 2, spaceLimit: 1 }, spaces, cached);
    expect(limited.tickets).toHaveLength(2);
    expect(limited.spaces).toHaveLength(1);
  });

  it("treats wildcards, quotes and NUL as literal text", () => {
    const seeds = [
      { key: "HAL-1", summary: "Progress is 100% ready" },
      { key: "HAL-2", summary: "Depot_code is foo_bar" },
      { key: "HAL-3", summary: "Ordinary ticket" },
    ];
    const percent = mockSearchJump({ query: "%", limit: 8, spaceLimit: 4 }, spaces, seeds);
    expect(percent.tickets.map((ticket) => ticket.key)).toEqual(["HAL-1"]);
    const underscore = mockSearchJump({ query: "_", limit: 8, spaceLimit: 4 }, spaces, seeds);
    expect(underscore.tickets.map((ticket) => ticket.key)).toEqual(["HAL-2"]);
    const injection = mockSearchJump(
      { query: "' OR 1=1 --", limit: 8, spaceLimit: 4 },
      spaces,
      seeds,
    );
    expect(injection.tickets).toEqual([]);
    expect(injection.spaces).toEqual([]);
    const nul = mockSearchJump({ query: "\0", limit: 8, spaceLimit: 4 }, spaces, seeds);
    expect(nul.tickets).toEqual([]);
  });
});


describe("mockSearchJump seen index and remote search", () => {
  const OPEN = { id: "1", name: "Open", category: "toDo" as const };

  it("includes seen tickets and lets cached tickets win duplicate keys", () => {
    const seen = [
      {
        key: "HAL-120",
        summary: "Borrowdale pallet tracker stuck after depot tablet update",
        status: OPEN,
        spaceKey: "HAL",
        updated: 123,
      },
      {
        key: "HAL-1",
        summary: "Seen duplicate title",
        status: OPEN,
        spaceKey: "HAL",
        updated: 999,
      },
    ];
    const byTitle = mockSearchJump(
      { query: "borrowdale", limit: 8, spaceLimit: 4 },
      spaces,
      cached,
      seen,
    );
    expect(byTitle.tickets.map((ticket) => ticket.key)).toEqual(["HAL-120"]);
    expect(byTitle.tickets[0]?.summary).toContain("Borrowdale");

    const duplicate = mockSearchJump(
      { query: "hal-1", limit: 8, spaceLimit: 4 },
      spaces,
      cached,
      seen,
    );
    expect(duplicate.tickets[0]?.key).toBe("HAL-1");
    expect(duplicate.tickets[0]?.summary).toBe("Pallet manifest upload stuck at depot");
    expect(duplicate.tickets.some((ticket) => ticket.summary === "Seen duplicate title")).toBe(
      false,
    );
  });

  it("models the remote key and title search with an eight result limit", () => {
    const allSpace = [
      {
        key: "HAL-120",
        summary: "Borrowdale pallet tracker stuck after depot tablet update",
        status: OPEN,
        spaceKey: "HAL",
        updated: 123,
      },
      {
        key: "BRT-20",
        summary: "Borrowdale quarterly volume report missing totals",
        status: OPEN,
        spaceKey: "BRT",
        updated: 456,
      },
    ];
    const key = mockSearchJumpRemote(
      { query: "hal-120" },
      spaces,
      cached,
      allSpace,
    );
    expect(key.map((ticket) => ticket.key)).toEqual(["HAL-120"]);
    expect(mockSearchJumpRemote({ query: "XHF-1569" }, spaces, cached, allSpace)).toEqual([]);
    const title = mockSearchJumpRemote(
      { query: "borrowdale quarterly" },
      spaces,
      cached,
      allSpace,
    );
    expect(title.map((ticket) => ticket.key)).toEqual(["BRT-20"]);
    const limited = mockSearchJumpRemote(
      { query: "a" },
      spaces,
      cached,
      allSpace,
    );
    expect(limited.length).toBeLessThanOrEqual(8);
  });
});
