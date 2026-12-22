export type ActivityFilter = "all" | "replies" | "internal" | "history";
export type ActivityOrder = "newest" | "oldest";
export type TicketActivity = { filter: ActivityFilter; order: ActivityOrder };
export type MessageStyle = "cards" | "lines";
export type TimeStyle = "absolute" | "relative";

export type DetailsFieldId =
  | "reporter"
  | "requestType"
  | "created"
  | "updated"
  | "labels"
  | "resolution"
  | "space"
  | "components"
  | "fixVersions"
  | "dueDate"
  | "requestParticipants"
  | "approvers"
  | "organizations";

/** Fields the ticket sidebar can show, in the same order the rail uses. */
export const DETAILS_FIELDS: ReadonlyArray<{ id: DetailsFieldId; label: string }> = [
  { id: "reporter", label: "Reporter" },
  { id: "requestType", label: "Request type" },
  { id: "created", label: "Created" },
  { id: "updated", label: "Updated" },
  { id: "labels", label: "Labels" },
  { id: "resolution", label: "Resolution" },
  { id: "space", label: "Space" },
  { id: "components", label: "Components" },
  { id: "fixVersions", label: "Fix versions" },
  { id: "dueDate", label: "Due date" },
  { id: "requestParticipants", label: "Request participants" },
  { id: "approvers", label: "Approvers" },
  { id: "organizations", label: "Organizations" },
];

export type DetailsFields = Record<DetailsFieldId, boolean>;

/** All fields are shown by default. New optional fields only take space on a
 * ticket when they have a value. */
export const DEFAULT_DETAILS_FIELDS: DetailsFields = {
  reporter: true,
  requestType: true,
  created: true,
  updated: true,
  labels: true,
  resolution: true,
  space: true,
  components: true,
  fixVersions: true,
  dueDate: true,
  requestParticipants: true,
  approvers: true,
  organizations: true,
};

export function normaliseDetailsFields(value: unknown): DetailsFields {
  const stored =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Partial<Record<DetailsFieldId, unknown>>)
      : {};
  const out = { ...DEFAULT_DETAILS_FIELDS };
  for (const field of DETAILS_FIELDS) {
    const storedValue = stored[field.id];
    if (typeof storedValue === "boolean") out[field.id] = storedValue;
  }
  return out;
}

export const DEFAULT_ACTIVITY: TicketActivity = { filter: "all", order: "newest" };

export function normaliseFilter(value: unknown): ActivityFilter {
  return value === "replies" || value === "internal" || value === "history" ? value : "all";
}

export function normaliseOrder(value: unknown): ActivityOrder {
  return value === "oldest" ? "oldest" : "newest";
}

export function normaliseMessageStyle(value: unknown): MessageStyle {
  return value === "cards" ? "cards" : "lines";
}

export function normaliseTimeStyle(value: unknown): TimeStyle {
  return value === "relative" ? "relative" : "absolute";
}
