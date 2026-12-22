import type { Ticket } from "../../bindings";

export type ActionProps = { ticket: Ticket; onTicket: (t: Ticket) => void };
