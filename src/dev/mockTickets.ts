import {
  getMockTicket,
  putMockTicket,
  registerMockCustomers,
  seedMockCustomFields,
  setMockApproversPicker,
} from "./mockTicketActions";
import { EPIC_TICKET_KEY, mockTicketChildren } from "./mockSpaceTickets";
import {
  events,
  type Attachment,
  type ChangelogEntry,
  type ChangeItem,
  type Comment,
  type Issue,
  type PanelRow,
  type Priority,
  type SpaceSummary,
  type Status,
  type Ticket,
  type UserRef,
} from "../bindings";

const ME: UserRef = {
  accountId: "5b10a2844c20165700ede21g",
  displayName: "Sam Okafor",
  kind: "atlassian",
  email: "sam.okafor@halden.example",
  avatarUrl: null,
};

const COLLEAGUE: UserRef = {
  accountId: "5b10a2844c20165700ede22p",
  displayName: "Priya Nandakumar",
  kind: "atlassian",
  email: null,
  avatarUrl: null,
};

const AISHA: UserRef = {
  accountId: "5b10a2844c20165700ede23q",
  displayName: "Aisha Khan",
  kind: "atlassian",
  email: null,
  avatarUrl: null,
};

const CLIENTS: UserRef[] = [
  "Dami Adeyemi",
  "Noor Haddad",
  "Tomasz Wieczorek",
  "Eleni Papadopoulos",
  "Rafael Quintero",
  "Mei-Ling Chen",
  "Sofia Lindqvist",
  "Kwame Mensah",
].map((displayName, index) => ({
  accountId: `client-${index + 1}`,
  displayName,
  kind: "customer" as const,
  email: null,
  avatarUrl: null,
}));

const OPEN: Status = { id: "1", name: "Open", category: "toDo" };
const PENDING_QA: Status = { id: "8", name: "Pending QA", category: "inProgress" };
const REQUEST_TYPES = [
  "Something's broken",
  "Question about my invoice",
  "Request access",
  "Something else",
];
const PRIORITY_NAMES = ["Medium", "High", "Low", "Highest", "Lowest"];

const WORST_TITLE_250 = (
  "URGENT Halden Logistics pallet scanner rollout blocked by freight vendor manifest " +
  "awaiting depot confirmation and revised delivery window ".repeat(4)
).slice(0, 250);

const MOCK_SITE = "https://halden.atlassian.net";

function relatedKey(key: string): string {
  return key.startsWith("HAL-") ? "BRT-1039" : "HAL-479";
}

const COMMENT_TEXTS: Record<"client" | "team" | "internal", string[]> = {
  client: [
    "Any update on this? The depot team is waiting on a reply.",
    "This is still happening this morning. We had to count the pallets by hand again.",
    "Thanks, that worked for one scanner but the second one is still failing.",
    "Could you confirm whether this affects the other sites too?",
  ],
  team: [
    "Thanks, we are looking into this now and will report back shortly.",
    "We have reproduced the problem and are testing a fix.",
    "Could you restart the scanner and let us know if it syncs?",
    "The fix is deployed. Please confirm once the next batch goes through.",
  ],
  internal: [
    "Note for the team: check the depot code for trailing whitespace first.",
    "Seen this before on Brightwell store IDs. The importer now trims them.",
    "Escalating to the vendor if the config change does not clear it today.",
    "Logs show INVALID_DEPOT on every batch from this site.",
  ],
};

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hashKey(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash;
}

function paragraph(text: string): Record<string, unknown> {
  return { type: "paragraph", content: [{ type: "text", text }] };
}

function doc(content: unknown[]): string {
  return JSON.stringify({ type: "doc", version: 1, content });
}

function priorityFor(name: string): Priority {
  return { id: `priority-${name.toLowerCase()}`, name };
}

