import { describe, expect, it } from "vitest";
import type { ExternalItem } from "../bindings";
import {
  externalDate,
  externalDurationSeconds,
  externalKindLabel,
  itemsForDay,
  jiraKeyInItem,
  groupLineCapacity,
  groupLines,
  repoLabels,
  visibleGroupLines,
  layoutExternalItems,
  spanOfGroup,
  titleWithoutKey,
} from "./external";
import { MIN_CARD_PX } from "./layout";

function item(overrides: Partial<ExternalItem> & Pick<ExternalItem, "id" | "title">): ExternalItem {
  return {
    source: "github",
    kind: "commit",
    at: new Date(2026, 11, 18, 9, 15).getTime(),
    end: null,
    allDay: false,
    detail: null,
    location: null,
    calendar: null,
    repo: "halden/portal",
    url: null,
    ...overrides,
  };
}

describe("external lane helpers", () => {
  it("finds a Jira key in a commit title or branch detail", () => {
    expect(jiraKeyInItem(item({ id: "1", title: "ZT-32: trim depot codes" }))).toBe("ZT-32");
    expect(
      jiraKeyInItem(
        item({ id: "2", title: "Tidy retry backoff", detail: "Branch HAL-482-trim-depot-code" }),
      ),
    ).toBe("HAL-482");
    expect(jiraKeyInItem(item({ id: "3", title: "No key here", detail: "utf-8 only" }))).toBeNull();
  });

  it("labels GitHub kinds and keeps calendar durations", () => {
    expect(externalKindLabel("commit")).toBe("Commit");
    expect(externalKindLabel("pullRequestOpened")).toBe("PR opened");
    expect(externalKindLabel("pullRequestMerged")).toBe("PR merged");
    expect(externalKindLabel("pullRequestReviewed")).toBe("PR reviewed");
    const event = item({
      id: "cal",
      title: "Daily standup",
      source: "calendar",
      kind: "event",
      at: new Date(2026, 11, 18, 10, 30).getTime(),
      end: new Date(2026, 11, 18, 11, 0).getTime(),
    });
    expect(externalDurationSeconds(event)).toBe(1800);
    expect(externalDurationSeconds(item({ id: "c", title: "commit" }))).toBeNull();
    expect(externalDate(event)).toBe("2026-12-18");
    expect(itemsForDay([event], "2026-12-18")).toHaveLength(1);
    expect(itemsForDay([event], "2026-12-19")).toHaveLength(0);
  });

  it("places overlapping calendar and GitHub items side by side at their times", () => {
    const items = [
      item({
        id: "cal",
        title: "Daily standup",
        source: "calendar",
        kind: "event",
        at: new Date(2026, 11, 18, 10, 30).getTime(),
        end: new Date(2026, 11, 18, 11, 0).getTime(),
      }),
      item({
        id: "commit",
        title: "HAL-482: trim depot codes",
        at: new Date(2026, 11, 18, 10, 45).getTime(),
      }),
    ];
    const positioned = layoutExternalItems(items, 8);
    const event = positioned.find((entry) => entry.item.id === "cal");
    const commit = positioned.find((entry) => entry.item.id === "commit");
    expect(event?.columns).toBe(2);
    expect(commit?.columns).toBe(2);
    expect(new Set([event?.column, commit?.column])).toEqual(new Set([0, 1]));
    expect(event?.top).toBe(180);
    expect(event?.height).toBe(36);
    expect(commit?.height).toBeGreaterThanOrEqual(32);
    const short = layoutExternalItems(
      [
        item({
          id: "short",
          title: "Quick call",
          source: "calendar",
          kind: "event",
          at: new Date(2026, 11, 18, 10, 0).getTime(),
          end: new Date(2026, 11, 18, 10, 5).getTime(),
        }),
      ],
      8,
    )[0];
    expect(short?.tiny).toBe(true);
    expect(short?.height).toBe(MIN_CARD_PX);
  });

  it("groups close commits into one card instead of narrow columns", () => {
    const at = (hour: number, minute: number) => new Date(2026, 11, 16, hour, minute).getTime();
    const times: [number, number][] = [[10, 16], [10, 16], [10, 24], [10, 34], [10, 56], [11, 1]];
    const commits = times.map(([hour, minute], index) =>
      item({ id: `c${index}`, title: index === 2 ? "ZT-32: retry" : `Commit ${index}`, at: at(hour, minute) }),
    );
    const lone = item({ id: "lone", title: "Later", at: at(15, 0) });
    const event = item({
      id: "cal",
      title: "Stand-up",
      source: "calendar",
      kind: "event",
      at: at(10, 30),
      end: at(10, 45),
    });
    const positioned = layoutExternalItems([...commits, lone, event], 8);
    const group = positioned.find((entry) => entry.items.length > 1);
    expect(group?.items.map((entry) => entry.id)).toEqual(["c0", "c1", "c2", "c3", "c4", "c5"]);
    // Calendar events are never swallowed; they sit beside the group.
    expect(positioned.find((entry) => entry.item.id === "cal")?.columns).toBe(2);
    expect(group?.columns).toBe(2);
    // 10:16 to 11:01 plus one marker: room for a few lines, then Show more.
    expect(group?.rows).toBeGreaterThanOrEqual(1);
    expect(group?.rows).toBeLessThan(6);
    expect(positioned.find((entry) => entry.item.id === "lone")?.items).toHaveLength(1);
    expect(positioned).toHaveLength(3);

    const span = spanOfGroup(group?.items ?? []);
    expect(span.at).toBe(at(10, 16));
    expect(span.end).toBe(at(11, 1));
    expect(jiraKeyInItem(span)).toBe("ZT-32");
  });

  it("heads each repository's lines when a group spans several", () => {
    const at = (minute: number) => new Date(2026, 11, 16, 10, minute).getTime();
    const items = [
      item({ id: "a", title: "Review", repo: "acme/web", at: at(0) }),
      item({ id: "b", title: "Guard", repo: "acme/api", at: at(4) }),
      item({ id: "c", title: "Header", repo: "acme/web", at: at(10) }),
    ];
    const lines = groupLines(items);
    expect(lines.map((line) => (line.kind === "repo" ? `# ${line.repo}` : line.item.id))).toEqual([
      "# acme/web",
      "a",
      "c",
      "# acme/api",
      "b",
    ]);
    expect(repoLabels(items).get("acme/web")).toBe("web");
    expect(repoLabels([...items, item({ id: "d", title: "x", repo: "other/lib" })]).get("acme/web")).toBe(
      "acme/web",
    );
    // One repository: no heading lines.
    expect(groupLines(items.slice(0, 1).concat(items[2] as ExternalItem)).every((l) => l.kind === "item")).toBe(true);

    // Room for 3 lines: two shown plus "N more", never ending on a heading.
    expect(visibleGroupLines(lines, 3)).toMatchObject({ hidden: 2 });
    expect(visibleGroupLines(lines, 3).shown).toHaveLength(2);
    const tight = visibleGroupLines(lines, 4);
    expect(tight.shown.at(-1)?.kind).toBe("item");
    expect(tight.hidden).toBe(1);
    expect(visibleGroupLines(lines, 5)).toMatchObject({ hidden: 0 });
    expect(groupLineCapacity(22 + 7 + 3 * 19)).toBe(3);
    expect(visibleGroupLines(lines, 1)).toMatchObject({ shown: [], hidden: 3 });
  });

  it("grows a group into free space below, stopping short of the next card", () => {
    const at = (hour: number, minute: number) => new Date(2026, 11, 16, hour, minute).getTime();
    const burst = [0, 1, 2, 3].map((minute) =>
      item({ id: `b${minute}`, title: `Commit ${minute}`, at: at(14, 39 + minute) }),
    );
    const roomy = layoutExternalItems(burst, 8).find((entry) => entry.items.length > 1);
    expect(roomy?.rows).toBeGreaterThanOrEqual(4);
    const next = item({ id: "next", title: "Soon after", at: at(15, 15) });
    const squeezed = layoutExternalItems([...burst, next], 8);
    const group = squeezed.find((entry) => entry.items.length > 1);
    const after = squeezed.find((entry) => entry.item.id === "next");
    expect((group?.top ?? 0) + (group?.height ?? 0)).toBeLessThanOrEqual(after?.top ?? 0);
    expect(group?.columns).toBe(1);
  });

  it("drops a leading key from a title when the key is shown beside it", () => {
    expect(titleWithoutKey("HAL-490: log retry reasons", "HAL-490")).toBe("log retry reasons");
    expect(titleWithoutKey("HAL-490 - log", "HAL-490")).toBe("log");
    expect(titleWithoutKey("Fix HAL-490", "HAL-490")).toBe("Fix HAL-490");
    expect(titleWithoutKey("HAL-490", "HAL-490")).toBe("HAL-490");
    expect(titleWithoutKey("Tidy", null)).toBe("Tidy");
  });
});
