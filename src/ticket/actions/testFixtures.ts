import type { Priority, Status, Ticket, UserRef } from "../../bindings";

export const ME_ID = "acct-me";

export const ME: UserRef = {
  accountId: ME_ID,
  displayName: "Sam Okafor",
  kind: "atlassian",
  email: "sam.okafor@example.test",
  avatarUrl: null,
};

export const PRIYA: UserRef = {
  accountId: "acct-priya",
  displayName: "Priya Nandakumar",
  kind: "atlassian",
  email: "priya.nandakumar@example.test",
  avatarUrl: null,
};

export const AISHA: UserRef = {
  accountId: "acct-aisha",
  displayName: "Aisha Khan",
  kind: "atlassian",
  email: "aisha.khan@example.test",
  avatarUrl: null,
};

export const STATUS_OPEN: Status = { id: "s-open", name: "Open", category: "toDo" };
export const STATUS_PROGRESS: Status = {
  id: "s-progress",
  name: "In progress",
  category: "inProgress",
};
export const STATUS_RESOLVED: Status = { id: "s-resolved", name: "Resolved", category: "done" };

export const PRIORITY_HIGH: Priority = { id: "p-high", name: "High" };
export const PRIORITY_LOW: Priority = { id: "p-low", name: "Low" };

type TicketOptions = {
  key?: string;
  isRequest?: boolean;
  status?: Status;
  priority?: Priority | null;
  assignee?: UserRef | null;
};

export function makeTicket(options: TicketOptions = {}): Ticket {
  const key = options.key ?? "HAL-482";
  return {
    issue: {
      id: "10001",
      key,
      spaceKey: "HAL",
      summary: "Pallet scanner sync failing at Leeds depot",
      status: options.status ?? STATUS_OPEN,
      priority: options.priority === undefined ? PRIORITY_HIGH : options.priority,
      assignee: options.assignee === undefined ? ME : options.assignee,
      reporter: PRIYA,
      requestType: options.isRequest === false ? null : "Something's broken",
      labels: [],
      resolution: null,
      components: [],
      fixVersions: [],
      dueDate: null,
      requestParticipants: [],
      approvers: [],
      organizations: [],
      descriptionAdf: null,
      created: 1_700_000_000_000,
      updated: 1_700_000_100_000,
    },
    space: null,
    comments: [],
    changelog: [],
    attachments: [],
    isRequest: options.isRequest ?? true,
    fetchedAt: 1_700_000_100_000,
    customFields: [],
    url: `https://halden.example/browse/${key}`,
  };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

export async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
}
