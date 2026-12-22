import { describe, expect, it } from "vitest";
import type { ActivitySpan } from "../bindings";
import {
  activityBlockEndMinutes,
  activityBlockStartMinutes,
  activityBlockTooltip,
  activityDayBounds,
  activityGroupDurationSeconds,
  activityHourExtras,
  layoutActivityBlocks,
  mergeActivitySpans,
  DEFAULT_MIN_ACTIVITY_MS,
  type ActivityDayBounds,
} from "./activity";
import { GROUP_GAP_PX, GROUP_MIN_PX } from "./group";
import { HOUR_PX, MIN_CARD_PX } from "./layout";
import { normaliseShortcutText, shortcutFromKeyPress } from "./shortcut";
import { createMockActivity } from "../dev/mockActivity";
import { localDate } from "../tempo/format";

function at(hour: number, minute = 0, second = 0): number {
  return new Date(2026, 11, 17, hour, minute, second).getTime();
}

const DAY: ActivityDayBounds = {
  dayStart: at(0),
  dayEnd: new Date(2026, 11, 18, 0, 0, 0).getTime(),
};

function span(
  id: number,
  startMin: number,
  endMin: number,
  appName = "VS Code",
  title: string | null = "main.rs",
  extra: Partial<ActivitySpan> = {},
): ActivitySpan {
  return {
    id,
    started: at(0, 0) + startMin * 60_000,
    ended: at(0, 0) + endMin * 60_000,
    appId: `id.${appName}`,
    appName,
    title,
    ...extra,
  };
}

function secondsSpan(
  id: number,
  startSec: number,
  endSec: number,
  appName: string,
  title: string | null = "page",
  extra: Partial<ActivitySpan> = {},
): ActivitySpan {
  const base = at(10, 0);
  return {
    id,
    started: base + startSec * 1000,
    ended: base + endSec * 1000,
    appId: `id.${appName}`,
    appName,
    title,
    ...extra,
  };
}