function commentDoc(text: string, rich: boolean, key: string): string {
  if (!rich) return doc([paragraph(text)]);
  const other = relatedKey(key);
  return doc([
    {
      type: "paragraph",
      content: [
        { type: "text", text: "Note: " },
        { type: "text", text: "please check", marks: [{ type: "strong" }] },
        { type: "text", text: " the " },
        { type: "text", text: "depot code", marks: [{ type: "code" }] },
        { type: "text", text: ". " },
        {
          type: "text",
          text: "Runbook",
          marks: [
            {
              type: "link",
              attrs: { href: `${MOCK_SITE}/wiki/spaces/SUPPORT/pages/1` },
            },
          ],
        },
        { type: "text", text: " " },
        { type: "inlineCard", attrs: { url: `${MOCK_SITE}/browse/${other}` } },
        { type: "text", text: " " },
        {
          type: "text",
          text: "the related ticket",
          marks: [
            {
              type: "link",
              attrs: { href: `${MOCK_SITE}/browse/${other}?focusedCommentId=1` },
            },
          ],
        },
        { type: "text", text: ` ${text}` },
      ],
    },
  ]);
}

function nestedList(depth: number): Record<string, unknown> {
  let node: Record<string, unknown> = { type: "listItem", content: [paragraph("Deepest item")] };
  for (let level = depth; level >= 1; level -= 1) {
    node = {
      type: "listItem",
      content: [paragraph(`Level ${level}`), { type: "bulletList", content: [node] }],
    };
  }
  return { type: "bulletList", content: [node] };
}

