import type {
  JumpSearchResult,
  JumpSearchSpace,
  JumpSearchTicket,
  SpaceSummary,
  Status,
} from "../bindings";

/** Mirrors the Rust store's jump search for the browser preview. */

type Seed = {
  key: string;
  summary: string;
  status?: Status;
  spaceKey?: string;
  updated?: number;
};

const OPEN: Status = { id: "1", name: "Open", category: "toDo" };
const IN_PROGRESS: Status = { id: "2", name: "In progress", category: "inProgress" };
const WAITING: Status = { id: "3", name: "Waiting for client", category: "inProgress" };

// Titles that overlap with Space names (Halden and Brightwell) so the preview
// shows title matches below key matches and tickets before Spaces.
const EXTRA_TICKETS: Seed[] = [
  { key: "BRT-1044", summary: "Halden account weekly stock sync" },
  { key: "MFC-220", summary: "Halden refund export missing rows" },
  { key: "OKA-75", summary: "Halden portal access review" },
  { key: "INT-13", summary: "Halden onboarding checklist" },
  { key: "BRT-1045", summary: "URGENT Brightwell Halden migration checklist" },
];

function normaliseQuery(raw: string): string {
  return raw.replace(/\0/g, " ").trim().toLowerCase();
}

function isBareNumber(query: string): boolean {
  return query.length > 0 && /^[0-9]+$/.test(query);
}

function keyNumber(key: string): string {
  const dash = key.lastIndexOf("-");
  return dash >= 0 ? key.slice(dash + 1) : "";
}

function ticketBucket(
  query: string,
  terms: string[],
  ticket: JumpSearchTicket,
  bareAllowed: boolean,
): number | null {
  const key = ticket.key.toLowerCase();
  const bareMatch = isBareNumber(query) && keyNumber(key) === query;
  if (key === query || (bareMatch && bareAllowed)) return 0;
  if (key.startsWith(query)) return 1;
  const summary = ticket.summary.toLowerCase();
  if (terms.every((term) => summary.includes(term))) return 2;
  return null;
}

function spaceBucket(query: string, terms: string[], space: JumpSearchSpace): number | null {
  const key = space.key.toLowerCase();
  if (key === query) return 0;
  if (key.startsWith(query)) return 1;
  const name = space.name.toLowerCase();
  if (name.startsWith(query)) return 2;
  if (terms.every((term) => name.includes(term))) return 3;
  return null;
}

export type MockJumpSeed = Seed;

function mergeSeeds(groups: MockJumpSeed[][]): MockJumpSeed[] {
  const seen = new Set<string>();
  const out: MockJumpSeed[] = [];
  for (const group of groups) {
    for (const seed of group) {
      const key = seed.key.toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...seed, key });
    }
  }
  return out;
}

function buildJumpTickets(
  seeds: MockJumpSeed[],
  spaces: SpaceSummary[],
): (JumpSearchTicket & { updated: number })[] {
  const now = 1_700_000_000_000;
  return seeds.map((seed, index) => {
    const key = seed.key.toUpperCase();
    const spaceKey = seed.spaceKey ?? key.split("-")[0] ?? "";
    const space = spaces.find((item) => item.space.key === spaceKey);
    const status =
      seed.status ??
      (key === "HAL-482" || key === "HAL-100"
        ? IN_PROGRESS
        : key === "MFC-219" || key === "BRT-1043"
          ? WAITING
          : index % 4 === 0
            ? IN_PROGRESS
            : OPEN);
    return {
      key,
      summary: seed.summary,
      status,
      spaceColour: space?.colour ?? "#6b7480",
      updated: seed.updated ?? now - index * 60_000,
    };
  });
}

