import { describe, expect, it } from "vitest";
import {
  HISTORY_LIMIT,
  back,
  createHistory,
  forward,
  navigate,
  peekBack,
  peekForward,
  type HistoryState,
} from "./history";

const valid = (id: string) => id !== "deleted" && id !== "gone";

describe("history", () => {
  it("starts empty", () => {
    expect(createHistory("dash:support")).toEqual({
      current: "dash:support",
      back: [],
      forward: [],
    });
    expect(peekBack(createHistory("dash:support"))).toBeNull();
    expect(peekForward(createHistory("dash:support"))).toBeNull();
  });

  it("navigates by pushing the current id to back and clears forward", () => {
    const first = navigate(createHistory("dash:support"), "ticket:HAL-482");
    expect(first).toEqual({
      current: "ticket:HAL-482",
      back: ["dash:support"],
      forward: [],
    });
    const second = navigate(first, "settings");
    expect(second).toEqual({
      current: "settings",
      back: ["dash:support", "ticket:HAL-482"],
      forward: [],
    });
    const afterBack = back(second);
    expect(afterBack.current).toBe("ticket:HAL-482");
    expect(afterBack.forward).toEqual(["settings"]);
    expect(navigate(afterBack, "timesheet")).toEqual({
      current: "timesheet",
      back: ["dash:support", "ticket:HAL-482"],
      forward: [],
    });
  });

  it("is a no-op when navigating to the current id", () => {
    const state = navigate(createHistory("dash:support"), "settings");
    const afterBack = back(state);
    const next = navigate(afterBack, "dash:support");
    expect(next).toBe(afterBack);
    expect(next.forward).toEqual(["settings"]);
  });

  it("walks back and forward through the stacks", () => {
    let state = createHistory("A");
    state = navigate(state, "B");
    state = navigate(state, "C");
    expect(peekBack(state)).toBe("B");
    expect(peekForward(state)).toBeNull();

    state = back(state);
    expect(state).toEqual({ current: "B", back: ["A"], forward: ["C"] });
    expect(peekBack(state)).toBe("A");
    expect(peekForward(state)).toBe("C");

    state = back(state);
    expect(state).toEqual({ current: "A", back: [], forward: ["C", "B"] });
    expect(back(state)).toEqual(state);

    state = forward(state);
    expect(state).toEqual({ current: "B", back: ["A"], forward: ["C"] });
    state = forward(state);
    expect(state).toEqual({ current: "C", back: ["A", "B"], forward: [] });
    expect(forward(state)).toEqual(state);
  });

  it("caps both stacks at 50 entries", () => {
    let state = createHistory("item:0");
    for (let index = 1; index <= 60; index += 1) {
      state = navigate(state, `item:${index}`);
    }
    expect(state.current).toBe("item:60");
    expect(state.back).toHaveLength(HISTORY_LIMIT);
    expect(state.back[0]).toBe("item:10");
    expect(state.back[HISTORY_LIMIT - 1]).toBe("item:59");

    for (let index = 0; index < HISTORY_LIMIT; index += 1) {
      state = back(state);
    }
    expect(state.current).toBe("item:10");
    expect(state.back).toEqual([]);
    expect(state.forward).toHaveLength(HISTORY_LIMIT);
    expect(state.forward[0]).toBe("item:60");
    expect(state.forward[HISTORY_LIMIT - 1]).toBe("item:11");

    for (let index = 0; index < HISTORY_LIMIT; index += 1) {
      state = forward(state);
    }
    expect(state.current).toBe("item:60");
    expect(state.forward).toEqual([]);
    expect(state.back).toHaveLength(HISTORY_LIMIT);
  });

  it("drops consecutive duplicates", () => {
    let state = createHistory("A");
    expect(navigate(state, "A")).toBe(state);
    state = navigate(state, "B");
    expect(state.back).toEqual(["A"]);
    const duplicate: HistoryState = { current: "B", back: ["A", "A"], forward: [] };
    const fromDuplicate = navigate(duplicate, "C");
    expect(fromDuplicate.back).toEqual(["A", "B"]);
    expect(navigate({ current: "B", back: ["A"], forward: [] }, "B").back).toEqual(["A"]);

    const spanned = back({ current: "B", back: ["A", "A"], forward: ["C", "C"] });
    expect(spanned.current).toBe("A");
    expect(spanned.back).toEqual(["A"]);
    expect(peekBack(spanned)).toBeNull();
    expect(back(spanned)).toEqual({
      current: "A",
      back: [],
      forward: ["C", "B"],
    });
  });

  it("skips locations that no longer exist when going back and forward", () => {
    let state = createHistory("A");
    state = navigate(state, "B");
    state = navigate(state, "deleted");
    state = navigate(state, "C");
    expect(peekBack(state, valid)).toBe("B");

    state = back(state, valid);
    expect(state).toEqual({ current: "B", back: ["A"], forward: ["C"] });

    const withMissingForward: HistoryState = {
      current: "A",
      back: [],
      forward: ["B", "deleted"],
    };
    expect(peekForward(withMissingForward, valid)).toBe("B");
    expect(forward(withMissingForward, valid)).toEqual({
      current: "B",
      back: ["A"],
      forward: [],
    });
  });

  it("does not move when there is no valid destination", () => {
    const state: HistoryState = { current: "C", back: ["deleted"], forward: ["gone"] };
    expect(peekBack(state, valid)).toBeNull();
    expect(peekForward(state, valid)).toBeNull();
    expect(back(state, valid)).toEqual({ current: "C", back: [], forward: ["gone"] });
    expect(forward(state, valid)).toEqual({ current: "C", back: ["deleted"], forward: [] });
  });
});