function worstDescription(row: PanelRow): string {
  const headerCells = Array.from({ length: 60 }, (_, column) => ({
    type: "tableHeader",
    content: [paragraph(`Column ${column + 1}`)],
  }));
  const dataCells = Array.from({ length: 60 }, (_, column) => ({
    type: "tableCell",
    content: [paragraph(`R1C${column + 1}`)],
  }));
  const codeLine = ("SELECT " + "x".repeat(1999)).slice(0, 2000);
  return doc([
    { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Worst case ticket" }] },
    {
      type: "paragraph",
      content: [
        { type: "text", text: "Scanner rollout blocked at " },
        { type: "text", text: row.spaceName, marks: [{ type: "em" }] },
        { type: "text", text: ` (${"LONG-TOKEN-".repeat(30)})` },
      ],
    },
    {
      type: "table",
      attrs: { isNumberColumnEnabled: false, layout: "default" },
      content: [
        { type: "tableRow", content: headerCells },
        { type: "tableRow", content: dataCells },
      ],
    },
    {
      type: "codeBlock",
      attrs: { language: "sql" },
      content: [{ type: "text", text: codeLine }],
    },
    nestedList(20),
    {
      type: "paragraph",
      content: [{ type: "text", text: `Long unbroken run: ${"z".repeat(400)}` }],
    },
  ]);
}

function fileMedia(fileName: string, width?: number, height?: number): Record<string, unknown> {
  const attrs: Record<string, unknown> = {
    id: `media-${fileName}`,
    type: "file",
    fileName,
    alt: fileName,
  };
  if (width !== undefined) attrs.width = width;
  if (height !== undefined) attrs.height = height;
  return { type: "media", attrs };
}

function mediaSingleNode(
  media: Record<string, unknown>,
  attrs: Record<string, unknown> = { layout: "center" },
): Record<string, unknown> {
  return { type: "mediaSingle", attrs, content: [media] };
}

function extraDescriptionMedia(key: string): Record<string, unknown>[] {
  if (key === "HAL-100") {
    return [mediaSingleNode(fileMedia("depot-scan.png", 720, 420))];
  }
  if (key === "BRT-101") {
    return [mediaSingleNode(fileMedia("invoice-footer.pdf"))];
  }
  if (key === "MFC-102") {
    return [mediaSingleNode(fileMedia("refund-flow.png", 480, 300), { layout: "center", width: 60 })];
  }
  return [];
}

function normalDescription(row: PanelRow, key: string): string {
  const prefix = key.split("-")[0] ?? "HAL";
  const other = relatedKey(key);
  const softwareUrl = `${MOCK_SITE}/jira/software/projects/${prefix}/issues/${other}`;
  return doc([
    { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "What's happening" }] },
    {
      type: "paragraph",
      content: [
        { type: "text", text: "We are seeing " },
        { type: "text", text: "intermittent sync failures", marks: [{ type: "strong" }] },
        { type: "text", text: " on " },
        { type: "text", text: row.spaceName, marks: [{ type: "em" }] },
        { type: "text", text: " for " },
        { type: "mention", attrs: { text: "@Sam Okafor", id: ME.accountId } },
        { type: "text", text: " " },
        { type: "inlineCard", attrs: { url: `${MOCK_SITE}/browse/${key}` } },
      ],
    },
    {
      type: "paragraph",
      content: [
        { type: "text", text: "Related: " },
        { type: "inlineCard", attrs: { url: `${MOCK_SITE}/browse/${other}?focusedCommentId=12` } },
        { type: "text", text: " " },
        {
          type: "text",
          text: softwareUrl,
          marks: [{ type: "link", attrs: { href: softwareUrl } }],
        },
        {
          type: "blockCard",
          attrs: {
            url: `${MOCK_SITE}/jira/servicedesk/projects/${prefix}/queues/custom/1/${other}`,
          },
        },
      ],
    },
    {
      type: "paragraph",
      content: [
        { type: "text", text: "See " },
        {
          type: "text",
          text: "the related ticket",
          marks: [
            {
              type: "link",
              attrs: { href: `${MOCK_SITE}/servicedesk/customer/portal/2/${other}` },
            },
          ],
        },
        { type: "text", text: " or " },
        {
          type: "text",
          text: "the board view",
          marks: [
            {
              type: "link",
              attrs: {
                href: `${MOCK_SITE}/jira/software/projects/${prefix}/boards/1?selectedIssue=${key}`,
              },
            },
          ],
        },
        { type: "text", text: " and " },
        {
          type: "text",
          text: "another site",
          marks: [
            {
              type: "link",
              attrs: { href: `https://other-example.atlassian.net/browse/${other}` },
            },
          ],
        },
      ],
    },
    {
      type: "paragraph",
      content: [
        { type: "text", text: "Runbook: " },
        { type: "text", text: "SyncWorker.push", marks: [{ type: "code" }] },
        { type: "text", text: " retries after an error. " },
        {
          type: "text",
          text: "Open the runbook",
          marks: [
            {
              type: "link",
              attrs: { href: `${MOCK_SITE}/wiki/spaces/SUPPORT/pages/1` },
            },
          ],
        },
      ],
    },
    {
      type: "bulletList",
      content: [
        { type: "listItem", content: [paragraph("Depot code has a trailing space")] },
        { type: "listItem", content: [paragraph("Batch upload rejects with INVALID_DEPOT")] },
      ],
    },
    {
      type: "orderedList",
      content: [
        { type: "listItem", content: [paragraph("Restart the depot scanner")] },
        { type: "listItem", content: [paragraph("Upload the next batch and confirm")] },
      ],
    },
    {
      type: "codeBlock",
      attrs: { language: "text" },
      content: [
        {
          type: "text",
          text: "2026-12-17T16:41:07Z ERROR SyncWorker batch rejected\nINVALID_DEPOT_CODE_LEEDS_0042",
        },
      ],
    },
    {
      type: "blockquote",
      content: [paragraph("On Tue 16 Dec, John Ahern wrote: Got the logs, thanks Mark.")],
    },
    { type: "rule" },
    {
      type: "panel",
      attrs: { panelType: "info" },
      content: [paragraph("Workaround: restart the depot scanner.")],
    },
    {
      type: "table",
      attrs: { isNumberColumnEnabled: false, layout: "default" },
      content: [
        {
          type: "tableRow",
          content: [
            {
              type: "tableHeader",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "Depot", marks: [{ type: "strong" }] }],
                },
              ],
            },
            {
              type: "tableHeader",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "Status", marks: [{ type: "strong" }] }],
                },
              ],
            },
          ],
        },
        {
          type: "tableRow",
          content: [
            { type: "tableCell", content: [paragraph("Leeds")] },
            {
              type: "tableCell",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "status", attrs: { text: "Blocked", colour: "red" } }],
                },
              ],
            },
          ],
        },
      ],
    },
    {
      type: "paragraph",
      content: [
        { type: "text", text: "Reported " },
        { type: "date", attrs: { timestamp: row.created } },
        { type: "text", text: " " },
        { type: "emoji", attrs: { text: "🙂", shortName: ":slightly_smiling_face:" } },
        { type: "text", text: " " },
        { type: "blockCard", attrs: { url: `${MOCK_SITE}/browse/${key}` } },
      ],
    },
    ...extraDescriptionMedia(key),
    {
      type: "mediaSingle",
      attrs: { layout: "center" },
      content: [{ type: "media", attrs: { id: "media-1", type: "file", fileName: "scanner-log.txt" } }],
    },
    {
      type: "expand",
      attrs: { title: "More detail" },
      content: [paragraph("Full logs are attached to the ticket.")],
    },
  ]);
}