describe("activity display merging", () => {
  it("keeps normal spans separate and carries full tooltip text", () => {
    const spans = [
      span(1, 8 * 60 + 31, 9 * 60 + 20, "VS Code", "halden-driver-app · routes.ts"),
      span(2, 9 * 60 + 20, 10 * 60 + 12, "Chrome", "Driver app shows yesterday's routes", {
        site: "jira.halden.example",
        url: "https://jira.halden.example/browse/HAL-479",
      }),
    ];
    const blocks = mergeActivitySpans(spans);
    expect(blocks).toHaveLength(2);
    const first = blocks[0];
    expect(first?.appName).toBe("VS Code");
    expect(first?.title).toBe("halden-driver-app · routes.ts");
    if (!first) return;
    const tip = activityBlockTooltip(first, DAY);
    expect(tip).toContain("VS Code");
    expect(tip).toContain("halden-driver-app · routes.ts");
    expect(tip).toContain("08:31-09:20");
    const chrome = blocks[1];
    expect(chrome?.site).toBe("jira.halden.example");
    expect(chrome?.url).toBe("https://jira.halden.example/browse/HAL-479");
    const chromeTip = chrome ? activityBlockTooltip(chrome, DAY) : "";
    expect(chromeTip).toContain("jira.halden.example");
    expect(chromeTip).toContain("https://jira.halden.example/browse/HAL-479");
    expect(chromeTip).toContain("Driver app shows yesterday's routes");
  });

  it("folds consecutive short spans into one Several apps card", () => {
    const spans = [
      secondsSpan(1, 0, 20, "Chrome", "Jira"),
      secondsSpan(2, 20, 40, "Slack", "#support"),
      secondsSpan(3, 40, 60, "Terminal", "npm test"),
      secondsSpan(4, 60, 80, "VS Code", "main.rs"),
    ];
    // Total 80 seconds is over the default 1 minute threshold, so it stays a
    // Several apps card rather than being absorbed.
    const blocks = mergeActivitySpans(spans, 30_000);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.appName).toBe("Several apps");
    expect(blocks[0]?.switching).toEqual({
      count: 4,
      apps: ["Chrome", "Slack", "Terminal", "VS Code"],
    });
    expect(blocks[0]?.title).toBe("Chrome, Slack, Terminal, VS Code");
    expect(blocks[0]?.switching?.count).toBe(4);
    const first = blocks[0];
    if (!first) return;
    const tip = activityBlockTooltip(first, DAY);
    expect(tip).toContain("4 quick switches: ");
    expect(tip).toContain("Terminal · npm test");
    expect(tip).toContain("Chrome · Jira");
  });

  it("hides a short span with no adjacent block instead of making a sliver", () => {
    const spans = [span(1, 10 * 60, 10 * 60 + 10 / 60, "Chrome", "Jira")];
    expect(mergeActivitySpans(spans)).toEqual([]);
  });

  it("merges adjacent same-app spans into one plain card", () => {
    const spans = [
      span(1, 10 * 60, 10 * 60 + 1, "Chrome", "Jira"),
      span(2, 10 * 60 + 1, 10 * 60 + 2, "Chrome", "Jira"),
      span(3, 10 * 60 + 2, 10 * 60 + 3, "Chrome", "Docs"),
    ];
    const blocks = mergeActivitySpans(spans);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.switching).toBeNull();
    expect(blocks[0]?.appName).toBe("Chrome");
    expect(blocks[0]?.started).toBe(spans[0]?.started);
    expect(blocks[0]?.ended).toBe(spans[2]?.ended);
  });

  it("merges same app, site or ticket across short blips", () => {
    const bySite = [
      span(1, 10 * 60, 10 * 60 + 2, "Chrome", "Video", {
        site: "youtube.com",
        url: "https://youtube.com/a",
      }),
      span(2, 10 * 60 + 2, 10 * 60 + 2 + 20 / 60, "Slack", "Ping"),
      span(3, 10 * 60 + 2 + 20 / 60, 10 * 60 + 5, "Chrome", "Another video", {
        site: "www.youtube.com",
        url: "https://www.youtube.com/b",
      }),
    ];
    const blocks = mergeActivitySpans(bySite);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.appName).toBe("Chrome");
    expect(blocks[0]?.site).toBe("www.youtube.com");
    expect(blocks[0]?.ended).toBe(bySite[2]?.ended);

    const tickets = [
      span(4, 11 * 60, 11 * 60 + 2, "Quay", null, {
        ticketKey: "HAL-482",
        ticketSummary: "Pallet scanner sync failing",
      }),
      span(5, 11 * 60 + 2, 11 * 60 + 2 + 15 / 60, "Slack", "Ping"),
      span(6, 11 * 60 + 2 + 15 / 60, 11 * 60 + 4, "Quay", null, {
        ticketKey: "HAL-482",
        ticketSummary: "Pallet scanner sync failing",
      }),
    ];
    const mergedTickets = mergeActivitySpans(tickets);
    expect(mergedTickets).toHaveLength(1);
    expect(mergedTickets[0]?.ticketKey).toBe("HAL-482");
    expect(mergedTickets[0]?.ticketSummary).toBe("Pallet scanner sync failing");
    const tip = mergedTickets[0] ? activityBlockTooltip(mergedTickets[0], DAY) : "";
    expect(tip).toContain("HAL-482");
    expect(tip).toContain("Pallet scanner sync failing");
  });

  it("does not merge different sites or a long blip", () => {
    const differentSites = [
      span(1, 10 * 60, 10 * 60 + 2, "Chrome", "A", { site: "a.example" }),
      span(2, 10 * 60 + 2, 10 * 60 + 3, "Chrome", "B", { site: "b.example" }),
    ];
    expect(mergeActivitySpans(differentSites).map((block) => block.site)).toEqual([
      "a.example",
      "b.example",
    ]);

    const longBlip = [
      span(1, 10 * 60, 10 * 60 + 2, "Chrome", "A", { site: "a.example" }),
      span(2, 10 * 60 + 2, 10 * 60 + 4, "Slack", "Long chat"),
      span(3, 10 * 60 + 4, 10 * 60 + 6, "Chrome", "A", { site: "a.example" }),
    ];
    const blocks = mergeActivitySpans(longBlip);
    expect(blocks.map((block) => block.appName)).toEqual(["Chrome", "Slack", "Chrome"]);
  });

  it("absorbs a folded block shorter than the threshold into its neighbour", () => {
    const spans = [
      span(1, 10 * 60, 10 * 60 + 5, "VS Code", "main.rs"),
      span(2, 10 * 60 + 5, 10 * 60 + 5 + 20 / 60, "Slack", "Ping"),
      span(3, 10 * 60 + 5 + 20 / 60, 10 * 60 + 10, "Zoom", "Call"),
    ];
    const blocks = mergeActivitySpans(spans);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.appName).toBe("VS Code");
    expect(blocks[0]?.ended).toBe(spans[1]?.ended);
    expect(blocks[1]?.appName).toBe("Zoom");
    expect(blocks.some((block) => block.switching)).toBe(false);
  });

  it("folds a rapid switching run over a few minutes into one card", () => {
    const apps = ["Chrome", "Slack", "Terminal", "VS Code"];
    const spans: ActivitySpan[] = [];
    for (let index = 0; index < 30; index += 1) {
      const start = index * 10;
      const app = apps[index % apps.length] ?? "Chrome";
      spans.push(
        secondsSpan(index + 1, start, start + 10, app, `page ${index}`, {
          site: app === "Chrome" ? "jira.halden.example" : undefined,
        }),
      );
    }
    // 30 short spans over 5 minutes: one Switching card, not 30 cards.
    const blocks = mergeActivitySpans(spans);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.switching?.count).toBe(30);
    expect(blocks[0]?.started).toBe(spans[0]?.started);
    expect(blocks[0]?.ended).toBe(spans[29]?.ended);
    expect(blocks[0]?.switching?.apps).toContain("Chrome · jira.halden.example");
  });

  it("uses 1 minute as the default threshold and accepts another threshold", () => {
    expect(DEFAULT_MIN_ACTIVITY_MS).toBe(60_000);
    const spans = [span(1, 10 * 60, 10 * 60 + 0.5, "Chrome", "A")];
    expect(mergeActivitySpans(spans, 30_000)[0]?.switching).toBeNull();
    expect(mergeActivitySpans(spans, 60_000)).toEqual([]);
  });

  it("does not bridge a long gap or swallow a long span", () => {
    // Restored from main's activity.test.ts. Under the review decision, a
    // 1 minute span is substantial at the default 1 minute threshold (old
    // TINY_SPAN_MS was 2 minutes), and a sub-threshold span adjacent to a
    // substantial block is absorbed into it rather than drawn separately, so
    // Slack joins VS Code's spans/tooltip and extends its start only; the
    // 30 second gap still keeps Chrome separate.
    const spans = [
      span(1, 10 * 60, 10 * 60 + 1, "Chrome", "A"),
      // 30s gap > 20s: separate
      span(2, 10 * 60 + 1.5, 10 * 60 + 2, "Slack", "B"),
      // next is a long span and shouldn't join the tiny group
      span(3, 10 * 60 + 2, 10 * 60 + 30, "VS Code", "C"),
    ];
    const blocks = mergeActivitySpans(spans);
    expect(blocks.map((block) => block.appName)).toEqual(["Chrome", "VS Code"]);
    expect(blocks[0]?.started).toBe(spans[0]?.started);
    expect(blocks[0]?.ended).toBe(spans[0]?.ended);
    expect(blocks[1]?.started).toBe(spans[1]?.started);
    expect(blocks[1]?.ended).toBe(spans[2]?.ended);
    expect(blocks[1]?.title).toBe("C");
    const tip = blocks[1] ? activityBlockTooltip(blocks[1], DAY) : "";
    expect(tip).toContain("Slack");
    expect(tip).toContain("B");
  });

  it("repro 1: a distant short span does not stretch a long block across the gap", () => {
    const spans = [
      span(1, 10 * 60, 10 * 60 + 10, "VS Code", "main.rs"),
      span(2, 12 * 60, 12 * 60 + 20 / 60, "Slack", "Ping"),
    ];
    const blocks = mergeActivitySpans(spans);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.appName).toBe("VS Code");
    expect(blocks[0]?.started).toBe(spans[0]?.started);
    expect(blocks[0]?.ended).toBe(spans[0]?.ended);
    expect(blocks[0]?.spans).toHaveLength(1);
    const tip = blocks[0] ? activityBlockTooltip(blocks[0], DAY) : "";
    expect(tip).not.toContain("Slack");
  });

  it("repro 2: a short span before a long block stays labelled and styled as the long block", () => {
    const spans = [
      span(1, 10 * 60 - 20 / 60, 10 * 60, "Slack", "Ping"),
      span(2, 10 * 60, 10 * 60 + 10, "Chrome", "Docs", {
        site: "docs.example.com",
        url: "https://docs.example.com/start",
      }),
    ];
    const blocks = mergeActivitySpans(spans);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.appName).toBe("Chrome");
    expect(blocks[0]?.title).toBe("Docs");
    expect(blocks[0]?.site).toBe("docs.example.com");
    expect(blocks[0]?.ticketKey).toBeNull();
    expect(blocks[0]?.started).toBe(spans[0]?.started);
    expect(blocks[0]?.ended).toBe(spans[1]?.ended);
    expect(blocks[0]?.spans).toHaveLength(2);
    const tip = blocks[0] ? activityBlockTooltip(blocks[0], DAY) : "";
    expect(tip).toContain("Slack");
    expect(tip).toContain("Ping");
  });

  it("uses the dominant span's title and site rather than spans[0]", () => {
    const spans = [
      span(1, 10 * 60, 10 * 60 + 0.5, "Chrome", "Short page", { site: "docs.example.com" }),
      span(2, 10 * 60 + 0.5, 10 * 60 + 2.5, "Chrome", "Long page", { site: "docs.example.com" }),
    ];
    const blocks = mergeActivitySpans(spans);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.appName).toBe("Chrome");
    expect(blocks[0]?.title).toBe("Long page");
    expect(blocks[0]?.site).toBe("docs.example.com");
  });

  it("lays overlapping activity side by side and exposes hour extras", () => {
    const blocks = mergeActivitySpans([
      span(1, 9 * 60, 10 * 60, "Chrome", "A"),
      span(2, 9 * 60 + 30, 10 * 60 + 30, "VS Code", "B"),
      span(3, 7 * 60 + 50, 8 * 60 + 24, "Mail", "Inbox"),
    ]);
    const positioned = layoutActivityBlocks(blocks, 7, DAY);
    expect(positioned).toHaveLength(3);
    const chrome = positioned.find((item) => item.block.appName === "Chrome");
    const code = positioned.find((item) => item.block.appName === "VS Code");
    expect(chrome?.columns).toBe(2);
    expect(code?.columns).toBe(2);
    expect(chrome?.column).not.toBe(code?.column);
    expect(chrome?.top).toBe(2 * 72);
    const extras = activityHourExtras(blocks, DAY);
    expect(extras[0]?.startMinutes).toBe(7 * 60 + 50);
  });

  it("groups colliding short blocks into one card at their real times and leaves a later long block at its start", () => {
    // Six back-to-back 5 minute blocks collide because each needs MIN_CARD_PX.
    const spans = Array.from({ length: 6 }, (_, index) =>
      span(
        index + 1,
        10 * 60 + index * 5,
        10 * 60 + index * 5 + 5,
        `App ${index}`,
        `Window ${index}`,
      ),
    );
    const blocks = mergeActivitySpans(spans);
    expect(blocks).toHaveLength(6);
    const positioned = layoutActivityBlocks(blocks, 9, DAY);
    expect(positioned).toHaveLength(1);
    const group = positioned[0];
    expect(group?.grouped).toBe(true);
    expect(group?.blocks.map((block) => block.appName)).toEqual([
      "App 0",
      "App 1",
      "App 2",
      "App 3",
      "App 4",
      "App 5",
    ]);
    expect(group?.startMinutes).toBe(10 * 60);
    expect(group?.endMinutes).toBe(10 * 60 + 30);
    expect(group?.top).toBe(((10 * 60 - 9 * 60) / 60) * HOUR_PX);
    expect(group?.height).toBe(Math.max(GROUP_MIN_PX, ((30 / 60) * HOUR_PX)));
    expect(group?.rows).toBeGreaterThanOrEqual(2);
    expect(group?.tiny).toBe(false);
    expect(activityGroupDurationSeconds(group?.blocks ?? [], DAY)).toBe(30 * 60);
  });

  it("keeps a single long block and a non-colliding short block as normal cards", () => {
    const spans = [
      span(1, 9 * 60, 9 * 60 + 5, "Slack", "Ping"),
      span(2, 10 * 60, 10 * 60 + 40, "VS Code", "main.rs"),
    ];
    const blocks = mergeActivitySpans(spans);
    const positioned = layoutActivityBlocks(blocks, 8, DAY);
    expect(positioned).toHaveLength(2);
    expect(positioned.every((item) => !item.grouped)).toBe(true);
    const slack = positioned.find((item) => item.block.appName === "Slack");
    const code = positioned.find((item) => item.block.appName === "VS Code");
    expect(slack?.top).toBe(((9 * 60 - 8 * 60) / 60) * HOUR_PX);
    expect(slack?.height).toBe(MIN_CARD_PX);
    expect(code?.top).toBe(((10 * 60 - 8 * 60) / 60) * HOUR_PX);
    expect(code?.height).toBeCloseTo((40 / 60) * HOUR_PX);
  });

  it("keeps a single short block before a long one as a normal card when it has room", () => {
    const spans = [
      span(1, 9 * 60, 9 * 60 + 15, "Chrome", "Docs"),
      span(2, 10 * 60, 10 * 60 + 30, "VS Code", "main.rs"),
    ];
    const blocks = mergeActivitySpans(spans);
    const positioned = layoutActivityBlocks(blocks, 8, DAY);
    expect(positioned).toHaveLength(2);
    expect(positioned.every((item) => !item.grouped)).toBe(true);
  });

  it("puts 20 two to four minute blocks in one hour into at most two cards with nothing below 10:10", () => {
    const spans: ActivitySpan[] = [];
    let cursor = 9 * 60;
    for (let index = 0; index < 20; index += 1) {
      const duration = 1 + (index % 4);
      spans.push(span(index + 1, cursor, cursor + duration, `App ${index}`, `Page ${index}`));
      cursor += duration;
    }
    const blocks = mergeActivitySpans(spans);
    expect(blocks).toHaveLength(20);
    const positioned = layoutActivityBlocks(blocks, 8, DAY);
    expect(positioned.length).toBeLessThanOrEqual(2);
    for (const item of positioned) {
      const bottomMinutes = 8 * 60 + ((item.top + item.height) / HOUR_PX) * 60;
      expect(bottomMinutes).toBeLessThanOrEqual(10 * 60 + 10);
      expect(item.top).toBe(((item.startMinutes - 8 * 60) / 60) * HOUR_PX);
    }
    const allBlocks = positioned.flatMap((item) => item.blocks);
    expect(allBlocks).toHaveLength(20);
  });

  it("keeps a long block after a burst at its real start", () => {
    const spans: ActivitySpan[] = [];
    let cursor = 9 * 60;
    for (let index = 0; index < 20; index += 1) {
      const duration = 1 + (index % 4);
      spans.push(span(index + 1, cursor, cursor + duration, `App ${index}`, `Page ${index}`));
      cursor += duration;
    }
    spans.push(span(99, 10 * 60 + 15, 11 * 60, "VS Code", "footer.ts"));
    const blocks = mergeActivitySpans(spans);
    const positioned = layoutActivityBlocks(blocks, 8, DAY);
    const long = positioned.find((item) =>
      item.blocks.some((block) => block.appName === "VS Code"),
    );
    expect(long?.grouped).toBe(false);
    expect(long?.startMinutes).toBe(10 * 60 + 15);
    expect(long?.top).toBe(((10 * 60 + 15 - 8 * 60) / 60) * HOUR_PX);
    const burst = positioned.find((item) =>
      item.blocks.some((block) => block.appName === "App 0"),
    );
    expect(burst?.grouped).toBe(true);
    expect(burst?.top).toBe(((9 * 60 - 8 * 60) / 60) * HOUR_PX);
  });

  it("lays out the mock's 12-switch burst and surrounding cards without drift", async () => {
    const date = localDate();
    const mock = createMockActivity({ params: new URLSearchParams(), worst: false, macos: true });
    const spans = (await mock.handle("activity_spans", { date })) as ActivitySpan[];
    const bounds = activityDayBounds(date);
    if (!bounds) throw new Error("missing day bounds");
    const blocks = mergeActivitySpans(spans, 60_000);
    const positioned = layoutActivityBlocks(blocks, 7, bounds);
    expect(positioned.length).toBeGreaterThan(0);
    for (const item of positioned) {
      expect(item.top).toBeCloseTo(((item.startMinutes - 7 * 60) / 60) * HOUR_PX);
      expect(item.startMinutes).toBeLessThanOrEqual(item.endMinutes);
      const bottom = item.top + item.height;
      const realBottom = ((item.endMinutes - 7 * 60) / 60) * HOUR_PX;
      expect(bottom).toBeGreaterThanOrEqual(realBottom - 0.001);
      const minimum = item.grouped ? GROUP_MIN_PX : MIN_CARD_PX;
      expect(bottom).toBeLessThanOrEqual(Math.max(realBottom, item.top + minimum) + 0.001);
    }
    // No card draws over the next one in the same column.
    const ordered = [...positioned].sort((a, b) => a.top - b.top);
    for (const [index, item] of ordered.entries()) {
      for (const later of ordered.slice(index + 1)) {
        if (later.column !== item.column || later.startMinutes < item.endMinutes) continue;
        expect(item.top + item.height).toBeLessThanOrEqual(later.top + 0.001);
      }
    }
    // Long cards (at least 20 minutes) are never hidden inside a group.
    for (const item of positioned.filter((entry) => entry.grouped)) {
      const longOnes = item.blocks.filter(
        (block) => activityBlockEndMinutes(block, bounds) - activityBlockStartMinutes(block, bounds) >= 20,
      );
      expect(longOnes.map((block) => `${block.appName} ${block.started}`)).toEqual([]);
    }
    const switching = positioned.find((item) =>
      item.blocks.some((block) => block.switching !== null),
    );
    // The folded burst sits at its real time, squeezed above the VS Code card
    // that starts as it ends rather than pushing it down or swallowing it.
    expect(switching?.startMinutes).toBe(13 * 60 + 15);
    expect(switching?.top).toBeCloseTo(((13 * 60 + 15 - 7 * 60) / 60) * HOUR_PX);
    expect(switching?.sliver).toBe(true);
    const code = positioned.find((item) => item.startMinutes === 13 * 60 + 20);
    expect(code?.grouped).toBe(false);
    expect(code?.top).toBeCloseTo(((13 * 60 + 20 - 7 * 60) / 60) * HOUR_PX);
    expect((switching?.top ?? 0) + (switching?.height ?? 0)).toBeLessThanOrEqual((code?.top ?? 0) + 0.001);
    // A surrounding long card after the burst keeps its own real start.
    const after = positioned.find((item) =>
      item.blocks.some(
        (block) =>
          block.appName === "VS Code" &&
          block.started === new Date(bounds.dayStart).setHours(15, 6, 0, 0),
      ),
    );
    expect(after?.grouped).toBe(false);
    expect(after?.top).toBeCloseTo(((15 * 60 + 6 - 7 * 60) / 60) * HOUR_PX);
  });

  it("never folds a long block that starts soon after a burst into the group, and stops the group above it", () => {
    const spans: ActivitySpan[] = [];
    for (let index = 0; index < 5; index += 1) {
      spans.push(span(index + 1, 9 * 60 + index * 2, 9 * 60 + index * 2 + 2, `App ${index}`, `Page ${index}`));
    }
    // 20 minutes after the burst began, well inside the group's minimum height.
    spans.push(span(99, 9 * 60 + 30, 11 * 60, "VS Code", "footer.ts"));
    const positioned = layoutActivityBlocks(mergeActivitySpans(spans), 8, DAY);
    expect(positioned).toHaveLength(2);
    const long = positioned.find((item) => item.blocks.some((block) => block.appName === "VS Code"));
    const burst = positioned.find((item) => item.blocks.some((block) => block.appName === "App 0"));
    expect(long?.grouped).toBe(false);
    expect(long?.blocks).toHaveLength(1);
    expect(long?.top).toBe(((9 * 60 + 30 - 8 * 60) / 60) * HOUR_PX);
    expect(long?.columns).toBe(1);
    expect(burst?.grouped).toBe(true);
    expect(burst?.blocks).toHaveLength(5);
    expect(burst?.top).toBe(((9 * 60 - 8 * 60) / 60) * HOUR_PX);
    expect((burst?.top ?? 0) + (burst?.height ?? 0)).toBeLessThanOrEqual((long?.top ?? 0) - GROUP_GAP_PX + 0.001);
    expect(burst?.height).toBeGreaterThanOrEqual(MIN_CARD_PX);
  });

  it("squeezes a short block that ends as a long one starts into a strip above it", () => {
    const spans = [
      span(1, 9 * 60, 9 * 60 + 2, "Mail", "Inbox"),
      span(2, 9 * 60 + 2, 9 * 60 + 4, "Slack", "Ping"),
      span(3, 9 * 60 + 4, 10 * 60, "VS Code", "footer.ts"),
    ];
    const positioned = layoutActivityBlocks(mergeActivitySpans(spans), 8, DAY);
    const code = positioned.find((item) => item.blocks.some((block) => block.appName === "VS Code"));
    expect(code?.grouped).toBe(false);
    expect(code?.top).toBe(((9 * 60 + 4 - 8 * 60) / 60) * HOUR_PX);
    expect(code?.columns).toBe(1);
    const before = positioned.filter((item) => item !== code);
    expect(before.length).toBeGreaterThan(0);
    for (const item of before) {
      expect(item.sliver).toBe(true);
      expect(item.top + item.height).toBeLessThanOrEqual((code?.top ?? 0) + 0.001);
    }
  });

  it("still uses columns for real time overlaps of short blocks", () => {
    const spans = [
      span(1, 10 * 60, 10 * 60 + 8, "Chrome", "Docs", { site: "docs.example.com" }),
      span(2, 10 * 60 + 5, 10 * 60 + 12, "Slack", "Ping"),
    ];
    const blocks = mergeActivitySpans(spans);
    expect(blocks).toHaveLength(2);
    const positioned = layoutActivityBlocks(blocks, 9, DAY);
    expect(positioned).toHaveLength(2);
    expect(positioned.every((item) => !item.grouped)).toBe(true);
    expect(positioned.map((item) => item.columns)).toEqual([2, 2]);
    expect(positioned[0]?.column).not.toBe(positioned[1]?.column);
  });

  it("clamps a span crossing the start of the local day and positions from day start", () => {
    const dayStart = 1_800_000_000_000;
    const dayEnd = dayStart + 86_400_000;
    const bounds = { dayStart, dayEnd };
    const crossingStart: ActivitySpan = {
      id: 1,
      started: dayStart - 40 * 60_000,
      ended: dayStart + 20 * 60_000,
      appId: "com.apple.mail",
      appName: "Mail",
      title: "Inbox",
    };
    const blocks = mergeActivitySpans([crossingStart]);
    const first = blocks[0];
    expect(first).toBeDefined();
    if (!first) return;
    const positioned = layoutActivityBlocks(blocks, 0, bounds);
    expect(positioned[0]?.startMinutes).toBe(0);
    expect(positioned[0]?.endMinutes).toBe(20);
    expect(positioned[0]?.top).toBe(0);
    expect(positioned[0]?.height).toBeCloseTo((20 / 60) * HOUR_PX);
    expect(activityHourExtras(blocks, bounds)[0]?.startMinutes).toBe(0);
    const tip = activityBlockTooltip(first, bounds);
    expect(tip).toContain("00:00-00:20");
    expect(tip).toContain("20m");
  });

  it("clamps a span crossing the end of the local day instead of wrapping to midnight", () => {
    const dayStart = 1_800_000_000_000;
    const dayEnd = dayStart + 86_400_000;
    const bounds = { dayStart, dayEnd };
    const crossingEnd: ActivitySpan = {
      id: 2,
      started: dayStart + (23 * 60 + 40) * 60_000,
      ended: dayEnd + 10 * 60_000,
      appId: "com.microsoft.VSCode",
      appName: "VS Code",
      title: "main.rs",
    };
    const blocks = mergeActivitySpans([crossingEnd]);
    const first = blocks[0];
    expect(first).toBeDefined();
    if (!first) return;
    const positioned = layoutActivityBlocks(blocks, 23, bounds);
    expect(positioned[0]?.startMinutes).toBe(23 * 60 + 40);
    expect(positioned[0]?.endMinutes).toBe(24 * 60);
    expect(positioned[0]?.top).toBeCloseTo((40 / 60) * HOUR_PX);
    expect(positioned[0]?.height).toBeCloseTo((20 / 60) * HOUR_PX);
    expect(activityHourExtras(blocks, bounds)[0]?.endMinutes).toBe(24 * 60);
    const tip = activityBlockTooltip(first, bounds);
    expect(tip).toContain("23:40-24:00");
    expect(tip).toContain("20m");
  });

  it("computes local day bounds for a date", () => {
    const bounds = activityDayBounds("2026-12-17");
    expect(bounds).not.toBeNull();
    if (!bounds) return;
    expect(bounds.dayEnd - bounds.dayStart).toBe(24 * 60 * 60 * 1000);
    expect(bounds.dayStart).toBe(new Date(2026, 11, 17, 0, 0, 0, 0).getTime());
    expect(activityDayBounds("not-a-date")).toBeNull();
  });
});

