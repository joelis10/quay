import type { SummaryContent } from "../bindings";

const HAPPENED_HEADINGS = ["what's happened", "what has happened", "what happened"];
const ACTION_HEADINGS = ["open actions", "actions", "next steps"];
const SIDE_PREFIXES = ["us:", "client:", "them:"];

const NO_ACTION = new Set(["none", "n/a", "nothing", "no actions", "no open actions", "none outstanding"]);

/** Same as `is_no_action` in the backend: "None", "Us: none" and the like. */
function isNoAction(item: string): boolean {
  const lower = item.toLowerCase().trim().replace(/\.+$/, "");
  const prefix = SIDE_PREFIXES.find((candidate) => lower.startsWith(candidate));
  const rest = prefix ? lower.slice(prefix.length).trim() : lower;
  return NO_ACTION.has(rest);
}

function couldBecomeNoAction(item: string): boolean {
  const lower = item.toLowerCase().trim();
  const prefix = SIDE_PREFIXES.find((candidate) => lower.startsWith(candidate));
  const rest = prefix ? lower.slice(prefix.length).trim() : lower;
  return [...NO_ACTION].some((phrase) => phrase.startsWith(rest));
}

/**
 * Reads a summary while it streams, with the same rules as `parse_summary` in
 * `crates/quay-ai/src/features.rs`, so the finished summary looks the same as
 * the last streamed frame. An unfinished last line is left out while it could
 * still turn into a heading or a "Us:" / "Client:" prefix. Returns null for a
 * JSON reply, which can't be read until it's complete.
 */
export function parseStreamingSummary(text: string): SummaryContent | null {
  const trimmedStart = text.trimStart();
  if (trimmedStart.startsWith("{") || trimmedStart.startsWith("```")) return null;
  const lines = text.split("\n");
  const complete = text.endsWith("\n");
  const happened: string[] = [];
  const actions: SummaryContent["actions"] = [];
  let section: "" | "happened" | "actions" = "";
  lines.forEach((rawLine, index) => {
    const partial = !complete && index === lines.length - 1;
    const line = rawLine.trim();
    if (line === "") return;
    const heading = line.toLowerCase().replace(/:+$/, "").trim();
    if (HAPPENED_HEADINGS.includes(heading)) {
      section = "happened";
      return;
    }
    if (ACTION_HEADINGS.includes(heading)) {
      section = "actions";
      return;
    }
    if (partial) {
      const lower = line.toLowerCase();
      const headings = [...HAPPENED_HEADINGS, ...ACTION_HEADINGS];
      if (headings.some((candidate) => `${candidate}:`.startsWith(lower))) return;
    }
    const item = line.replace(/^[-*•]+/, "").trim();
    if (item === "" || (item === line && section === "")) return;
    if (section === "actions") {
      const lower = item.toLowerCase();
      if (partial && SIDE_PREFIXES.some((prefix) => prefix.startsWith(lower) && prefix !== lower)) return;
      if (isNoAction(item)) return;
      if (partial && couldBecomeNoAction(item)) return;
      if (lower.startsWith("us:")) {
        const rest = item.slice(3).trim();
        if (rest !== "") actions.push({ side: "us", text: rest });
      } else if (lower.startsWith("client:")) {
        const rest = item.slice(7).trim();
        if (rest !== "") actions.push({ side: "client", text: rest });
      } else if (item.startsWith("Them:") || item.startsWith("them:")) {
        const rest = item.slice(5).trim();
        if (rest !== "") actions.push({ side: "client", text: rest });
      } else {
        actions.push({ side: "us", text: item });
      }
      return;
    }
    happened.push(item);
  });
  return { happened, actions };
}