function synthRow(key: string, spaces: SpaceSummary[], now: number): PanelRow {
  const prefix = key.split("-")[0] ?? "HAL";
  const summary = spaces.find((item) => item.space.key === prefix) ?? spaces[0];
  const spaceKey = summary?.space.key ?? "HAL";
  const colour = summary?.colour ?? "#6b7480";
  const spaceName = summary?.space.name ?? spaceKey;
  return {
    id: `issue-${key.toLowerCase()}`,
    key,
    summary: `Support request ${key}`,
    spaceKey,
    spaceName,
    colour,
    status: OPEN,
    assignee: null,
    reporter: CLIENTS[0] ?? null,
    lastReply: null,
    created: now - 2 * 86_400_000,
    updated: now - 3_600_000,
    prioritised: false,
  };
}

function commentTime(created: number, updated: number, index: number, total: number): number {
  const span = Math.max(0, updated - created);
  if (span === 0) return created + index * 60_000;
  return Math.round(created + (span * (index + 1)) / (total + 1));
}

function buildComments(
  row: PanelRow,
  issueId: string,
  worst: boolean,
  key: string,
  isServiceDesk: boolean,
): Comment[] {
  // HAL-12 is the mock's ticket with no comments, for the empty activity state.
  if (key === "HAL-12") return [];
  const total = worst ? 200 : 4 + (hashKey(row.key) % 7);
  // Software projects have no internal notes; every comment is public.
  const kinds = isServiceDesk
    ? (["client", "team", "internal", "client", "team", "internal", "team", "client"] as const)
    : (["client", "team", "client", "team", "team", "client", "team", "client"] as const);
  const comments: Comment[] = [];
  const reporter = row.reporter ?? CLIENTS[0] ?? ME;
  for (let index = 0; index < total; index += 1) {
    const kind = kinds[index % kinds.length] ?? "team";
    let author: UserRef;
    if (kind === "client") author = reporter;
    else if (kind === "internal") author = COLLEAGUE;
    else author = index % 3 === 0 ? ME : index % 3 === 1 ? COLLEAGUE : AISHA;
    let text: string;
    if (worst && index === 0) {
      text = ("Long comment: " + "x".repeat(20_000)).slice(0, 20_000);
    } else {
      const pool = COMMENT_TEXTS[kind];
      text = pool[index % pool.length] ?? "Update";
    }
    const created = commentTime(row.created, row.updated, index, total);
    let bodyAdf = worst && index === 0 ? doc([paragraph(text)]) : commentDoc(text, !worst && index === 1, row.key);
    if (!worst && key === "BRT-101" && index === 1) {
      bodyAdf = doc([
        paragraph(text),
        {
          type: "mediaGroup",
          content: [
            fileMedia("before-fix.png", 480, 300),
            fileMedia("after-fix.png", 480, 300),
          ],
        },
      ]);
    } else if (!worst && key === "BRT-101" && index === 2) {
      bodyAdf = doc([
        paragraph(text),
        mediaSingleNode(fileMedia("missing-photo.png", 640, 400)),
        // Like an image a customer attached by email: no size in the comment.
        mediaSingleNode(fileMedia("customer-photo.png")),
      ]);
    } else if (!worst && key === "MFC-102" && index === 1) {
      bodyAdf = doc([
        paragraph(text),
        mediaSingleNode(fileMedia("refund-flow.png", 480, 300), { layout: "center", width: 60 }),
      ]);
    } else if (!worst && key === "BRT-101" && index === 3) {
      // Display data for code highlighting: Jira codeBlock attrs.language uses
      // Prism ids. https://developer.atlassian.com/cloud/jira/platform/apis/document/nodes/codeBlock/
      bodyAdf = doc([
        paragraph(text),
        {
          type: "codeBlock",
          attrs: { language: "python" },
          content: [
            {
              type: "text",
              text: "def retry_batch(batch, attempts=3):\n    # backoff between depot uploads\n    for attempt in range(attempts):\n        if upload(batch):\n            return True\n    return False",
            },
          ],
        },
        {
          type: "codeBlock",
          attrs: { language: "typescript" },
          content: [
            {
              type: "text",
              text: "const MAX_BATCH = 250;\nexport function canUpload(size: number): boolean {\n  return size > 0 && size <= MAX_BATCH;\n}",
            },
          ],
        },
      ]);
    }
    comments.push({
      id: `comment-${row.key}-${index + 1}`,
      issueId,
      author,
      bodyAdf,
      bodyText: text,
      public: kind !== "internal",
      created,
      updated: created,
    });
  }
  return comments;
}

