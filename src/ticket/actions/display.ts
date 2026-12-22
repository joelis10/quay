import type { Status } from "../../bindings";

const DONE_COLOUR = "#2f9a5c";
const PROGRESS_COLOUR = "#2e6fd1";
const TODO_COLOUR = "#d39012";
const CUSTOMER_COLOUR = "#7a8aa3";

export function categoryColour(category: Status["category"]): string {
  if (category === "done") return DONE_COLOUR;
  if (category === "inProgress") return PROGRESS_COLOUR;
  return TODO_COLOUR;
}

export function statusColour(status: Status): string {
  if (status.category === "done") return DONE_COLOUR;
  if (status.name.toLowerCase().includes("customer")) return CUSTOMER_COLOUR;
  if (status.category === "inProgress") return PROGRESS_COLOUR;
  return TODO_COLOUR;
}

export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter((word) => word.length > 0);
  if (words.length === 0) return "";
  const first = words[0] ?? "";
  if (words.length === 1) return (first[0] ?? "").toUpperCase();
  const last = words[words.length - 1] ?? "";
  return ((first[0] ?? "") + (last[0] ?? "")).toUpperCase().slice(0, 2);
}
