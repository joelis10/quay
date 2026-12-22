import { beforeEach, describe, expect, it } from "vitest";
import type { QuickActionPlan, QuickActionPreset } from "../bindings";
import {
  SPACE_BLOCK_TTL_MS,
  TICKET_PLAN_TTL_MS,
  cachedPlan,
  cachedSpaceBlock,
  clearPlanCache,
  forgetTicket,
  rememberPlan,
} from "./planCache";

const preset = {
  id: "resolve",
  name: "Resolve",
  changes: [{ kind: "status", status: "Resolved" }],
  spaces: { all: true, keys: [] },
  showIn: { send: true, pots: true, actions: true },
} as unknown as QuickActionPreset;

const plan = (blockedReason: string | null) =>
  ({
    ticketKey: "ZT-1",
    presetId: "resolve",
    presetName: "Resolve",
    blockedReason,
    asks: [],
    needsFields: [],
    steps: [],
  }) as QuickActionPlan;

beforeEach(() => clearPlanCache());

describe("planCache", () => {
  it("remembers a ticket's plan for a few minutes", () => {
    rememberPlan("zt-1", "ZT", preset, plan(null), 0);
    expect(cachedPlan("ZT-1", preset, TICKET_PLAN_TTL_MS)).not.toBeNull();
    expect(cachedPlan("ZT-1", preset, TICKET_PLAN_TTL_MS + 1)).toBeNull();
  });

  it("remembers a Space-wide block, and forgets it once a ticket in that Space can use the preset", () => {
    rememberPlan("ZT-1", "ZT", preset, plan("No Resolved status in Test"), 0);
    expect(cachedSpaceBlock("zt", preset, 10)).toBe("No Resolved status in Test");
    expect(cachedSpaceBlock("ZT", preset, SPACE_BLOCK_TTL_MS + 1)).toBeNull();
    rememberPlan("ZT-1", "ZT", preset, plan("No Resolved status in Test"), 0);
    rememberPlan("ZT-2", "ZT", preset, plan(null), 5);
    expect(cachedSpaceBlock("ZT", preset, 10)).toBeNull();
  });

  it("stops matching when the preset changes, and forgets a ticket after a run", () => {
    rememberPlan("ZT-1", "ZT", preset, plan(null), 0);
    const edited = {
      ...preset,
      changes: [{ kind: "status", status: "Done" }],
    } as unknown as QuickActionPreset;
    expect(cachedPlan("ZT-1", edited, 1)).toBeNull();
    forgetTicket("zt-1");
    expect(cachedPlan("ZT-1", preset, 1)).toBeNull();
  });
});
