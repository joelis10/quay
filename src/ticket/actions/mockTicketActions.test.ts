import { afterEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type {
  ImageCommentResult,
  Priority,
  Ticket,
  Transition,
  UserRef,
} from "../../bindings";
import { commands } from "../../bindings";
import { installMockBackend } from "../../dev/mockBackend";
import {
  getMockTicket,
  handleTicketCommand,
  putMockTicket,
  setMockApproversPicker,
} from "../../dev/mockTicketActions";
import { mockMediaDataUrl, resetMockMedia } from "../../dev/mockMedia";

function cloneTicket(key: string, sourceKey = "HAL-482"): Ticket {
  const source = getMockTicket(sourceKey);
  if (!source) throw new Error("missing seed ticket");
  const copy = JSON.parse(JSON.stringify(source)) as Ticket;
  copy.issue.key = key;
  copy.url = `https://halden.example/browse/${key}`;
  putMockTicket(copy);
  return copy;
}

afterEach(() => {
  vi.useRealTimers();
  clearMocks();
  resetMockMedia();
  setMockApproversPicker(false);
});

describe("mockTicketActions", () => {
  it("seeds a request and an older service-desk ticket without a request type and shares the map through get and put", () => {
    const request = getMockTicket("HAL-482");
    const plain = getMockTicket("HAL-479");
    expect(request?.isRequest).toBe(true);
    // HAL-479 is in the HAL service-desk Space but has no request type.
    expect(plain?.isRequest).toBe(true);
    expect(plain?.issue.requestType).toBeNull();
    expect(request?.comments.length).toBeGreaterThan(0);
    if (!plain) throw new Error("missing plain seed");
    const changed = JSON.parse(JSON.stringify(plain)) as Ticket;
    changed.issue.summary = "Shared ticket";
    changed.issue.key = "HAL-900";
    putMockTicket(changed);
    const got = getMockTicket("HAL-900");
    expect(got?.issue.summary).toBe("Shared ticket");
    if (got) got.issue.summary = "Mutated copy";
    expect(getMockTicket("HAL-900")?.issue.summary).toBe("Shared ticket");
  });

  it("answers transitions, priorities and filtered assignable users, and ignores unknown commands", async () => {
    const transitions = (await handleTicketCommand("ticket_transitions", {
      key: "HAL-482",
    })) as Transition[];
    expect(transitions.some((transition) => transition.hasScreen)).toBe(true);
    expect(transitions.some((transition) => transition.name.includes("Fail"))).toBe(true);
    const priorities = (await handleTicketCommand("ticket_priorities", {
      key: "HAL-482",
    })) as Priority[];
    expect(priorities.map((priority) => priority.name)).toContain("High");
    const filtered = (await handleTicketCommand("assignable_users", {
      key: "HAL-482",
      query: "priya",
    })) as UserRef[];
    expect(filtered.map((user) => user.displayName)).toEqual(["Priya Nandakumar"]);
    const all = (await handleTicketCommand("assignable_users", {
      key: "HAL-482",
      query: "",
    })) as UserRef[];
    expect(all.length).toBeGreaterThanOrEqual(2);
    expect(handleTicketCommand("not_a_ticket_command", {})).toBeUndefined();
  });

  it("adds comments with the mock user, respects public on requests and ignores it on plain issues", async () => {
    vi.useFakeTimers();
    const request = cloneTicket("HAL-710");
    const pending = handleTicketCommand("add_comment", {
      key: "HAL-710",
      body: "Internal note",
      public: false,
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    const updated = await pending;
    expect(updated.comments).toHaveLength(request.comments.length + 1);
    const last = updated.comments[updated.comments.length - 1];
    expect(last?.bodyText).toBe("Internal note");
    expect(last?.public).toBe(false);
    expect(last?.author.accountId).toBe("5b10a2844c20165700ede21g");
    expect(getMockTicket("HAL-710")?.comments).toHaveLength(request.comments.length + 1);

    // A ticket in the INT Space, which isn't Service Management.
    const plainSource = cloneTicket("INT-711", "HAL-482");
    plainSource.isRequest = false;
    plainSource.issue.spaceKey = "INT";
    plainSource.issue.requestType = null;
    if (plainSource.space) {
      plainSource.space.space = { ...plainSource.space.space, key: "INT", name: "Internal", serviceDeskId: null };
    }
    putMockTicket(plainSource);
    const before = plainSource.comments.length;
    // Jira would make an internal note public here, so it's refused.
    const refused = handleTicketCommand("add_comment", {
      key: "INT-711",
      body: "Private",
      public: false,
    }) as Promise<Ticket>;
    const refusal = expect(refused).rejects.toEqual({
      kind: "invalid",
      message: "This ticket can't take internal notes. Nothing was sent.",
    });
    await vi.advanceTimersByTimeAsync(500);
    await refusal;
    expect(getMockTicket("INT-711")?.comments).toHaveLength(before);
    const plainPending = handleTicketCommand("add_comment", {
      key: "INT-711",
      body: "Plain comment",
      public: true,
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    const plain = await plainPending;
    const comment = plain.comments[plain.comments.length - 1];
    expect(comment?.public).toBe(true);
    expect(comment?.bodyText).toBe("Plain comment");
  });

  it("transitions with a changelog entry and rejects Fail transitions after the delay", async () => {
    vi.useFakeTimers();
    cloneTicket("HAL-720");
    let settled = false;
    const pending = handleTicketCommand("transition_ticket", {
      key: "HAL-720",
      transitionId: "t-progress",
    }) as Promise<Ticket>;
    void pending.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(499);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const updated = await pending;
    expect(updated.issue.status.name).toBe("In progress");
    const entry = updated.changelog[updated.changelog.length - 1];
    expect(entry?.items).toEqual([
      { field: "Status", from: "Waiting for support", to: "In progress" },
    ]);
    expect(getMockTicket("HAL-720")?.issue.status.name).toBe("In progress");

    const failing = handleTicketCommand("transition_ticket", {
      key: "HAL-720",
      transitionId: "t-fail",
    }) as Promise<Ticket>;
    const rejection = expect(failing).rejects.toEqual({
      kind: "invalid",
      message: "Field Resolution is required",
    });
    await vi.advanceTimersByTimeAsync(500);
    await rejection;
    expect(getMockTicket("HAL-720")?.issue.status.name).toBe("In progress");
  });

  it("assigns and unassigns users and sets priorities, recording changelog entries", async () => {
    vi.useFakeTimers();
    cloneTicket("HAL-730");

    const unassign = handleTicketCommand("assign_ticket", {
      key: "HAL-730",
      accountId: null,
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    const afterUnassign = await unassign;
    expect(afterUnassign.issue.assignee).toBeNull();
    expect(afterUnassign.changelog[afterUnassign.changelog.length - 1]?.items[0]).toEqual({
      field: "Assignee",
      from: "Sam Okafor",
      to: null,
    });

    const assign = handleTicketCommand("assign_ticket", {
      key: "HAL-730",
      accountId: "5b10a2844c20165700ede23q",
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    const afterAssign = await assign;
    expect(afterAssign.issue.assignee?.displayName).toBe("Aisha Khan");

    const priorities = (await handleTicketCommand("ticket_priorities", {
      key: "HAL-730",
    })) as Priority[];
    const low = priorities.find((priority) => priority.name === "Low");
    if (!low) throw new Error("missing Low priority");
    const setPriority = handleTicketCommand("set_ticket_priority", {
      key: "HAL-730",
      priorityId: low.id,
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    const afterPriority = await setPriority;
    expect(afterPriority.issue.priority?.name).toBe("Low");
    expect(afterPriority.changelog[afterPriority.changelog.length - 1]?.items[0]).toEqual({
      field: "Priority",
      from: "High",
      to: "Low",
    });
  });

  it("uploads comment images, substitutes media ids and stores attachments and media for rendering", async () => {
    vi.useFakeTimers();
    const original = cloneTicket("HAL-750");
    const bytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    const adf = {
      type: "doc",
      version: 1,
      content: [
        { type: "paragraph", content: [{ type: "text", text: "See the shot" }] },
        {
          type: "mediaSingle",
          attrs: { layout: "align-start" },
          content: [
            {
              type: "media",
              attrs: {
                type: "file",
                id: "local-image:img-1",
                collection: "",
                alt: "deposit.png",
                width: 64,
                height: 48,
              },
            },
          ],
        },
      ],
    };
    const pending = handleTicketCommand("add_comment_with_images", {
      key: "HAL-750",
      adf: JSON.stringify(adf),
      public: false,
      images: [{ placeholderKey: "img-1", name: "deposit.png", mime: "image/png", bytes }],
    }) as Promise<ImageCommentResult>;
    await vi.advanceTimersByTimeAsync(500);
    const result = await pending;
    expect(result.error).toBeNull();
    expect(result.uploaded).toHaveLength(1);
    const uploaded = result.uploaded[0];
    if (!uploaded) throw new Error("missing upload");
    expect(uploaded.placeholderKey).toBe("img-1");
    expect(uploaded.mediaId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(result.ticket?.comments).toHaveLength(original.comments.length + 1);
    const last = result.ticket?.comments[result.ticket?.comments.length - 1];
    expect(last?.public).toBe(false);
    const body = JSON.parse(last?.bodyAdf ?? "") as {
      content?: { type?: string; content?: { attrs?: Record<string, unknown> }[] }[];
    };
    expect(body.content?.[0]?.type).toBe("paragraph");
    expect(body.content?.[1]?.type).toBe("mediaSingle");
    const media = body.content?.[1]?.content?.[0]?.attrs;
    expect(media?.type).toBe("file");
    expect(media?.id).toBe(uploaded.mediaId);
    expect(media?.collection).toBe("");
    expect(media?.alt).toBe("deposit.png");
    expect(media?.width).toBe(64);
    expect(media?.height).toBe(48);
    const attachment = result.ticket?.attachments.find((item) => item.id === uploaded.attachmentId);
    expect(attachment?.filename).toBe("deposit.png");
    expect(attachment?.mimeType).toBe("image/png");
    expect(mockMediaDataUrl(uploaded.attachmentId)).toBe(
      `data:image/png;base64,iVBORw0KGgo=`,
    );

    // A retry with an already-resolved media id and no new bytes posts without uploading.
    const resolved = JSON.parse(JSON.stringify(adf)) as typeof adf;
    const retryMedia = resolved.content[1] as {
      content: { attrs: Record<string, unknown> }[];
    };
    const retryNode = retryMedia.content[0];
    if (!retryNode) throw new Error("missing retry media node");
    retryNode.attrs = {
      type: "file",
      id: uploaded.mediaId,
      collection: "",
      alt: "deposit.png",
      width: 64,
      height: 48,
    };
    const retry = handleTicketCommand("add_comment_with_images", {
      key: "HAL-750",
      adf: JSON.stringify(resolved),
      public: true,
      images: [],
    }) as Promise<ImageCommentResult>;
    await vi.advanceTimersByTimeAsync(500);
    const retried = await retry;
    expect(retried.error).toBeNull();
    expect(retried.uploaded).toEqual([]);
    expect(retried.ticket?.attachments).toHaveLength(result.ticket?.attachments.length ?? 0);
  });

  it("rejects filenames over 255 UTF-8 bytes", async () => {
    vi.useFakeTimers();
    cloneTicket("HAL-760");
    const bytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    const mediaDoc = (name: string) => ({
      type: "doc",
      version: 1,
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Shot" }] },
        {
          type: "mediaSingle",
          attrs: { layout: "align-start", width: 8, widthType: "percentage" },
          content: [
            {
              type: "media",
              attrs: {
                type: "file",
                id: "local-image:img-1",
                collection: "",
                alt: name,
                width: 64,
                height: 48,
              },
            },
          ],
        },
      ],
    });
    const tooLongName = `${"日".repeat(86)}.png`;
    expect(new TextEncoder().encode(tooLongName).length).toBeGreaterThan(255);
    const nameRejection = expect(
      handleTicketCommand("add_comment_with_images", {
        key: "HAL-760",
        adf: JSON.stringify(mediaDoc(tooLongName)),
        public: true,
        images: [{ placeholderKey: "img-1", name: tooLongName, mime: "image/png", bytes }],
      }),
    ).rejects.toEqual({ kind: "invalid", message: "That image filename isn't valid" });
    await vi.advanceTimersByTimeAsync(500);
    await nameRejection;

    const okName = `${"日".repeat(83)}.png`;
    expect(new TextEncoder().encode(okName).length).toBeLessThanOrEqual(255);
    const ok = handleTicketCommand("add_comment_with_images", {
      key: "HAL-760",
      adf: JSON.stringify(mediaDoc(okName)),
      public: true,
      images: [{ placeholderKey: "img-1", name: okName, mime: "image/png", bytes }],
    }) as Promise<ImageCommentResult>;
    await vi.advanceTimersByTimeAsync(500);
    const uploaded = await ok;
    expect(uploaded.error).toBeNull();
    expect(uploaded.ticket?.attachments[uploaded.ticket.attachments.length - 1]?.filename).toBe(okName);
  });

  it("supports sidebar field metadata, label suggestions and inline field writes", async () => {
    vi.useFakeTimers();
    cloneTicket("HAL-482");
    const intTicket = cloneTicket("INT-12");
    intTicket.isRequest = false;
    putMockTicket(intTicket);

    const halFields = (await handleTicketCommand("ticket_fields", {
      key: "HAL-482",
    })) as { fields: { key: string; allowedValues: { id: string; name: string }[] }[] };
    const halKeys = halFields.fields.map((field) => field.key);
    expect(halKeys).toEqual(
      expect.arrayContaining(["labels", "components", "fixVersions", "duedate", "reporter"]),
    );
    expect(halKeys).not.toContain("resolution");
    const intFields = (await handleTicketCommand("ticket_fields", {
      key: "INT-12",
    })) as { fields: { key: string; allowedValues: { id: string; name: string }[] }[] };
    expect(intFields.fields.map((field) => field.key)).toContain("reporter");
    const resolution = intFields.fields.find((field) => field.key === "resolution");
    expect(resolution?.allowedValues.map((value) => value.name)).toEqual([
      "Done",
      "Duplicate",
      "Won't do",
      "Cannot reproduce",
    ]);

    const suggestions = (await handleTicketCommand("label_suggestions", {
      fieldValue: "sca",
    })) as string[];
    expect(suggestions).toContain("scanner");

    let pending = handleTicketCommand("set_ticket_labels", {
      key: "HAL-482",
      add: ["urgent"],
      remove: ["scanner"],
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    let updated = await pending;
    expect(updated.issue.labels).toContain("urgent");
    expect(updated.issue.labels).not.toContain("scanner");
    expect(getMockTicket("HAL-482")?.issue.labels).toContain("urgent");

    const bad = handleTicketCommand("set_ticket_labels", {
      key: "HAL-482",
      add: ["two words"],
      remove: [],
    }) as Promise<Ticket>;
    const rejection = expect(bad).rejects.toEqual({
      kind: "invalid",
      message: "Labels can't contain spaces.",
    });
    await vi.advanceTimersByTimeAsync(500);
    await rejection;

    pending = handleTicketCommand("set_ticket_components", {
      key: "HAL-482",
      ids: ["10101"],
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    updated = await pending;
    expect(updated.issue.components).toEqual([{ id: "10101", name: "Scanner Hardware" }]);

    // An archived current value is kept when editing the others.
    const archived = cloneTicket("HAL-483");
    archived.issue.components = [{ id: "archived-1", name: "Legacy App" }];
    putMockTicket(archived);
    pending = handleTicketCommand("set_ticket_components", {
      key: "HAL-483",
      ids: ["10102", "archived-1"],
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    updated = await pending;
    expect(updated.issue.components).toEqual([
      { id: "10102", name: "Dispatch App" },
      { id: "archived-1", name: "Legacy App" },
    ]);

    pending = handleTicketCommand("set_ticket_due_date", {
      key: "HAL-482",
      dueDate: "2027-02-01",
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    updated = await pending;
    expect(updated.issue.dueDate).toBe("2027-02-01");

    pending = handleTicketCommand("set_ticket_due_date", {
      key: "HAL-482",
      dueDate: null,
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    updated = await pending;
    expect(updated.issue.dueDate).toBeNull();

    // Whitespace-only clears, matching the backend.
    pending = handleTicketCommand("set_ticket_due_date", {
      key: "HAL-482",
      dueDate: "2027-02-01",
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    pending = handleTicketCommand("set_ticket_due_date", {
      key: "HAL-482",
      dueDate: "   ",
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    updated = await pending;
    expect(updated.issue.dueDate).toBeNull();

    for (const bad of ["2027-2-01", "2027-02-30", "2027/02/01", "2027-02-01x"]) {
      const rejected = handleTicketCommand("set_ticket_due_date", {
        key: "HAL-482",
        dueDate: bad,
      }) as Promise<Ticket>;
      const check = expect(rejected).rejects.toEqual({
        kind: "invalid",
        message: "Use a valid due date.",
      });
      await vi.advanceTimersByTimeAsync(500);
      await check;
    }

    pending = handleTicketCommand("set_ticket_reporter", {
      key: "HAL-482",
      accountId: "5b10a2844c20165700ede22p",
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    updated = await pending;
    expect(updated.issue.reporter?.displayName).toBe("Priya Nandakumar");

    const refused = handleTicketCommand("set_ticket_resolution", {
      key: "HAL-482",
      resolutionId: "1",
    }) as Promise<Ticket>;
    const refusal = expect(refused).rejects.toEqual({
      kind: "invalid",
      message: "Resolution can't be changed on this ticket.",
    });
    await vi.advanceTimersByTimeAsync(500);
    await refusal;

    pending = handleTicketCommand("set_ticket_resolution", {
      key: "INT-12",
      resolutionId: "3",
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    updated = await pending;
    expect(updated.issue.resolution).toBe("Won't do");
  });

  it("is wired into the dev mock backend", async () => {
    vi.useRealTimers();
    cloneTicket("HAL-740");
    installMockBackend();
    const transitions = await commands.ticketTransitions("HAL-482");
    expect(transitions.status).toBe("ok");
    const commentResult = await commands.addComment("HAL-740", "Hello from the backend", false);
    expect(commentResult.status).toBe("ok");
    if (commentResult.status === "ok") {
      const last = commentResult.data.comments[commentResult.data.comments.length - 1];
      expect(last?.bodyText).toBe("Hello from the backend");
      expect(last?.public).toBe(false);
    }
    const adf = {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Rich ", marks: [{ type: "strong" }] },
            { type: "emoji", attrs: { shortName: ":thumbsup:", id: "1f44d", text: "👍" } },
          ],
        },
      ],
    };
    const adfResult = await commands.addCommentAdf("HAL-740", JSON.stringify(adf), true);
    expect(adfResult.status).toBe("ok");
    if (adfResult.status === "ok") {
      const last = adfResult.data.comments[adfResult.data.comments.length - 1];
      expect(JSON.parse(last?.bodyAdf ?? "")).toEqual(adf);
      expect(last?.bodyText).toContain("Rich 👍");
      expect(last?.public).toBe(true);
    }
  });

  it("mirrors request participants and approvers metadata and writes in the browser mock", async () => {
    vi.useFakeTimers();
    cloneTicket("HAL-482");
    const fields = (await handleTicketCommand("ticket_fields", {
      key: "HAL-482",
    })) as {
      hasApproversField: boolean;
      approversFieldKey: string | null;
      fields: {
        key: string;
        schemaCustom: string | null;
        operations: string[];
      }[];
    };
    expect(fields.hasApproversField).toBe(true);
    expect(fields.approversFieldKey).toBe("customfield_10050");
    const participants = fields.fields.find((field) => field.key === "customfield_10061");
    expect(participants?.schemaCustom).toBe(
      "com.atlassian.servicedesk:sd-request-participants",
    );
    expect(participants?.operations).toEqual(["set", "add", "remove"]);
    const approvers = fields.fields.find((field) => field.key === "customfield_10050");
    expect(approvers?.schemaCustom).toBe("com.atlassian.servicedesk:sd-approvers");
    expect(approvers?.operations).toEqual(["set", "add", "remove"]);

    const addParticipant = handleTicketCommand("set_ticket_participants", {
      key: "HAL-482",
      fieldKey: "customfield_10061",
      add: ["5b10a2844c20165700ede23q"],
      remove: ["client-1"],
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    const withAisha = await addParticipant;
    expect(withAisha.issue.requestParticipants.map((person) => person.displayName)).toEqual([
      "Priya Nandakumar",
      "Aisha Khan",
    ]);

    const addApprover = handleTicketCommand("set_ticket_approvers", {
      key: "HAL-482",
      fieldKey: "customfield_10050",
      add: ["5b10a2844c20165700ede23q"],
      remove: [],
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    const pending = await addApprover;
    expect(pending.issue.approvers.map((person) => person.displayName)).toEqual(["Aisha Khan"]);

    // BRT's screen offers only set for Request participants, like the Rust mock.
    const brt = cloneTicket("BRT-199");
    brt.issue.spaceKey = "BRT";
    putMockTicket(brt);
    const brtFields = (await handleTicketCommand("ticket_fields", {
      key: "BRT-199",
    })) as {
      hasApproversField: boolean;
      fields: { key: string; operations: string[] }[];
    };
    expect(brtFields.hasApproversField).toBe(true);
    expect(
      brtFields.fields.find((field) => field.key === "customfield_10061")?.operations,
    ).toEqual(["set"]);
    // A wrong field key is refused, as the backend validates the editmeta key.
    const wrongKey = handleTicketCommand("set_ticket_participants", {
      key: "BRT-199",
      fieldKey: "customfield_99999",
      add: ["5b10a2844c20165700ede23q"],
      remove: [],
    }) as Promise<Ticket>;
    const wrongKeyCheck = expect(wrongKey).rejects.toEqual({
      kind: "invalid",
      message: "Request participants can't be changed on this ticket.",
    });
    await vi.advanceTimersByTimeAsync(500);
    await wrongKeyCheck;

    // Software Spaces have neither field in editmeta.
    const plain = cloneTicket("INT-199");
    plain.issue.spaceKey = "INT";
    plain.isRequest = false;
    putMockTicket(plain);
    const intFields = (await handleTicketCommand("ticket_fields", {
      key: "INT-199",
    })) as { hasApproversField: boolean; approversFieldKey: string | null; fields: { key: string }[] };
    expect(intFields.hasApproversField).toBe(false);
    expect(intFields.approversFieldKey).toBeNull();
    expect(intFields.fields.some((field) => field.key === "customfield_10061")).toBe(false);
    const refused = handleTicketCommand("set_ticket_approvers", {
      key: "INT-199",
      fieldKey: "customfield_10050",
      add: ["5b10a2844c20165700ede23q"],
      remove: [],
    }) as Promise<Ticket>;
    const rejection = expect(refused).rejects.toEqual({
      kind: "invalid",
      message: "Approvers can't be changed on this ticket.",
    });
    await vi.advanceTimersByTimeAsync(500);
    await rejection;

    // A reporter who is not yet a participant can't be added as one.
    const reporterTicket = cloneTicket("HAL-485");
    const reporter = {
      accountId: "client-1",
      displayName: "Mark Daley",
      kind: "customer" as const,
      email: null,
      avatarUrl: null,
    };
    reporterTicket.issue.reporter = reporter;
    reporterTicket.issue.requestParticipants = [];
    putMockTicket(reporterTicket);
    const reporterRefused = handleTicketCommand("set_ticket_participants", {
      key: "HAL-485",
      fieldKey: "customfield_10061",
      add: ["client-1"],
      remove: [],
    }) as Promise<Ticket>;
    const reporterCheck = expect(reporterRefused).rejects.toEqual({
      kind: "invalid",
      message:
        "customfield_10061: Reporter was removed from request participants, due to a Jira Service Management API restriction",
    });
    await vi.advanceTimersByTimeAsync(500);
    await reporterCheck;
  });

  it("supports the approvers picker variant as customfield_11300 without an sd-approvers field", async () => {
    vi.useFakeTimers();
    setMockApproversPicker(true);
    const fields = (await handleTicketCommand("ticket_fields", {
      key: "HAL-482",
    })) as {
      hasApproversField: boolean;
      approversFieldKey: string | null;
      fields: { key: string; name: string; schemaCustom: string | null; operations: string[] }[];
    };
    expect(fields.hasApproversField).toBe(true);
    expect(fields.approversFieldKey).toBe("customfield_11300");
    expect(fields.fields.some((field) => field.key === "customfield_10050")).toBe(false);
    expect(fields.fields.some((field) => field.key === "customfield_10061")).toBe(false);
    expect(fields.fields.find((field) => field.key === "customfield_10500")?.name).toBe(
      "Request participants",
    );
    const approvers = fields.fields.find((field) => field.key === "customfield_11300");
    expect(approvers?.schemaCustom).toBe(
      "com.atlassian.jira.plugin.system.customfieldtypes:multiuserpicker",
    );
    expect(approvers?.operations).toEqual(["set", "add", "remove"]);

    // Add and remove both use the picker key; the old sd-approvers id is refused.
    const add = handleTicketCommand("set_ticket_approvers", {
      key: "HAL-482",
      fieldKey: "customfield_11300",
      add: ["5b10a2844c20165700ede23q"],
      remove: [],
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    expect((await add).issue.approvers.map((person) => person.displayName)).toEqual(["Aisha Khan"]);
    const remove = handleTicketCommand("set_ticket_approvers", {
      key: "HAL-482",
      fieldKey: "customfield_11300",
      add: [],
      remove: ["5b10a2844c20165700ede23q"],
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    expect((await remove).issue.approvers).toEqual([]);

    const addParticipant = handleTicketCommand("set_ticket_participants", {
      key: "HAL-482",
      fieldKey: "customfield_10500",
      add: ["5b10a2844c20165700ede23q"],
      remove: [],
    }) as Promise<Ticket>;
    await vi.advanceTimersByTimeAsync(500);
    expect((await addParticipant).issue.requestParticipants.map((person) => person.displayName)).toEqual([
      "Priya Nandakumar",
      "Aisha Khan",
    ]);
    const oldParticipantKey = handleTicketCommand("set_ticket_participants", {
      key: "HAL-482",
      fieldKey: "customfield_10061",
      add: [],
      remove: ["5b10a2844c20165700ede23q"],
    }) as Promise<Ticket>;
    const oldKeyCheck = expect(oldParticipantKey).rejects.toEqual({
      kind: "invalid",
      message: "Request participants can't be changed on this ticket.",
    });
    await vi.advanceTimersByTimeAsync(500);
    await oldKeyCheck;

    const wrong = handleTicketCommand("set_ticket_approvers", {
      key: "HAL-482",
      fieldKey: "customfield_10050",
      add: ["5b10a2844c20165700ede23q"],
      remove: [],
    }) as Promise<Ticket>;
    const rejection = expect(wrong).rejects.toEqual({
      kind: "invalid",
      message: "Approvers can't be changed on this ticket.",
    });
    await vi.advanceTimersByTimeAsync(500);
    await rejection;
  });

  it("seeds and edits generic custom fields with Jira shapes in the browser mock", async () => {
    vi.useFakeTimers();
    const seed = getMockTicket("HAL-482");
    expect(
      seed?.customFields.find((value) => value.fieldId === "customfield_10070")?.valueJson,
    ).toBe(JSON.stringify("BK-2041"));
    const fields = (await handleTicketCommand("ticket_fields", {
      key: "HAL-482",
    })) as {
      customFields: { id: string; name: string; kind: string }[];
      fields: { key: string; allowedValues: { id: string; name: string }[] }[];
    };
    const defIds = fields.customFields.map((field) => field.id);
    expect(defIds).toContain("customfield_10070");
    expect(defIds).toContain("customfield_10076"); // read-only cascading select
    expect(defIds).toContain("customfield_10080"); // labels
    expect(defIds).toContain("customfield_12172"); // single user picker
    expect(defIds).not.toContain("customfield_10077"); // hidden SLA
    expect(defIds).not.toContain("io.tempo.jira__account"); // hidden Tempo Account
    expect(
      fields.fields.find((field) => field.key === "customfield_10072")?.allowedValues.map(
        (option) => option.name,
      ),
    ).toEqual(["Low", "Medium", "High"]);
    expect(
      fields.fields.find((field) => field.key === "customfield_10073")?.allowedValues.map(
        (option) => option.name,
      ),
    ).toEqual(["Safety", "Site", "Environmental"]);

    const write = (fieldKey: string, change: Record<string, unknown>) =>
      handleTicketCommand("set_ticket_custom_field", {
        key: "HAL-482",
        fieldKey,
        change,
      }) as Promise<Ticket>;
    const value = (raw: unknown) => ({
      valueJson: JSON.stringify(raw),
      add: [],
      remove: [],
    });

    let pending = write("customfield_10070", value("BK-9000"));
    await vi.advanceTimersByTimeAsync(500);
    let ticket = await pending;
    expect(
      ticket.customFields.find((item) => item.fieldId === "customfield_10070")?.valueJson,
    ).toBe(JSON.stringify("BK-9000"));

    pending = write("customfield_10072", value({ value: "High" }));
    await vi.advanceTimersByTimeAsync(500);
    ticket = await pending;
    expect(
      ticket.customFields.find((item) => item.fieldId === "customfield_10072")?.valueJson,
    ).toBe(JSON.stringify({ id: "103", value: "High" }));

    pending = write("customfield_10073", value([{ id: "201" }, { id: "202" }]));
    await vi.advanceTimersByTimeAsync(500);
    ticket = await pending;
    expect(
      ticket.customFields.find((item) => item.fieldId === "customfield_10073")?.valueJson,
    ).toBe(
      JSON.stringify([
        { id: "201", value: "Safety" },
        { id: "202", value: "Site" },
      ]),
    );

    // The archived Legacy option is accepted when carrying an existing value.
    pending = write("customfield_10073", value([{ id: "200" }, { id: "201" }]));
    await vi.advanceTimersByTimeAsync(500);
    ticket = await pending;
    expect(
      JSON.parse(
        ticket.customFields.find((item) => item.fieldId === "customfield_10073")?.valueJson ??
          "null",
      ),
    ).toEqual([
      { id: "200", value: "Legacy" },
      { id: "201", value: "Safety" },
    ]);

    pending = write("customfield_10080", value(["scanner", "urgent"]));
    await vi.advanceTimersByTimeAsync(500);
    ticket = await pending;
    expect(
      JSON.parse(
        ticket.customFields.find((item) => item.fieldId === "customfield_10080")?.valueJson ??
          "null",
      ),
    ).toEqual(["scanner", "urgent"]);

    pending = write("customfield_12172", value({ accountId: "5b10a2844c20165700ede22p" }));
    await vi.advanceTimersByTimeAsync(500);
    ticket = await pending;
    expect(
      JSON.parse(
        ticket.customFields.find((item) => item.fieldId === "customfield_12172")?.valueJson ??
          "null",
      ),
    ).toMatchObject({ accountId: "5b10a2844c20165700ede22p", displayName: "Priya Nandakumar" });

    pending = write("customfield_10070", value(null));
    await vi.advanceTimersByTimeAsync(500);
    ticket = await pending;
    expect(ticket.customFields.some((item) => item.fieldId === "customfield_10070")).toBe(false);

    // Rejects keys outside editmeta and malformed shapes.
    const outside = write("customfield_10076", value({ id: "301" }));
    const outsideCheck = expect(outside).rejects.toEqual({
      kind: "invalid",
      message: "Product categorization can't be changed on this ticket.",
    });
    await vi.advanceTimersByTimeAsync(500);
    await outsideCheck;
    const badNumber = write("customfield_10071", value("12"));
    const numberCheck = expect(badNumber).rejects.toMatchObject({ kind: "invalid" });
    await vi.advanceTimersByTimeAsync(500);
    await numberCheck;
    const badOption = write("customfield_10072", value({ id: "999" }));
    const optionCheck = expect(badOption).rejects.toMatchObject({ kind: "invalid" });
    await vi.advanceTimersByTimeAsync(500);
    await optionCheck;
  });

  it("checks undo expectations, documented datetimes and mock_set_custom_field in the browser mock", async () => {
    vi.useFakeTimers();
    const key = cloneTicket("HAL-991").issue.key;
    const write = (fieldKey: string, change: Record<string, unknown>) =>
      handleTicketCommand("set_ticket_custom_field", { key, fieldKey, change }) as Promise<Ticket>;
    const value = (raw: unknown, expected?: unknown) => ({
      valueJson: JSON.stringify(raw),
      add: [],
      remove: [],
      ...(expected === undefined ? {} : { expectedJson: JSON.stringify(expected) }),
    });
    const fieldJson = (ticket: Ticket, fieldId: string) =>
      ticket.customFields.find((item) => item.fieldId === fieldId)?.valueJson ?? "null";

    let pending = write("customfield_10075", value("2027-03-04T10:15:00.000+0000"));
    await vi.advanceTimersByTimeAsync(500);
    let ticket = await pending;
    expect(JSON.parse(fieldJson(ticket, "customfield_10075"))).toBe(
      "2027-03-04T10:15:00.000+0000",
    );

    for (const invalid of [
      "2027-03-04T10:15:00.000+00:00",
      "2027-03-04T10:15:00.000Z",
      "2027-03-04T10:15:00Z",
      "2027-03-04T10:15:00",
    ]) {
      const bad = write("customfield_10075", value(invalid));
      const check = expect(bad).rejects.toMatchObject({ kind: "invalid" });
      await vi.advanceTimersByTimeAsync(500);
      await check;
    }

    pending = write("customfield_10070", value("BK-9000"));
    await vi.advanceTimersByTimeAsync(500);
    ticket = await pending;
    expect(JSON.parse(fieldJson(ticket, "customfield_10070"))).toBe("BK-9000");

    // Simulate a colleague changing the value after Quay's write.
    const changed = (await handleTicketCommand("mock_set_custom_field", {
      key,
      fieldKey: "customfield_10070",
      valueJson: JSON.stringify("BK-7777"),
    })) as Ticket;
    expect(JSON.parse(fieldJson(changed, "customfield_10070"))).toBe("BK-7777");

    const staleUndo = write("customfield_10070", value("BK-2041", "BK-9000"));
    const refusal = expect(staleUndo).rejects.toEqual({
      kind: "invalid",
      message: "Booking reference changed in Jira since your edit, so Undo did nothing.",
    });
    await vi.advanceTimersByTimeAsync(500);
    await refusal;
    expect(JSON.parse(fieldJson(getMockTicket(key) as Ticket, "customfield_10070"))).toBe(
      "BK-7777",
    );

    pending = write("customfield_10070", value("BK-2041", "BK-7777"));
    await vi.advanceTimersByTimeAsync(500);
    ticket = await pending;
    expect(JSON.parse(fieldJson(ticket, "customfield_10070"))).toBe("BK-2041");
  });
});