function normalChangelog(
  row: PanelRow,
  issueId: string,
  priorityName: string,
  worst: boolean,
): ChangelogEntry[] {
  const statusName = row.status.name;
  const assigneeName = row.assignee?.displayName ?? null;
  if (worst) {
    const entries: ChangelogEntry[] = [];
    for (let index = 0; index < 50; index += 1) {
      const field = ["status", "assignee", "priority", "labels"][index % 4] ?? "labels";
      let item: ChangeItem;
      if (field === "status") {
        item = { field, from: "Open", to: index % 2 === 0 ? statusName : "In progress" };
      } else if (field === "assignee") {
        item = {
          field,
          from: index % 3 === 0 ? assigneeName : COLLEAGUE.displayName,
          to: index % 3 === 0 ? COLLEAGUE.displayName : index % 3 === 1 ? "Sam Okafor" : null,
        };
      } else if (field === "priority") {
        item = { field, from: "Medium", to: index % 2 === 0 ? "High" : "Low" };
      } else {
        item = { field, from: "support", to: index % 2 === 0 ? "escalation" : "vendor-watch" };
      }
      entries.push({
        id: `changelog-${row.key}-${index + 1}`,
        issueId,
        author: index % 3 === 0 ? COLLEAGUE : index % 3 === 1 ? AISHA : ME,
        created: commentTime(row.created, row.updated, index, 50),
        items: [item],
      });
    }
    return entries;
  }

  const span = Math.max(0, row.updated - row.created);
  const at = (fraction: number) => Math.round(row.created + span * fraction);
  const entries: ChangelogEntry[] = [
    {
      id: `changelog-${row.key}-1`,
      issueId,
      author: COLLEAGUE,
      created: at(0.15),
      items: [{ field: "labels", from: "support", to: "escalation" }],
    },
    {
      id: `changelog-${row.key}-2`,
      issueId,
      author: COLLEAGUE,
      created: at(0.3),
      items: [
        {
          field: "priority",
          from: priorityName === "Medium" ? "High" : "Medium",
          to: priorityName,
        },
      ],
    },
    {
      id: `changelog-${row.key}-3`,
      issueId,
      author: AISHA,
      created: at(0.45),
      items: [
        {
          field: "assignee",
          from: assigneeName ? null : COLLEAGUE.displayName,
          to: assigneeName,
        },
      ],
    },
    {
      id: `changelog-${row.key}-4`,
      issueId,
      author: COLLEAGUE,
      created: at(0.6),
      items: [
        {
          field: "status",
          from: statusName === "Open" ? "In progress" : "Open",
          to: statusName,
        },
      ],
    },
  ];
  return entries;
}

