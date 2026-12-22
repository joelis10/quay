import type { SidebarItem, SidebarSection } from "../shell/sidebarModel";

const hiddenSpaces: SidebarItem[] = [
  { id: "sp-cal", label: "Calder & Pike", colour: "#c2410c", meta: 3, hidden: true },
  { id: "sp-net", label: "Nettlebed Health", colour: "#0f7c86", meta: 11, hidden: true },
  { id: "sp-por", label: "Porthleven Marine", colour: "#4b4fbf", meta: 2, hidden: true },
  { id: "sp-ash", label: "Ashcombe Retail", colour: "#8a6d3b", meta: 6, hidden: true },
  { id: "sp-tar", label: "Tarnfield Energy", colour: "#1d6b57", meta: 14, hidden: true },
  { id: "sp-wex", label: "Wexley Media", colour: "#7a3f8f", meta: 1, hidden: true },
];

export const defaultSidebar: SidebarSection[] = [
  {
    id: "dashboards",
    title: "Dashboards",
    items: [
      { id: "dash-support", label: "Support desk", icon: "grid" },
      { id: "dash-sprint", label: "Platform sprint", icon: "grid" },
      { id: "dash-week", label: "My week", icon: "grid" },
    ],
  },
  {
    id: "spaces",
    title: "Spaces",
    items: [
      { id: "sp-hal", label: "Halden Logistics", colour: "#e4572e", meta: 12 },
      { id: "sp-brt", label: "Brightwell Foods", colour: "#2e7dbd", meta: 7 },
      { id: "sp-oka", label: "Okapi Studio", colour: "#5f8a2a", meta: 4 },
      { id: "sp-mfc", label: "Marlow & Finch", colour: "#b23a6f", meta: 9 },
      ...hiddenSpaces.map((item) => ({ ...item })),
    ],
  },
  {
    id: "filters",
    title: "Filters",
    items: [
      { id: "f-replied", label: "Client replied", icon: "filter", meta: 8 },
      { id: "f-waiting", label: "Waiting on me", icon: "filter", meta: 5 },
      { id: "f-unassigned", label: "Unassigned this week", icon: "filter", meta: 4 },
    ],
  },
  {
    id: "time",
    title: "Time",
    items: [{ id: "tempo", label: "Timesheet", icon: "clock", meta: "5h 45m" }],
  },
];

const EXTRA_PREFIXES = [
  "Aldergate",
  "Bramfield",
  "Cobblewell",
  "Dunmore",
  "Eastvale",
  "Fenwick",
  "Greyfriars",
  "Holloway",
];
const EXTRA_SUFFIXES = ["Retail", "Health", "Logistics", "Media"];
const EXTRA_COLOURS = [
  "#d39012",
  "#2b59c3",
  "#b8325a",
  "#6b4b3e",
  "#4a525b",
  "#1f2a37",
  "#2e7dbd",
  "#5f8a2a",
];

function extraHiddenSpaces(count: number): SidebarItem[] {
  return Array.from({ length: count }, (_, index) => {
    const prefix = EXTRA_PREFIXES[index % EXTRA_PREFIXES.length] ?? "Spare";
    const suffix = EXTRA_SUFFIXES[Math.floor(index / EXTRA_PREFIXES.length) % EXTRA_SUFFIXES.length] ?? "Team";
    return {
      id: `sp-extra-${index + 1}`,
      label: `${prefix} ${suffix}`,
      colour: EXTRA_COLOURS[index % EXTRA_COLOURS.length] ?? "#4a525b",
      meta: index + 1,
      hidden: true,
    };
  });
}

export const worstSidebar: SidebarSection[] = [
  {
    id: "dashboards",
    title: "Dashboards",
    items: [
      { id: "dash-support", label: "Support desk", icon: "grid" },
      {
        id: "dash-sprint",
        label: "Platform sprint 47: payments, onboarding and the scanner rollout",
        icon: "grid",
      },
      { id: "dash-week", label: "My week", icon: "grid" },
    ],
  },
  {
    id: "spaces",
    title: "Spaces",
    items: [
      { id: "sp-hal", label: "Halden Logistics", colour: "#e4572e", meta: 12 },
      {
        id: "sp-brt",
        label: "Brightwell Foods International Holdings (EMEA) Limited",
        colour: "#2e7dbd",
        meta: 1284,
      },
      { id: "sp-oka", label: "Okapi Studio", colour: "#5f8a2a", meta: 4 },
      { id: "sp-mfc", label: "Marlow & Finch", colour: "#b23a6f", meta: 9 },
      ...hiddenSpaces.map((item) => ({ ...item })),
      ...extraHiddenSpaces(32),
    ],
  },
  {
    id: "filters",
    title: "Filters",
    items: [
      { id: "f-replied", label: "Client replied", icon: "filter", meta: 1000 },
      {
        id: "f-waiting",
        label: "Waiting on me, excluding automated and internal tickets",
        icon: "filter",
        meta: 5,
      },
      { id: "f-unassigned", label: "Unassigned this week", icon: "filter", meta: 4 },
    ],
  },
  {
    id: "time",
    title: "Time",
    items: [{ id: "tempo", label: "Timesheet", icon: "clock", meta: "11h 05m" }],
  },
];