describe("shortcut normalisation", () => {
  it("formats ⌘ on macOS and Ctrl elsewhere, accepting symbols or words", () => {
    expect(normaliseShortcutText("⌥⌘T", true)).toBe("⌥⌘T");
    expect(normaliseShortcutText("option + command + t", true)).toBe("⌥⌘T");
    expect(normaliseShortcutText("Ctrl+Alt+T", false)).toBe("Ctrl+Alt+T");
    expect(normaliseShortcutText("⌥⌘T", false)).toBe("Alt+Super+T");
    expect(normaliseShortcutText("Ctrl+Shift+F12", false)).toBe("Ctrl+Shift+F12");
    expect(normaliseShortcutText("⌃⌥⇧⌘4", true)).toBe("⌃⌥⇧⌘4");
  });

  it("rejects missing keys, missing modifiers and multiple keys", () => {
    expect(normaliseShortcutText("", true)).toBeNull();
    expect(normaliseShortcutText("T", true)).toBeNull();
    expect(normaliseShortcutText("⌥⌘", true)).toBeNull();
    expect(normaliseShortcutText("⌥⌘A B", true)).toBeNull();
    expect(normaliseShortcutText("Alt+F13", false)).toBeNull();
  });
});

describe("shortcutFromKeyPress", () => {
  const press = (code: string, mods: Partial<Record<"ctrlKey" | "altKey" | "shiftKey" | "metaKey", boolean>>) => ({
    code,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    ...mods,
  });

  it("records modifiers plus a letter, digit or function key by physical key", () => {
    expect(shortcutFromKeyPress(press("KeyT", { altKey: true, metaKey: true }))).toBe("Alt+Meta+T");
    expect(shortcutFromKeyPress(press("KeyK", { ctrlKey: true, shiftKey: true }))).toBe("Ctrl+Shift+K");
    expect(shortcutFromKeyPress(press("Digit4", { ctrlKey: true }))).toBe("Ctrl+4");
    expect(shortcutFromKeyPress(press("F12", { metaKey: true }))).toBe("Meta+F12");
    expect(normaliseShortcutText("Alt+Meta+T", true)).toBe("⌥⌘T");
  });

  it("ignores plain typing, Shift alone, modifier-only presses and other keys", () => {
    expect(shortcutFromKeyPress(press("KeyT", {}))).toBeNull();
    expect(shortcutFromKeyPress(press("KeyT", { shiftKey: true }))).toBeNull();
    expect(shortcutFromKeyPress(press("MetaLeft", { metaKey: true }))).toBeNull();
    expect(shortcutFromKeyPress(press("Enter", { ctrlKey: true }))).toBeNull();
    expect(shortcutFromKeyPress(press("Space", { altKey: true }))).toBeNull();
  });
});