export type MockTicketOptions = {
  worst: boolean;
  spaces: SpaceSummary[];
  rowFor: (key: string) => PanelRow | undefined;
  /** `?approvers=picker`: Approvers is the multi-user picker customfield_11300. */
  approversPicker?: boolean;
};

export type MockTicketHandler = (
  cmd: string,
  payload: Record<string, unknown>,
) => unknown | Promise<unknown>;

export function createMockTickets(options: MockTicketOptions): MockTicketHandler {
  registerMockCustomers(CLIENTS);
  const { worst, spaces, rowFor, approversPicker = false } = options;
  setMockApproversPicker(approversPicker);

  function build(key: string): Ticket {
    const row =
      rowFor(key) ??
      synthRow(key, spaces, Date.now());
    const isWorst = worst && key === "HAL-100";
    const isEpic = key === EPIC_TICKET_KEY;
    const hash = hashKey(key);
    const summary = isWorst ? WORST_TITLE_250 : row.summary;
    const priorityName =
      PRIORITY_NAMES[(hash + row.spaceKey.length) % PRIORITY_NAMES.length] ?? "Medium";
    const labels = hash % 2 === 0 ? ["support", "escalation"] : ["support", "scanner"];
    const issueId = `issue-${key.toLowerCase()}`;
    const space =
      spaces.find((item) => item.space.key === row.spaceKey) ??
      spaces.find((item) => item.space.key === key.split("-")[0]) ??
      null;
    const reporter = row.reporter ?? CLIENTS[hash % CLIENTS.length] ?? CLIENTS[0] ?? ME;
    const isServiceDesk = space?.space.serviceDeskId != null;
    const richSidebar = key === "HAL-482" || key === "HAL-100";
    const isPendingQa = key === "HAL-100";
    const issue: Issue = {
      id: issueId,
      key,
      spaceKey: row.spaceKey,
      summary,
      // HAL-100 is the rich-sidebar ticket in review with approvers.
      status: isPendingQa ? PENDING_QA : row.status,
      priority: priorityFor(priorityName),
      assignee: row.assignee ?? null,
      reporter,
      requestType: isServiceDesk
        ? (REQUEST_TYPES[hash % REQUEST_TYPES.length] ?? REQUEST_TYPES[0])
        : null,
      issueType: isEpic
        ? { name: "Epic", hierarchyLevel: 1 }
        : { name: "Service Request", hierarchyLevel: 0 },
      labels,
      resolution: null,
      components: richSidebar ? [{ id: "10102", name: "Dispatch App" }] : [],
      fixVersions: richSidebar ? [{ id: "20102", name: "2027.01" }] : [],
      dueDate: richSidebar ? "2027-01-15" : null,
      requestParticipants: richSidebar
        ? [ME, CLIENTS[0] ?? ME].filter((user): user is UserRef => user !== undefined)
        : [],
      approvers: isPendingQa
        ? approversPicker
          ? [COLLEAGUE]
          : [COLLEAGUE, AISHA]
        : [],
      organizations: richSidebar ? ["Halden Logistics"] : [],
      descriptionAdf: isWorst ? worstDescription(row) : normalDescription(row, key),
      created: row.created,
      updated: row.updated,
    };
    const comments = buildComments(row, issueId, isWorst, key, isServiceDesk);
    const attachments: Attachment[] = [];
    if (!isWorst && key === "HAL-100") {
      const created = comments[1]?.created ?? row.created;
      attachments.push(
        {
          id: "91001",
          filename: "depot-scan.png",
          mimeType: "image/png",
          size: 184 * 1024,
          created: row.created,
        },
        {
          id: "92001",
          filename: "scanner-log.txt",
          mimeType: "text/plain",
          size: 4_302,
          created,
        },
      );
    } else if (!isWorst && key === "BRT-101") {
      const commentAt = comments[1]?.created ?? row.created;
      attachments.push(
        {
          id: "92002",
          filename: "invoice-footer.pdf",
          mimeType: "application/pdf",
          size: 86 * 1024,
          created: row.created,
        },
        {
          id: "91003",
          filename: "before-fix.png",
          mimeType: "image/png",
          size: 96 * 1024,
          created: commentAt,
        },
        {
          id: "91004",
          filename: "after-fix.png",
          mimeType: "image/png",
          size: 104 * 1024,
          created: commentAt,
        },
        {
          id: "91007",
          filename: "customer-photo.png",
          mimeType: "image/png",
          size: 140 * 1024,
          created: comments[2]?.created ?? commentAt,
        },
      );
    } else if (!isWorst && key === "MFC-102") {
      const later = comments[1]?.created ?? row.updated;
      attachments.push(
        {
          id: "91005",
          filename: "refund-flow.png",
          mimeType: "image/png",
          size: 72 * 1024,
          created: row.created,
        },
        {
          id: "91006",
          filename: "refund-flow.png",
          mimeType: "image/png",
          size: 88 * 1024,
          created: later,
        },
      );
    }
    const changelog = normalChangelog(row, issueId, priorityName, isWorst);
    if (approversPicker && isPendingQa) {
      changelog.push({
        id: `changelog-${row.key}-approvers`,
        issueId,
        author: COLLEAGUE,
        created: Math.max(row.created, row.updated - 30 * 60_000),
        items: [{ field: "Approvers", from: null, to: COLLEAGUE.displayName }],
      });
    }
    return {
      issue,
      space: space ? copy(space) : null,
      comments,
      changelog,
      attachments,
      isRequest: isServiceDesk,
      fetchedAt: Date.now(),
      url: `https://halden.atlassian.net/browse/${key}`,
      customFields: richSidebar ? seedMockCustomFields(isWorst, row.updated) : [],
    };
  }

  // Shared with the mock write handlers, so a reply or status change made
  // in the preview shows up when the ticket reloads.
  function getTicket(key: string): Ticket {
    const shared = getMockTicket(key);
    if (shared) return shared;
    const ticket = build(key);
    putMockTicket(ticket);
    return ticket;
  }

  // Like the real cache: until a ticket's first full fetch in this session it
  // has no fetch time and no attachments (only the single-issue fetch lists them).
  const fetchedKeys = new Set<string>();

  return async (cmd, payload) => {
    const key = typeof payload.key === "string" ? payload.key : "";
    switch (cmd) {
      case "ticket": {
        if (!key) return null;
        const cached = copy(getTicket(key));
        if (fetchedKeys.has(key)) return cached;
        return { ...cached, fetchedAt: null, attachments: [] };
      }
      case "refresh_ticket": {
        if (!key) return null;
        await delay(600);
        const existing = getTicket(key);
        const fresh: Ticket = { ...existing, fetchedAt: Date.now() };
        fetchedKeys.add(key);
        putMockTicket(fresh);
        void events.cacheChanged
          .emit({ keys: [key], queries: [], spaces: false })
          .catch(() => {});
        return copy(fresh);
      }
      case "ticket_children":
        return mockTicketChildren(payload, spaces);
      case "open_in_jira":
        console.info(`open in Jira: ${key}`);
        return null;
      case "open_external": {
        const url = typeof payload.url === "string" ? payload.url : "";
        console.info(`open external: ${url}`);
        return null;
      }
      default:
        return null;
    }
  };
}
