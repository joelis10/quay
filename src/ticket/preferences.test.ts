import { describe, expect, it } from "vitest";
import {
  DEFAULT_DETAILS_FIELDS,
  DETAILS_FIELDS,
  normaliseDetailsFields,
} from "./preferences";

describe("Details sidebar preferences", () => {
  it("lists fields in rail order and defaults them all on", () => {
    expect(DETAILS_FIELDS.map((field) => field.label)).toEqual([
      "Reporter",
      "Request type",
      "Created",
      "Updated",
      "Labels",
      "Resolution",
      "Space",
      "Components",
      "Fix versions",
      "Due date",
      "Request participants",
      "Approvers",
      "Organizations",
    ]);
    expect(Object.values(DEFAULT_DETAILS_FIELDS).every(Boolean)).toBe(true);
    expect(normaliseDetailsFields(undefined)).toEqual(DEFAULT_DETAILS_FIELDS);
  });

  it("keeps valid stored switches and ignores malformed values", () => {
    expect(normaliseDetailsFields({ labels: false, resolution: false, bogus: false })).toEqual({
      ...DEFAULT_DETAILS_FIELDS,
      labels: false,
      resolution: false,
    });
    expect(normaliseDetailsFields({ labels: "no", reporter: null })).toEqual(DEFAULT_DETAILS_FIELDS);
    expect(normaliseDetailsFields(["labels"])).toEqual(DEFAULT_DETAILS_FIELDS);
  });
});
