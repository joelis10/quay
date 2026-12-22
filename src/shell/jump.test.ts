import { describe, expect, it } from "vitest";
import type { JumpSearchResult } from "../bindings";
import { buildJumpOptions, exactTicketKey, optionIdentity } from "./jump";

const status = { id: "1", name: "Open", category: "toDo" as const };

function ticket(key: string, summary = "Summary") {
  return { key, summary, status, spaceColour: "#e4572e" };
}

function space(key: string, name: string) {
  return { key, name, colour: "#2e7dbd" };
}

describe("exactTicketKey", () => {
  it("accepts mixed case keys and rejects other text", () => {
    expect(exactTicketKey("hal-123")).toBe("HAL-123");
    expect(exactTicketKey("  HAL-100 ")).toBe("HAL-100");
    expect(exactTicketKey("HAL_2-7")).toBe("HAL_2-7");
    expect(exactTicketKey("hal")).toBeNull();
    expect(exactTicketKey("HAL-")).toBeNull();
    expect(exactTicketKey("123")).toBeNull();
    expect(exactTicketKey("HAL-123 extra")).toBeNull();
  });
});

describe("buildJumpOptions", () => {
  it("offers an Open row only when the exact key is not cached", () => {
    const empty: JumpSearchResult = { tickets: [], spaces: [] };
    const missing = buildJumpOptions("hal-123", empty);
    expect(missing.tickets).toHaveLength(1);
    expect(missing.tickets[0]).toMatchObject({ kind: "open", key: "HAL-123" });
    expect(missing.flat.map((option) => option.kind)).toEqual(["open"]);

    const cached = buildJumpOptions("hal-123", { tickets: [ticket("HAL-123")], spaces: [] });
    expect(cached.tickets).toHaveLength(1);
    expect(cached.tickets[0]).toMatchObject({ kind: "ticket", key: "HAL-123" });
  });

  it("keeps tickets before Spaces and numbers every option for the listbox", () => {
    const result: JumpSearchResult = {
      tickets: [ticket("HAL-100"), ticket("HAL-101")],
      spaces: [space("HAL", "Halden Logistics"), space("BRT", "Brightwell Foods")],
    };
    const options = buildJumpOptions("hal", result);
    expect(options.tickets.map((option) => option.kind)).toEqual(["ticket", "ticket"]);
    expect(options.spaces.map((option) => option.key)).toEqual(["HAL", "BRT"]);
    expect(options.flat.map((option) => option.id)).toEqual([
      "jump-opt-0",
      "jump-opt-1",
      "jump-opt-2",
      "jump-opt-3",
    ]);
    expect(options.flat.slice(0, 2).every((option) => option.kind === "ticket")).toBe(true);
  });

  it("does not offer a cached exact key as a duplicate Open row", () => {
    const result: JumpSearchResult = {
      tickets: [ticket("HAL-1"), ticket("HAL-12")],
      spaces: [],
    };
    const options = buildJumpOptions("HAL-1", result);
    expect(options.tickets.map((option) => option.kind)).toEqual(["ticket", "ticket"]);
    expect(options.flat.some((option) => option.kind === "open")).toBe(false);
  });
});

describe("buildJumpOptions remote merge", () => {
  it("appends remote tickets after local tickets before Spaces and skips duplicates", () => {
    const local: JumpSearchResult = {
      tickets: [ticket("HAL-1", "One"), ticket("HAL-2", "Two")],
      spaces: [space("HAL", "Halden Logistics")],
    };
    const options = buildJumpOptions("hal", local, [
      ticket("HAL-2", "Duplicate remote"),
      ticket("HAL-3", "Three"),
    ]);
    expect(options.tickets.map((option) => option.key)).toEqual(["HAL-1", "HAL-2", "HAL-3"]);
    expect(options.tickets[1]).toMatchObject({ ticket: { summary: "Two" } });
    expect(options.flat.map((option) => option.kind)).toEqual([
      "ticket",
      "ticket",
      "ticket",
      "space",
    ]);
    expect(options.spaces.map((option) => option.key)).toEqual(["HAL"]);
  });

  it("keeps the active identity when remote tickets push Spaces down", () => {
    const local: JumpSearchResult = {
      tickets: [ticket("HAL-1", "One")],
      spaces: [space("HAL", "Halden Logistics")],
    };
    const before = buildJumpOptions("hal", local);
    const active = before.flat[1];
    expect(active).toBeDefined();
    const after = buildJumpOptions("hal", local, [ticket("HAL-2", "Two")]);
    const stillActive = after.flat.find(
      (option) => active && optionIdentity(option) === optionIdentity(active),
    );
    expect(stillActive?.kind).toBe("space");
    expect(stillActive?.key).toBe("HAL");
    expect(stillActive).toBe(after.flat[2]);
  });

  it("replaces an Open exact key row with the remote ticket under the same identity", () => {
    const empty: JumpSearchResult = { tickets: [], spaces: [] };
    const pending = buildJumpOptions("hal-999", empty);
    const pendingOption = pending.tickets[0];
    expect(pendingOption).toMatchObject({ kind: "open", key: "HAL-999" });
    if (!pendingOption) throw new Error("missing Open row");
    const identity = optionIdentity(pendingOption);
    const found = buildJumpOptions("hal-999", empty, [ticket("HAL-999", "Found")]);
    expect(found.tickets).toHaveLength(1);
    const foundOption = found.tickets[0];
    expect(foundOption).toMatchObject({ kind: "ticket", key: "HAL-999" });
    if (!foundOption) throw new Error("missing remote ticket");
    expect(optionIdentity(foundOption)).toBe(identity);
    expect(optionIdentity(pendingOption)).toBe("ticket:HAL-999");
  });

  it("caps merged ticket rows at eight", () => {
    const local: JumpSearchResult = {
      tickets: Array.from({ length: 6 }, (_, index) => ticket(`HAL-${index + 1}`)),
      spaces: [],
    };
    const merged = buildJumpOptions(
      "hal",
      local,
      Array.from({ length: 5 }, (_, index) => ticket(`HAL-${index + 10}`)),
    );
    expect(merged.tickets).toHaveLength(8);
    expect(merged.tickets.map((option) => option.key)).toEqual([
      "HAL-1",
      "HAL-2",
      "HAL-3",
      "HAL-4",
      "HAL-5",
      "HAL-6",
      "HAL-10",
      "HAL-11",
    ]);
  });
});
