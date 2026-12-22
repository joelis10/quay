import type { Panel, PanelKind } from "../bindings";

export type NewPanelType = "tickets" | "tempoToday" | "tempoWeek" | "tasks" | "notes";

export type AddPanelMenuItem = {
  type?: NewPanelType;
  label: string;
  hint?: string;
  disabledReason?: string;
};

export const ADD_PANEL_ITEMS: AddPanelMenuItem[] = [
  { type: "tickets", label: "Ticket list", hint: "Any filter or JQL" },
  { type: "tempoToday", label: "Today in Tempo" },
  { type: "tempoWeek", label: "Week in Tempo" },
  { type: "tasks", label: "Google Tasks" },
  { type: "notes", label: "Notes" },
  { label: "Calendar", disabledReason: "Can't connect yet in this Workspace" },
];

let panelSeq = 0;

function newPanelId(prefix: string, existing: Panel[]): string {
  const taken = new Set(existing.map((panel) => panel.id));
  let id: string;
  do {
    panelSeq += 1;
    id = `${prefix}-${Date.now().toString(36)}-${panelSeq}`;
  } while (taken.has(id));
  return id;
}

function initialKind(type: NewPanelType): PanelKind {
  switch (type) {
    case "tickets":
      return {
        type: "tickets",
        compact: false,
        filter: {
          source: { kind: "spaces", value: [] },
          matchMode: "all",
          conditions: [
            { kind: "assignee", is: "me" },
            { kind: "statusCategory", negate: true, category: "done" },
          ],
          titleRules: [],
          sort: "updated",
        },
      };
    case "tempoToday":
      return { type: "tempoToday" };
    case "tempoWeek":
      return { type: "tempoWeek" };
    case "tasks":
      return { type: "tasks", listId: null };
    case "notes":
      return { type: "notes", text: "" };
  }
}

export function createPanel(type: NewPanelType, existing: Panel[]): Panel {
  const id = newPanelId(type, existing);
  switch (type) {
    case "tickets":
      return {
        id,
        title: "New ticket list",
        accent: "#2b59c3",
        width: "third",
        tall: false,
        rows: 10,
        kind: initialKind(type),
      };
    case "tempoToday":
      return {
        id,
        title: "Today in Tempo",
        accent: "#1d6b57",
        width: "third",
        tall: false,
        rows: 10,
        kind: initialKind(type),
      };
    case "tempoWeek":
      return {
        id,
        title: "Week in Tempo",
        accent: "#1d6b57",
        width: "third",
        tall: false,
        rows: 10,
        kind: initialKind(type),
      };
    case "tasks":
      return {
        id,
        title: "Google Tasks",
        accent: "#1d6b57",
        width: "third",
        tall: false,
        rows: 10,
        kind: initialKind(type),
      };
    case "notes":
      return {
        id,
        title: "Notes",
        accent: "#c48a1c",
        width: "third",
        tall: false,
        rows: 10,
        kind: initialKind(type),
      };
  }
}