export function mockSearchJump(
  payload: Record<string, unknown>,
  spaces: SpaceSummary[],
  cachedTickets: MockJumpSeed[],
  seenTickets: MockJumpSeed[] = [],
): JumpSearchResult {
  const query = normaliseQuery(typeof payload.query === "string" ? payload.query : "");
  const limit = Math.min(
    50,
    Math.max(1, typeof payload.limit === "number" ? Math.trunc(payload.limit) : 8),
  );
  const spaceLimit = Math.min(
    20,
    Math.max(0, typeof payload.spaceLimit === "number" ? Math.trunc(payload.spaceLimit) : 4),
  );
  const currentSpace =
    typeof payload.currentSpace === "string" && payload.currentSpace.trim()
      ? payload.currentSpace.trim()
      : null;
  if (!query) return { tickets: [], spaces: [] };

  const terms = query.split(/\s+/).filter(Boolean);
  const seeds = mergeSeeds([cachedTickets, EXTRA_TICKETS, seenTickets]);
  const tickets = buildJumpTickets(seeds, spaces);

  const bareTotal = tickets.filter((ticket) => keyNumber(ticket.key.toLowerCase()) === query).length;
  const rankedTickets = tickets
    .map((ticket) => {
      const bareAllowed =
        bareTotal === 1 ||
        (currentSpace !== null &&
          (ticket.key.split("-")[0] ?? "").toLowerCase() === currentSpace.toLowerCase());
      const bucket = ticketBucket(query, terms, ticket, bareAllowed);
      return bucket === null ? null : { ticket, bucket };
    })
    .filter((entry): entry is { ticket: JumpSearchTicket & { updated: number }; bucket: number } => entry !== null)
    .sort(
      (a, b) =>
        a.bucket - b.bucket ||
        b.ticket.updated - a.ticket.updated ||
        a.ticket.key.localeCompare(b.ticket.key),
    )
    .slice(0, limit)
    .map(({ ticket }): JumpSearchTicket => ({
      key: ticket.key,
      summary: ticket.summary,
      status: ticket.status,
      spaceColour: ticket.spaceColour,
    }));

  const jumpSpaces: JumpSearchSpace[] = spaces.map((summary) => ({
    key: summary.space.key,
    name: summary.space.name,
    colour: summary.colour,
  }));
  const rankedSpaces = jumpSpaces
    .map((space) => {
      const bucket = spaceBucket(query, terms, space);
      return bucket === null ? null : { space, bucket };
    })
    .filter((entry): entry is { space: JumpSearchSpace; bucket: number } => entry !== null)
    .sort(
      (a, b) =>
        a.bucket - b.bucket ||
        a.space.name.toLowerCase().localeCompare(b.space.name.toLowerCase()) ||
        a.space.key.localeCompare(b.space.key),
    )
    .slice(0, spaceLimit)
    .map((entry) => entry.space);

  return { tickets: rankedTickets, spaces: rankedSpaces };
}

function publicTicket(ticket: JumpSearchTicket & { updated: number }): JumpSearchTicket {
  return {
    key: ticket.key,
    summary: ticket.summary,
    status: ticket.status,
    spaceColour: ticket.spaceColour,
  };
}

/**
 * Browser mock for the read-only remote Jira search: key-like queries use an
 * exact key lookup (unknown keys are no result, matching the command wrapper),
 * other queries match every summary word prefix, newest updated first.
 */
export function mockSearchJumpRemote(
  payload: Record<string, unknown>,
  spaces: SpaceSummary[],
  cachedTickets: MockJumpSeed[],
  allSpaceTickets: MockJumpSeed[],
): JumpSearchTicket[] {
  const query = normaliseQuery(typeof payload.query === "string" ? payload.query : "");
  if (!query) return [];
  const limit = Math.min(
    8,
    Math.max(1, typeof payload.limit === "number" ? Math.trunc(payload.limit) : 8),
  );
  const seeds = mergeSeeds([cachedTickets, EXTRA_TICKETS, allSpaceTickets]);
  const tickets = buildJumpTickets(seeds, spaces);
  const exact = /^([a-z][a-z0-9_]*)-([0-9]+)$/.exec(query);
  if (exact) {
    const key = `${(exact[1] ?? "").toUpperCase()}-${exact[2] ?? ""}`;
    const hit = tickets.find((ticket) => ticket.key.toUpperCase() === key);
    return hit ? [publicTicket(hit)] : [];
  }
  const terms = query.split(/\s+/).filter(Boolean);
  return tickets
    .filter((ticket) => {
      const summary = ticket.summary.toLowerCase();
      return terms.every((term) => summary.includes(term));
    })
    .sort((a, b) => b.updated - a.updated || a.key.localeCompare(b.key))
    .slice(0, limit)
    .map(publicTicket);
}
