import type { JumpSearchResult, JumpSearchSpace, JumpSearchTicket } from "../bindings";

export type JumpOpenOption = {
  kind: "open";
  id: string;
  key: string;
};

export type JumpTicketOption = {
  kind: "ticket";
  id: string;
  key: string;
  ticket: JumpSearchTicket;
};

export type JumpSpaceOption = {
  kind: "space";
  id: string;
  key: string;
  space: JumpSearchSpace;
};

export type JumpOption = JumpOpenOption | JumpTicketOption | JumpSpaceOption;

export type JumpOptions = {
  /** The uncached exact key row plus ticket results, in display order. */
  tickets: JumpOption[];
  spaces: JumpSpaceOption[];
  /** Every option in keyboard order: tickets first, then Spaces. */
  flat: JumpOption[];
};

const TICKET_KEY = /^([A-Za-z][A-Za-z0-9_]*)-(\d+)$/;
const MAX_TICKETS = 8;

/** The upper-case ticket key when the query is exactly a Jira key, else null. */
export function exactTicketKey(query: string): string | null {
  const match = TICKET_KEY.exec(query.trim());
  if (!match) return null;
  return `${(match[1] ?? "").toUpperCase()}-${match[2] ?? ""}`;
}

/** Stable identity used to keep the active row on the same ticket or Space. */
export function optionIdentity(option: JumpOption): string {
  return option.kind === "space"
    ? `space:${option.key}`
    : `ticket:${option.key.toUpperCase()}`;
}

/**
 * Turns ranked local results and appended remote results into the rows the
 * field shows. Remote tickets already listed are skipped and new ones append
 * after local tickets (still above Spaces). An exact key that is not in either
 * list gets an "Open KEY" row at the top; a remote exact ticket replaces it.
 */
export function buildJumpOptions(
  query: string,
  result: JumpSearchResult,
  remoteTickets: JumpSearchTicket[] = [],
): JumpOptions {
  const exact = exactTicketKey(query);
  const combined: JumpSearchTicket[] = [];
  const seenKeys = new Set<string>();
  const addTicket = (ticket: JumpSearchTicket) => {
    if (combined.length >= MAX_TICKETS) return;
    const key = ticket.key.toUpperCase();
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    combined.push(ticket);
  };
  if (exact && !result.tickets.some((ticket) => ticket.key.toUpperCase() === exact)) {
    const remoteExact = remoteTickets.find(
      (ticket) => ticket.key.toUpperCase() === exact,
    );
    if (remoteExact) addTicket(remoteExact);
  }
  for (const ticket of result.tickets) addTicket(ticket);
  for (const ticket of remoteTickets) addTicket(ticket);

  let nextId = 0;
  const tickets: JumpOption[] = [];
  if (exact && !seenKeys.has(exact)) {
    tickets.push({ kind: "open", id: `jump-opt-${nextId++}`, key: exact });
  }
  for (const ticket of combined) {
    tickets.push({
      kind: "ticket",
      id: `jump-opt-${nextId++}`,
      key: ticket.key,
      ticket,
    });
  }
  const spaces: JumpSpaceOption[] = result.spaces.map((space) => ({
    kind: "space",
    id: `jump-opt-${nextId++}`,
    key: space.key,
    space,
  }));
  return { tickets, spaces, flat: [...tickets, ...spaces] };
}

export type { JumpSearchResult, JumpSearchSpace, JumpSearchTicket };
