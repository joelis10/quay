import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  CustomFieldDef,
  CustomFieldValue,
  Ticket,
  TicketField,
  UserRef,
} from "../bindings";

const mocks = vi.hoisted(() => ({
  ticketFields: vi.fn(),
  labelSuggestions: vi.fn(),
  setTicketLabels: vi.fn(),
  setTicketResolution: vi.fn(),
  setTicketComponents: vi.fn(),
  setTicketFixVersions: vi.fn(),
  setTicketDueDate: vi.fn(),
  setTicketReporter: vi.fn(),
  setTicketParticipants: vi.fn(),
  setTicketApprovers: vi.fn(),
  setTicketCustomField: vi.fn(),
  reporterUsers: vi.fn(),
  assignableUsers: vi.fn(),
  openExternal: vi.fn(),
  uiStore: new Map<string, unknown>(),
  uiReady: true,
}));

vi.mock("../bindings", () => ({
  commands: {
    ticketFields: mocks.ticketFields,
    labelSuggestions: mocks.labelSuggestions,
    setTicketLabels: mocks.setTicketLabels,
    setTicketResolution: mocks.setTicketResolution,
    setTicketComponents: mocks.setTicketComponents,
    setTicketFixVersions: mocks.setTicketFixVersions,
    setTicketDueDate: mocks.setTicketDueDate,
    setTicketReporter: mocks.setTicketReporter,
    setTicketParticipants: mocks.setTicketParticipants,
    setTicketApprovers: mocks.setTicketApprovers,
    setTicketCustomField: mocks.setTicketCustomField,
    reporterUsers: mocks.reporterUsers,
    assignableUsers: mocks.assignableUsers,
    openExternal: mocks.openExternal,
  },
}));

vi.mock("../data/hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../data/hooks")>();
  const React = await import("react");
  return {
    ...actual,
    useUiState: (key: string, fallback: unknown) => {
      const [value, setValue] = React.useState(() =>
        mocks.uiStore.has(key) ? mocks.uiStore.get(key) : fallback,
      );
      const set = (next: unknown) => {
        const resolved =
          typeof next === "function"
            ? (next as (previous: unknown) => unknown)(value)
            : next;
        mocks.uiStore.set(key, resolved);
        setValue(resolved);
      };
      return [value, set, mocks.uiReady];
    },
  };
});

import { ToastHost } from "../shell/Toast";
import { DetailsSidebar } from "./DetailsSidebar";
import { MoreFieldsSection, parseJiraDateTimeMs } from "./MoreFields";
import { subscribeTicketUpdates } from "./ticketUpdates";

const NOW = new Date(2026, 11, 21, 12, 0, 0).getTime();

function makeTicket(
  overrides: Partial<Ticket["issue"]> & { customFields?: CustomFieldValue[] } = {},
): Ticket {
  const { customFields = [], ...issueOverrides } = overrides;
  return {
    issue: {
      id: "10001",
      key: "HAL-482",
      spaceKey: "HAL",
      summary: "Pallet scanner sync failing",
      status: { id: "3", name: "Waiting for support", category: "inProgress" },
      priority: { id: "2", name: "High" },
      assignee: null,
      reporter: {
        accountId: "client-1",
        displayName: "Mark Daley",
        kind: "customer",
        email: null,
        avatarUrl: null,
      },
      requestType: "Something's broken",
      labels: ["scanner", "leeds"],
      resolution: null,
      components: [{ id: "10102", name: "Dispatch App" }],
      fixVersions: [{ id: "20102", name: "2027.01" }],
      dueDate: "2027-01-15",
      requestParticipants: [
        {
          accountId: "client-1",
          displayName: "Mark Daley",
          kind: "customer",
          email: null,
          avatarUrl: null,
        },
      ],
      approvers: [],
      organizations: ["Halden Logistics"],
      descriptionAdf: null,
      created: NOW - 3 * 86_400_000,
      updated: NOW - 3_600_000,
      issueType: { name: "Service Request", hierarchyLevel: 0 },
      ...issueOverrides,
    },
    space: null,
    comments: [],
    changelog: [],
    attachments: [],
    isRequest: true,
    fetchedAt: NOW,
    url: "https://halden.atlassian.net/browse/HAL-482",
    customFields,
  };
}

const LABELS: TicketField = {
  key: "labels",
  name: "Labels",
  schemaType: "array",
  schemaItems: "string",
  operations: ["set", "add", "remove"],
  allowedValues: [],
};

const METAS: TicketField[] = [
  LABELS,
  {
    key: "components",
    name: "Components",
    schemaType: "array",
    schemaItems: "component",
    operations: ["set"],
    allowedValues: [
      { id: "10101", name: "Scanner Hardware" },
      { id: "10102", name: "Dispatch App" },
    ],
  },
  {
    key: "fixVersions",
    name: "Fix versions",
    schemaType: "array",
    schemaItems: "version",
    operations: ["set"],
    allowedValues: [
      { id: "20101", name: "2026.12" },
      { id: "20102", name: "2027.01" },
    ],
  },
  {
    key: "duedate",
    name: "Due date",
    schemaType: "date",
    schemaItems: null,
    operations: ["set"],
    allowedValues: [],
  },
  {
    key: "reporter",
    name: "Reporter",
    schemaType: "user",
    schemaItems: null,
    operations: ["set"],
    allowedValues: [],
  },
];

const PARTICIPANTS_FIELD: TicketField = {
  key: "customfield_10061",
  name: "Request participants",
  schemaType: "array",
  schemaItems: "user",
  schemaCustom: "com.atlassian.servicedesk:sd-request-participants",
  operations: ["set", "add", "remove"],
  allowedValues: [],
};

const APPROVERS_FIELD: TicketField = {
  key: "customfield_10050",
  name: "Approvers",
  schemaType: "array",
  schemaItems: "user",
  schemaCustom: "com.atlassian.servicedesk:sd-approvers",
  operations: ["set", "add", "remove"],
  allowedValues: [],
};

const PICKER_APPROVERS_FIELD: TicketField = {
  key: "customfield_11300",
  name: "Approvers",
  schemaType: "array",
  schemaItems: "user",
  schemaCustom: "com.atlassian.jira.plugin.system.customfieldtypes:multiuserpicker",
  operations: ["add", "set", "remove"],
  allowedValues: [],
};

const PRIYA: UserRef = {
  accountId: "priya-2",
  displayName: "Priya Nair",
  kind: "atlassian",
  email: "priya@example.test",
  avatarUrl: null,
};

const AISHA: UserRef = {
  accountId: "aisha-3",
  displayName: "Aisha Khan",
  kind: "atlassian",
  email: null,
  avatarUrl: null,
};

function cfValue(
  fieldId: string,
  kind: CustomFieldValue["kind"],
  value: unknown,
  extra: { fetchedAt?: number; name?: string; tooLarge?: boolean } = {},
): CustomFieldValue {
  return {
    fieldId,
    name: extra.name ?? fieldId,
    kind,
    valueJson: JSON.stringify(value),
    tooLarge: extra.tooLarge ?? false,
    fetchedAt: extra.fetchedAt ?? NOW,
  };
}

function customDef(
  id: string,
  name: string,
  kind: CustomFieldDef["kind"],
): CustomFieldDef {
  return { id, name, kind };
}

function customMeta(
  id: string,
  name: string,
  schemaType: string,
  options: {
    schemaCustom?: string;
    schemaItems?: string | null;
    operations?: string[];
    allowedValues?: Array<{ id: string; name: string }>;
  } = {},
): TicketField {
  return {
    key: id,
    name,
    schemaType,
    schemaItems: options.schemaItems ?? null,
    schemaCustom: options.schemaCustom ?? null,
    operations: options.operations ?? ["set"],
    allowedValues: options.allowedValues ?? [],
  };
}

function renderSidebar(
  initialTicket: Ticket = makeTicket(),
  options: {
    fields?: TicketField[];
    customFields?: CustomFieldDef[];
    hasApproversField?: boolean;
    fieldsError?: boolean;
    onOpenSettings?: (section: "tickets") => void;
  } = {},
) {
  const fields = options.fields ?? METAS;
  const approversFieldKey = fields.find((field) => field.name === "Approvers")?.key ?? null;
  mocks.ticketFields.mockResolvedValue(
    options.fieldsError
      ? { status: "error", error: { kind: "network", message: "offline" } }
      : {
          status: "ok",
          data: {
            fields,
            hasApproversField: options.hasApproversField ?? approversFieldKey !== null,
            approversFieldKey,
            customFields: options.customFields ?? [],
          },
        },
  );
  const onTicket = vi.fn();
  function Harness() {
    const [ticket, setTicket] = useState(initialTicket);
    return (
      <DetailsSidebar
        ticket={ticket}
        spaceName="Halden Logistics"
        me="me-1"
        now={NOW}
        onTicket={(next) => {
          onTicket(next);
          setTicket(next);
        }}
        onOpenSettings={options.onOpenSettings}
      />
    );
  }
  const result = render(
    <ToastHost>
      <Harness />
    </ToastHost>,
  );
  return { ...result, onTicket };
}

function renderDetachable(
  initialTicket: Ticket = makeTicket(),
  fields: TicketField[] = METAS,
  customFields: CustomFieldDef[] = [],
) {
  const approversFieldKey = fields.find((field) => field.name === "Approvers")?.key ?? null;
  mocks.ticketFields.mockResolvedValue({
    status: "ok",
    data: {
      fields,
      hasApproversField: approversFieldKey !== null,
      approversFieldKey,
      customFields,
    },
  });
  const onTicket = vi.fn();
  function Host() {
    const [visible, setVisible] = useState(true);
    return (
      <ToastHost>
        <button type="button" data-testid="hide" onClick={() => setVisible(false)}>
          hide
        </button>
        {visible ? (
          <DetailsSidebar
            ticket={initialTicket}
            spaceName="Halden Logistics"
            me="me-1"
            now={NOW}
            onTicket={onTicket}
          />
        ) : null}
      </ToastHost>
    );
  }
  return { ...render(<Host />), onTicket };
}

function resolved(ticket: Ticket) {
  return Promise.resolve({ status: "ok", data: ticket });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.uiStore.clear();
  mocks.uiReady = true;
  mocks.labelSuggestions.mockResolvedValue({ status: "ok", data: [] });
  mocks.reporterUsers.mockResolvedValue({ status: "ok", data: [PRIYA] });
  mocks.assignableUsers.mockResolvedValue({ status: "ok", data: [PRIYA] });
  mocks.openExternal.mockResolvedValue({ status: "ok", data: null });
  mocks.setTicketLabels.mockResolvedValue(resolved(makeTicket({ labels: ["scanner", "leeds"] })));
  mocks.setTicketParticipants.mockResolvedValue(resolved(makeTicket()));
  mocks.setTicketApprovers.mockResolvedValue(resolved(makeTicket()));
  mocks.setTicketCustomField.mockResolvedValue(resolved(makeTicket()));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("DetailsSidebar", () => {
  it("renders every field in rail order and hides absent optional fields", async () => {
    const { container } = renderSidebar();
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalledWith("HAL-482"));
    const labels = Array.from(container.querySelectorAll(".dl dt")).map((dt) => dt.textContent);
    expect(labels).toEqual([
      "Reporter",
      "Request type",
      "Created",
      "Updated",
      "Labels",
      "Resolution",
      "Space",
      "Components",
      "Fix versions",
      "Due date",
      "Request participants",
      "Organizations",
    ]);
    expect(container.querySelector(".dl")?.textContent).toContain("Halden Logistics");
    expect(container.querySelector(".dl")?.textContent).toContain("15 Jan 2027");

    const bareIssue = {
      components: [],
      fixVersions: [],
      dueDate: null,
      requestParticipants: [],
      approvers: [],
      organizations: [],
    };
    const dtLabels = (root: HTMLElement) =>
      Array.from(root.querySelectorAll(".dl dt")).map((dt) => dt.textContent);

    // Empty but settable: shown as None so the first value can be added.
    const bare = renderSidebar(makeTicket(bareIssue));
    await waitFor(() => expect(bare.container.querySelector(".dl")).not.toBeNull());
    expect(dtLabels(bare.container)).toEqual([
      "Reporter",
      "Request type",
      "Created",
      "Updated",
      "Labels",
      "Resolution",
      "Space",
      "Components",
      "Fix versions",
      "Due date",
      "Request participants",
    ]);
    expect(within(bare.container).getByRole("button", { name: "Edit Due date" }).textContent).toBe(
      "None",
    );

    // Empty and not settable: hidden once editmeta says so.
    const fixed = renderSidebar(makeTicket({ ...bareIssue, key: "OKA-1", spaceKey: "OKA" }), {
      fields: [LABELS],
    });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalledWith("OKA-1"));
    await waitFor(() =>
      expect(dtLabels(fixed.container)).toEqual([
        "Reporter",
        "Request type",
        "Created",
        "Updated",
        "Labels",
        "Resolution",
        "Space",
        "Request participants",
      ]),
    );
  });

  it("shows settable empty rows straight away for another ticket in the same Space", async () => {
    const first = renderSidebar(makeTicket({ key: "MFC-1", spaceKey: "MFC" }));
    await screen.findByRole("button", { name: "Edit Due date" });
    first.unmount();
    // Editmeta for the next ticket never arrives; the rows come from the last one.
    mocks.ticketFields.mockReturnValue(new Promise(() => {}));
    const { container } = render(
      <ToastHost>
        <DetailsSidebar
          ticket={makeTicket({ key: "MFC-2", spaceKey: "MFC", dueDate: null, components: [] })}
          spaceName="Marlow"
          me="me-1"
          now={NOW}
          onTicket={() => {}}
        />
      </ToastHost>,
    );
    const labels = Array.from(container.querySelectorAll(".dl dt")).map((dt) => dt.textContent);
    expect(labels).toContain("Components");
    expect(labels).toContain("Due date");
  });

  it("respects the Details sidebar switches and leaves no empty rows", async () => {
    mocks.uiStore.set("ticketDetailsFields", {
      reporter: false,
      labels: false,
      resolution: false,
      space: false,
      components: false,
      dueDate: false,
      organizations: false,
    });
    const { container } = renderSidebar();
    await waitFor(() => expect(container.querySelector(".dl")).not.toBeNull());
    const labels = Array.from(container.querySelectorAll(".dl dt")).map((dt) => dt.textContent);
    expect(labels).toEqual(["Request type", "Created", "Updated", "Fix versions", "Request participants"]);
    expect(container.querySelectorAll(".dl dd")).toHaveLength(labels.length);
  });

  it("has a Ticket settings cog with aria-label and title that opens Settings › Tickets", () => {
    const onOpenSettings = vi.fn();
    renderSidebar(makeTicket(), { onOpenSettings });
    const cog = screen.getByRole("button", { name: "Ticket settings" });
    expect(cog.getAttribute("title")).toBe("Ticket settings");
    expect(cog.closest(".rail-head")?.querySelector("h2")?.textContent).toBe("Details");
    fireEvent.click(cog);
    expect(onOpenSettings).toHaveBeenCalledWith("tickets");
  });

  it("makes only editmeta fields editable and keeps Resolution read-only with a tooltip when absent", async () => {
    renderSidebar();
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit Labels" })).toBeTruthy());
    const resolution = screen.getByText("Resolution").nextElementSibling;
    expect(resolution?.querySelector(".dl-ro")?.getAttribute("title")).toContain(
      "Jira only allows changing Resolution",
    );
    expect(screen.queryByRole("button", { name: "Edit Resolution" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit Request type" })).toBeNull();
    expect(screen.getByRole("button", { name: "Edit Reporter" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit Components" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit Fix versions" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit Due date" })).toBeTruthy();
  });

  it("shows a metadata error without breaking the read-only sidebar", async () => {
    renderSidebar(makeTicket(), { fieldsError: true });
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't load field permissions.");
    expect(screen.queryByRole("button", { name: "Edit Labels" })).toBeNull();
    expect(screen.getAllByText("Mark Daley").length).toBeGreaterThan(0);
  });

  it("edits labels optimistically with add/remove operations, spinner, Undo and rollback on failure", async () => {
    let resolveWrite!: (value: { status: "ok"; data: Ticket }) => void;
    mocks.setTicketLabels.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveWrite = resolve;
      }),
    );
    const { onTicket, container } = renderSidebar();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Labels" }));
    const input = screen.getByLabelText("Add label");
    fireEvent.change(input, { target: { value: "urgent" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mocks.setTicketLabels).toHaveBeenCalledWith("HAL-482", ["urgent"], []);
    // Optimistic chip and spinner replacing the edit icon while saving.
    expect(screen.getByText("urgent")).toBeTruthy();
    expect(container.querySelector(".dl-ico .spin")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Edit Labels" })).toBeNull();

    const refreshed = makeTicket({ labels: ["scanner", "leeds", "urgent"] });
    await act(async () => {
      resolveWrite({ status: "ok", data: refreshed });
    });
    expect(onTicket).toHaveBeenCalledWith(refreshed);
    const toast = screen.getByRole("status");
    expect(toast.textContent).toContain("HAL-482 label added");
    mocks.setTicketLabels.mockResolvedValueOnce({
      status: "ok",
      data: makeTicket({ labels: ["scanner", "leeds"] }),
    });
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(mocks.setTicketLabels).toHaveBeenLastCalledWith("HAL-482", [], ["urgent"]),
    );

    // Remove uses remove operations.
    mocks.setTicketLabels.mockResolvedValueOnce(resolved(makeTicket({ labels: ["leeds"] })));
    fireEvent.click(screen.getByRole("button", { name: "Remove scanner" }));
    expect(mocks.setTicketLabels).toHaveBeenLastCalledWith("HAL-482", [], ["scanner"]);
    expect(await screen.findByText("HAL-482 label removed")).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("scanner")).toBeNull());

    // A failure rolls the optimistic label back and shows the error.
    mocks.setTicketLabels.mockResolvedValueOnce({
      status: "error",
      error: { kind: "invalid", message: "Labels can't be changed on this ticket." },
    });
    fireEvent.change(input, { target: { value: "rollback" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("Labels can't be changed on this ticket.")).toBeTruthy();
    expect(screen.queryByText("rollback")).toBeNull();
  });

  it("refuses labels with spaces, cancels on Escape and loads suggestions from Jira", async () => {
    mocks.labelSuggestions.mockResolvedValue({ status: "ok", data: ["scanner", "scanned"] });
    renderSidebar();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Labels" }));
    const input = screen.getByLabelText("Add label");
    fireEvent.change(input, { target: { value: "two words" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mocks.setTicketLabels).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toBe("Labels can't contain spaces.");

    fireEvent.change(input, { target: { value: "scan" } });
    mocks.labelSuggestions.mockResolvedValueOnce({ status: "ok", data: ["scanned"] });
    expect(await screen.findByRole("option", { name: "scanned" }, { timeout: 1500 })).toBeTruthy();
    expect(mocks.labelSuggestions).toHaveBeenCalledWith("scan");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByLabelText("Add label")).toBeNull();
  });

  it("edits Resolution from editmeta allowed values with Enter and Undo", async () => {
    const fields: TicketField[] = [
      ...METAS,
      {
        key: "resolution",
        name: "Resolution",
        schemaType: "resolution",
        schemaItems: null,
        operations: ["set"],
        allowedValues: [
          { id: "1", name: "Done" },
          { id: "2", name: "Duplicate" },
        ],
      },
    ];
    mocks.setTicketResolution.mockResolvedValue(
      resolved(makeTicket({ resolution: "Duplicate" })),
    );
    const { onTicket } = renderSidebar(makeTicket(), { fields });
    fireEvent.click(await screen.findByRole("button", { name: "Edit Resolution" }));
    const select = screen.getByLabelText("Resolution") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "2" } });
    fireEvent.keyDown(select, { key: "Enter" });
    expect(mocks.setTicketResolution).toHaveBeenCalledWith("HAL-482", "2");
    await waitFor(() => expect(onTicket).toHaveBeenCalled());
    expect(await screen.findByText("HAL-482 resolution updated")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(mocks.setTicketResolution).toHaveBeenLastCalledWith("HAL-482", null));
  });

  it("cancels a Resolution edit on Escape without writing", async () => {
    const fields: TicketField[] = [
      ...METAS,
      {
        key: "resolution",
        name: "Resolution",
        schemaType: "resolution",
        schemaItems: null,
        operations: ["set"],
        allowedValues: [{ id: "1", name: "Done" }],
      },
    ];
    renderSidebar(makeTicket(), { fields });
    fireEvent.click(await screen.findByRole("button", { name: "Edit Resolution" }));
    const select = screen.getByLabelText("Resolution");
    fireEvent.change(select, { target: { value: "1" } });
    fireEvent.keyDown(select, { key: "Escape" });
    expect(screen.queryByLabelText("Resolution")).toBeNull();
    expect(mocks.setTicketResolution).not.toHaveBeenCalled();
  });

  it("edits Components as a multi-select whose Done button writes ids", async () => {
    const updated = makeTicket({
      components: [
        { id: "10101", name: "Scanner Hardware" },
        { id: "10102", name: "Dispatch App" },
      ],
    });
    mocks.setTicketComponents.mockReturnValue(resolved(updated));
    const { onTicket } = renderSidebar();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Components" }));
    const checkbox = screen.getByRole("checkbox", { name: "Scanner Hardware" });
    expect(checkbox.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(checkbox);
    expect(checkbox.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(mocks.setTicketComponents).toHaveBeenCalledWith("HAL-482", ["10101", "10102"]);
    await waitFor(() => expect(onTicket).toHaveBeenCalledWith(updated));
    expect(await screen.findByText("HAL-482 components updated")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(mocks.setTicketComponents).toHaveBeenLastCalledWith("HAL-482", ["10102"]),
    );
  });

  it("commits Fix versions on blur and cancels edits on Escape", async () => {
    const updated = makeTicket({
      fixVersions: [
        { id: "20101", name: "2026.12" },
        { id: "20102", name: "2027.01" },
      ],
    });
    mocks.setTicketFixVersions.mockResolvedValueOnce(resolved(updated));
    renderSidebar();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Fix versions" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "2026.12" }));
    // Moving focus outside the editor commits the change.
    fireEvent.blur(screen.getByRole("checkbox", { name: "2026.12" }), {
      relatedTarget: document.body,
    });
    expect(mocks.setTicketFixVersions).toHaveBeenCalledWith("HAL-482", ["20101", "20102"]);
    await waitFor(() => expect(screen.getByText("HAL-482 fix versions updated")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Edit Fix versions" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "2026.12" }));
    fireEvent.keyDown(screen.getByRole("group", { name: "Edit Fix versions" }), { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Edit Fix versions" })).toBeNull();
    expect(mocks.setTicketFixVersions).toHaveBeenCalledTimes(1);
  });

  it("cancels a due date edit on Escape without writing", async () => {
    renderSidebar();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Due date" }));
    const input = screen.getByLabelText("Due date");
    fireEvent.change(input, { target: { value: "2027-02-01" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByLabelText("Due date")).toBeNull();
    expect(mocks.setTicketDueDate).not.toHaveBeenCalled();
  });

  it("commits a due date on Enter and clears it when emptied", async () => {
    mocks.setTicketDueDate.mockResolvedValue(resolved(makeTicket({ dueDate: "2027-02-01" })));
    const { onTicket } = renderSidebar();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Due date" }));
    const input = screen.getByLabelText("Due date") as HTMLInputElement;
    expect(input.value).toBe("2027-01-15");
    fireEvent.change(input, { target: { value: "2027-02-01" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mocks.setTicketDueDate).toHaveBeenCalledWith("HAL-482", "2027-02-01");
    await waitFor(() => expect(onTicket).toHaveBeenCalled());
    expect(await screen.findByText("1 Feb 2027")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Edit Due date" }));
    const again = screen.getByLabelText("Due date");
    fireEvent.change(again, { target: { value: "" } });
    fireEvent.blur(again);
    await waitFor(() => expect(mocks.setTicketDueDate).toHaveBeenLastCalledWith("HAL-482", null));
  });

  it("keeps a cleared Due date row as None and restores it from Undo", async () => {
    mocks.setTicketDueDate.mockResolvedValueOnce(resolved(makeTicket({ dueDate: null })));
    renderSidebar();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Due date" }));
    const input = screen.getByLabelText("Due date");
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Edit Due date" }).textContent).toBe("None"),
    );
    const toast = await screen.findByRole("status");
    mocks.setTicketDueDate.mockResolvedValueOnce(resolved(makeTicket()));
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit Due date" })).toBeTruthy());
    expect(mocks.setTicketDueDate).toHaveBeenLastCalledWith("HAL-482", "2027-01-15");
  });

  it("keeps an emptied Components row as None and restores it from Undo", async () => {
    mocks.setTicketComponents.mockResolvedValueOnce(resolved(makeTicket({ components: [] })));
    renderSidebar();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Components" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Dispatch App" }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Edit Components" }).textContent).toBe("None"),
    );
    const toast = await screen.findByRole("status");
    mocks.setTicketComponents.mockResolvedValueOnce(resolved(makeTicket()));
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit Components" })).toBeTruthy());
    expect(mocks.setTicketComponents).toHaveBeenLastCalledWith("HAL-482", ["10102"]);
  });

  it("changes Reporter with the people search and restores it with Undo", async () => {
    mocks.reporterUsers.mockResolvedValue({ status: "ok", data: [PRIYA] });
    mocks.setTicketReporter.mockResolvedValue(resolved(makeTicket({
      reporter: { ...PRIYA },
    })));
    const { onTicket } = renderSidebar();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Reporter" }));
    const search = screen.getByLabelText("Search people");
    fireEvent.change(search, { target: { value: "pri" } });
    const option = await screen.findByRole("option", { name: "Priya Nair" });
    fireEvent.click(option);
    expect(mocks.setTicketReporter).toHaveBeenCalledWith("HAL-482", "priya-2");
    await waitFor(() => expect(onTicket).toHaveBeenCalled());
    expect(await screen.findByText("HAL-482 reporter changed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(mocks.setTicketReporter).toHaveBeenLastCalledWith("HAL-482", "client-1"),
    );
  });

  it("shows the picked person when the write returns only their account id", async () => {
    mocks.reporterUsers.mockResolvedValue({ status: "ok", data: [PRIYA] });
    mocks.setTicketReporter.mockResolvedValue(
      resolved(
        makeTicket({
          reporter: {
            accountId: "priya-2",
            displayName: "priya-2",
            kind: "unknown",
            email: null,
            avatarUrl: null,
          },
        }),
      ),
    );
    const { onTicket } = renderSidebar();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Reporter" }));
    fireEvent.change(screen.getByLabelText("Search people"), { target: { value: "pri" } });
    fireEvent.click(await screen.findByRole("option", { name: "Priya Nair" }));
    await waitFor(() => expect(onTicket).toHaveBeenCalled());
    expect(onTicket.mock.lastCall?.[0].issue.reporter.displayName).toBe("Priya Nair");
    expect(screen.queryByText("priya-2")).toBeNull();
  });

  it("cancels the Reporter picker on Escape without writing", async () => {
    renderSidebar();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Reporter" }));
    const search = screen.getByLabelText("Search people");
    fireEvent.change(search, { target: { value: "pri" } });
    fireEvent.keyDown(search, { key: "Escape" });
    expect(screen.queryByLabelText("Search people")).toBeNull();
    expect(mocks.setTicketReporter).not.toHaveBeenCalled();
  });

  it("reports a blur commit after unmount with the ticket key, publishes the undo and never calls the old setter", async () => {
    let resolveSave!: (value: { status: "ok"; data: Ticket }) => void;
    mocks.setTicketDueDate.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSave = resolve;
      }),
    );
    const seen: Ticket[] = [];
    const unsubscribe = subscribeTicketUpdates("HAL-482", (ticket) => seen.push(ticket));
    const { onTicket } = renderDetachable();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Due date" }));
    const input = screen.getByLabelText("Due date");
    fireEvent.change(input, { target: { value: "2027-02-01" } });
    fireEvent.blur(input);
    expect(mocks.setTicketDueDate).toHaveBeenCalledWith("HAL-482", "2027-02-01");
    fireEvent.click(screen.getByTestId("hide"));

    const saved = makeTicket({ dueDate: "2027-02-01", updated: NOW });
    await act(async () => {
      resolveSave({ status: "ok", data: saved });
    });
    const toast = await screen.findByRole("status");
    expect(toast.textContent).toContain("HAL-482 due date updated");
    expect(onTicket).not.toHaveBeenCalled();
    expect(seen[seen.length - 1]).toEqual(saved);

    const restored = makeTicket({ dueDate: "2027-01-15", updated: NOW + 1000 });
    mocks.setTicketDueDate.mockResolvedValueOnce(resolved(restored));
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(mocks.setTicketDueDate).toHaveBeenLastCalledWith("HAL-482", "2027-01-15"),
    );
    await waitFor(() => expect(seen[seen.length - 1]).toEqual(restored));
    expect(onTicket).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("shows an app toast when a blur commit fails after unmount", async () => {
    let resolveSave!: (value: {
      status: "error";
      error: { kind: "invalid"; message: string };
    }) => void;
    mocks.setTicketDueDate.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSave = resolve;
      }),
    );
    const { onTicket } = renderDetachable();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Due date" }));
    const input = screen.getByLabelText("Due date");
    fireEvent.change(input, { target: { value: "2027-02-01" } });
    fireEvent.blur(input);
    fireEvent.click(screen.getByTestId("hide"));
    await act(async () => {
      resolveSave({ status: "error", error: { kind: "invalid", message: "Use a valid due date." } });
    });
    const toast = await screen.findByRole("status");
    expect(toast.textContent).toBe("Couldn't save HAL-482 due date: Use a valid due date.");
    expect(onTicket).not.toHaveBeenCalled();
  });

  it("shows an app toast when a ChoiceList commit fails after unmount", async () => {
    let resolveSave!: (value: {
      status: "error";
      error: { kind: "invalid"; message: string };
    }) => void;
    mocks.setTicketFixVersions.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSave = resolve;
      }),
    );
    const { onTicket } = renderDetachable();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Fix versions" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "2026.12" }));
    fireEvent.blur(screen.getByRole("checkbox", { name: "2026.12" }), {
      relatedTarget: document.body,
    });
    fireEvent.click(screen.getByTestId("hide"));
    await act(async () => {
      resolveSave({ status: "error", error: { kind: "invalid", message: "Nope" } });
    });
    expect((await screen.findByRole("status")).textContent).toBe(
      "Couldn't save HAL-482 fix versions: Nope",
    );
    expect(onTicket).not.toHaveBeenCalled();
  });

  it("shows an app toast when a Resolution commit fails after unmount", async () => {
    const fields: TicketField[] = [
      ...METAS,
      {
        key: "resolution",
        name: "Resolution",
        schemaType: "resolution",
        schemaItems: null,
        operations: ["set"],
        allowedValues: [{ id: "1", name: "Done" }],
      },
    ];
    let resolveSave!: (value: {
      status: "error";
      error: { kind: "invalid"; message: string };
    }) => void;
    mocks.setTicketResolution.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSave = resolve;
      }),
    );
    const { onTicket } = renderDetachable(makeTicket(), fields);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Resolution" }));
    const select = screen.getByLabelText("Resolution");
    fireEvent.change(select, { target: { value: "1" } });
    fireEvent.blur(select);
    fireEvent.click(screen.getByTestId("hide"));
    await act(async () => {
      resolveSave({ status: "error", error: { kind: "invalid", message: "Nope" } });
    });
    expect((await screen.findByRole("status")).textContent).toBe(
      "Couldn't save HAL-482 resolution: Nope",
    );
    expect(onTicket).not.toHaveBeenCalled();
  });

  it("refetches editmeta when updated or status changes without flicker", async () => {
    mocks.ticketFields.mockResolvedValueOnce({ status: "ok", data: { fields: METAS } });
    const ticket = makeTicket();
    const props = {
      spaceName: "Halden Logistics",
      me: "me-1",
      now: NOW,
      onTicket: () => {},
    };
    const { rerender } = render(
      <ToastHost>
        <DetailsSidebar ticket={ticket} {...props} />
      </ToastHost>,
    );
    await screen.findByRole("button", { name: "Edit Components" });
    expect(mocks.ticketFields).toHaveBeenCalledTimes(1);

    let resolveMeta!: (value: { status: "ok"; data: { fields: TicketField[] } }) => void;
    mocks.ticketFields.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveMeta = resolve;
      }),
    );
    rerender(
      <ToastHost>
        <DetailsSidebar ticket={makeTicket({ updated: ticket.issue.updated + 1000 })} {...props} />
      </ToastHost>,
    );
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalledTimes(2));
    // The previous editmeta stays visible while the refetch is pending.
    expect(screen.getByRole("button", { name: "Edit Components" })).toBeTruthy();
    await act(async () => {
      resolveMeta({ status: "ok", data: { fields: [LABELS] } });
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Edit Components" })).toBeNull());

    const newStatus = { ...ticket.issue.status, id: "4", name: "Waiting for customer" };
    rerender(
      <ToastHost>
        <DetailsSidebar
          ticket={makeTicket({ updated: ticket.issue.updated + 1000, status: newStatus })}
          {...props}
        />
      </ToastHost>,
    );
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalledTimes(3));
  });

  it("keeps an archived component shown and saved while editing the others", async () => {
    const archivedTicket = makeTicket({
      components: [{ id: "archived-1", name: "Legacy App" }],
    });
    const updated = makeTicket({
      components: [
        { id: "10102", name: "Dispatch App" },
        { id: "archived-1", name: "Legacy App" },
      ],
    });
    mocks.setTicketComponents.mockResolvedValueOnce(resolved(updated));
    renderSidebar(archivedTicket);
    expect((await screen.findByRole("button", { name: "Edit Components" })).textContent).toContain(
      "Legacy App",
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit Components" }));
    const legacy = screen.getByRole("checkbox", { name: "Legacy App" });
    expect(legacy.getAttribute("aria-checked")).toBe("true");
    expect(legacy.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(legacy);
    expect(legacy.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("checkbox", { name: "Dispatch App" }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(mocks.setTicketComponents).toHaveBeenCalledWith("HAL-482", ["10102", "archived-1"]);
    await screen.findByText("HAL-482 components updated");
  });

  it("shows Approvers in More fields on any status when editmeta has the field, and the switch hides it", async () => {
    const fields = [...METAS, APPROVERS_FIELD];
    const moreLabels = (root: HTMLElement) =>
      Array.from(root.querySelectorAll(".mf-dl dt")).map((dt) => dt.textContent);

    // Waiting for support, not Pending QA: Approvers is still in More fields.
    const waiting = renderSidebar(makeTicket(), { fields });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    expect(moreLabels(waiting.container)).toEqual(["Approvers"]);
    expect(screen.queryByRole("button", { name: "Edit Approvers" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More fields" }));
    expect(screen.getByRole("button", { name: "Edit Approvers" }).textContent).toBe("None");
    waiting.unmount();

    // The open state is remembered from the previous mount.
    const pending = renderSidebar(
      makeTicket({ status: { id: "8", name: "Pending QA", category: "inProgress" } }),
      { fields },
    );
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Edit Approvers" }).textContent).toBe("None");
    pending.unmount();

    const listed = renderSidebar(
      makeTicket({
        status: { id: "4", name: "In QA", category: "inProgress" },
        approvers: [PRIYA],
      }),
      { fields },
    );
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    expect(moreLabels(listed.container)).toContain("Approvers");
    expect(within(listed.container).getByText("Priya Nair")).toBeTruthy();
    listed.unmount();

    mocks.uiStore.set("ticketDetailsFields", { approvers: false });
    renderSidebar(
      makeTicket({
        status: { id: "8", name: "Pending QA", category: "inProgress" },
        approvers: [PRIYA],
      }),
      { fields },
    );
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "More fields" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit Approvers" })).toBeNull();
  });

  it("shows Approvers on a software ticket when its editmeta has the field, but not without the key", async () => {
    const software = makeTicket({
      key: "INT-12",
      spaceKey: "INT",
      requestType: null,
      status: { id: "4", name: "In QA", category: "inProgress" },
      approvers: [],
    });
    const plain = renderSidebar(
      { ...software, isRequest: false, space: null },
      { fields: [...METAS, APPROVERS_FIELD], hasApproversField: true },
    );
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "More fields" }));
    expect(screen.getByRole("button", { name: "Edit Approvers" }).textContent).toBe("None");
    plain.unmount();

    renderSidebar(
      {
        ...makeTicket({
          key: "INT-12",
          spaceKey: "INT",
          requestType: null,
          status: { id: "4", name: "In QA", category: "inProgress" },
          approvers: [PRIYA],
        }),
        isRequest: false,
        space: null,
      },
      { fields: METAS, hasApproversField: false },
    );
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "More fields" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit Approvers" })).toBeNull();
  });

  it("shows empty Request participants in a Service Management Space but not on software, and respects the switch", async () => {
    const dtLabels = (root: HTMLElement) =>
      Array.from(root.querySelectorAll(".dl dt")).map((dt) => dt.textContent);
    const emptyRequest = { requestParticipants: [] };
    const sd = renderSidebar(makeTicket(emptyRequest), {
      fields: [...METAS, PARTICIPANTS_FIELD],
    });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    expect(dtLabels(sd.container)).toContain("Request participants");
    expect(within(sd.container).getByRole("button", { name: "Edit Request participants" }).textContent).toBe(
      "None",
    );
    sd.unmount();

    const software = makeTicket({
      key: "INT-12",
      spaceKey: "INT",
      requestType: null,
      ...emptyRequest,
    });
    const plain = renderSidebar(
      { ...software, isRequest: false, space: null },
      { fields: [...METAS, PARTICIPANTS_FIELD] },
    );
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    expect(dtLabels(plain.container)).not.toContain("Request participants");
    plain.unmount();

    mocks.uiStore.set("ticketDetailsFields", { requestParticipants: false });
    const off = renderSidebar(makeTicket(emptyRequest), {
      fields: [...METAS, PARTICIPANTS_FIELD],
    });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    expect(dtLabels(off.container)).not.toContain("Request participants");
  });

  it("adds a request participant through the people picker with customers, Undo and a floating list", async () => {
    mocks.reporterUsers.mockResolvedValue({ status: "ok", data: [PRIYA] });
    const added = makeTicket({ requestParticipants: [PRIYA] });
    mocks.setTicketParticipants.mockResolvedValueOnce(resolved(added));
    const { onTicket, container } = renderSidebar(
      makeTicket({ requestParticipants: [] }),
      { fields: [...METAS, PARTICIPANTS_FIELD] },
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit Request participants" }),
    );
    const input = screen.getByLabelText("Search people");
    expect(container.querySelector(".rail-details .rp-list")).toBeNull();
    fireEvent.change(input, { target: { value: "pri" } });
    const option = await screen.findByRole("option", { name: "Priya Nair" });
    expect(option.closest(".rail-details")).toBeNull();
    expect(option.closest(".sidebar-pop")).not.toBeNull();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mocks.setTicketParticipants).toHaveBeenCalledWith(
      "HAL-482",
      "customfield_10061",
      ["priya-2"],
      [],
    );
    // Optimistic person and spinner replace the pen while saving.
    expect(screen.getByText("Priya Nair")).toBeTruthy();
    expect(container.querySelector(".dl-ico .spin")).not.toBeNull();
    await waitFor(() => expect(onTicket).toHaveBeenCalledWith(added));
    const toast = await screen.findByRole("status");
    expect(toast.textContent).toContain("HAL-482 participants added");
    mocks.setTicketParticipants.mockResolvedValueOnce(
      resolved(makeTicket({ requestParticipants: [] })),
    );
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(mocks.setTicketParticipants).toHaveBeenLastCalledWith(
        "HAL-482",
        "customfield_10061",
        [],
        ["priya-2"],
      ),
    );
  });

  it("removes a participant with an optimistic rollback and alert on failure", async () => {
    const withPerson = makeTicket({
      requestParticipants: [
        {
          accountId: "client-1",
          displayName: "Mark Daley",
          kind: "customer",
          email: null,
          avatarUrl: null,
        },
      ],
    });
    mocks.setTicketParticipants.mockResolvedValueOnce({
      status: "error",
      error: { kind: "invalid", message: "Request participants can't be changed on this ticket." },
    });
    renderSidebar(withPerson, { fields: [...METAS, PARTICIPANTS_FIELD] });
    fireEvent.click(await screen.findByRole("button", { name: "Edit Request participants" }));
    const remove = await screen.findByRole("button", { name: "Remove Mark Daley" });
    expect(remove.closest(".sidebar-pop")).not.toBeNull();
    fireEvent.click(remove);
    expect(mocks.setTicketParticipants).toHaveBeenCalledWith(
      "HAL-482",
      "customfield_10061",
      [],
      ["client-1"],
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Request participants can't be changed on this ticket.",
    );
    expect(screen.getByRole("button", { name: "Remove Mark Daley" })).toBeTruthy();
  });

  it("edits Approvers with the same picker and Undo", async () => {
    mocks.reporterUsers.mockResolvedValue({ status: "ok", data: [PRIYA] });
    const pending = makeTicket({
      status: { id: "8", name: "Pending QA", category: "inProgress" },
      approvers: [],
    });
    const updated = makeTicket({
      status: pending.issue.status,
      approvers: [PRIYA],
    });
    mocks.setTicketApprovers.mockResolvedValueOnce(resolved(updated));
    const { onTicket } = renderSidebar(pending, { fields: [...METAS, APPROVERS_FIELD] });
    fireEvent.click(await screen.findByRole("button", { name: "More fields" }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit Approvers" }));
    fireEvent.change(screen.getByLabelText("Search people"), { target: { value: "pri" } });
    fireEvent.click(await screen.findByRole("option", { name: "Priya Nair" }));
    expect(mocks.setTicketApprovers).toHaveBeenCalledWith(
      "HAL-482",
      "customfield_10050",
      ["priya-2"],
      [],
    );
    await waitFor(() => expect(onTicket).toHaveBeenCalledWith(updated));
    const toast = await screen.findByRole("status");
    expect(toast.textContent).toContain("HAL-482 approvers added");
    mocks.setTicketApprovers.mockResolvedValueOnce(resolved(pending));
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(mocks.setTicketApprovers).toHaveBeenLastCalledWith(
        "HAL-482",
        "customfield_10050",
        [],
        ["priya-2"],
      ),
    );
  });

  it("shows and edits Approvers from the returned editmeta key on a picker site", async () => {
    const pending = makeTicket({
      status: { id: "8", name: "Pending QA", category: "inProgress" },
      approvers: [PRIYA],
    });
    const empty = makeTicket({
      status: { id: "8", name: "Pending QA", category: "inProgress" },
      approvers: [],
    });
    mocks.setTicketApprovers.mockResolvedValueOnce(resolved(empty));
    const { onTicket } = renderSidebar(pending, {
      fields: [...METAS, PICKER_APPROVERS_FIELD],
    });
    fireEvent.click(await screen.findByRole("button", { name: "More fields" }));
    const edit = await screen.findByRole("button", { name: "Edit Approvers" });
    expect(edit.textContent).toContain("Priya Nair");
    fireEvent.click(edit);
    fireEvent.click(await screen.findByRole("button", { name: "Remove Priya Nair" }));
    expect(mocks.setTicketApprovers).toHaveBeenCalledWith(
      "HAL-482",
      "customfield_11300",
      [],
      ["priya-2"],
    );
    await waitFor(() => expect(onTicket).toHaveBeenCalledWith(empty));
    const toast = await screen.findByRole("status");
    expect(toast.textContent).toContain("HAL-482 approvers removed");
    mocks.setTicketApprovers.mockResolvedValueOnce(resolved(pending));
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(mocks.setTicketApprovers).toHaveBeenLastCalledWith(
        "HAL-482",
        "customfield_11300",
        ["priya-2"],
        [],
      ),
    );
  });

  it("floats Labels suggestions in a portal, keeps the row's input only, navigates with keys and returns focus", async () => {
    mocks.labelSuggestions.mockResolvedValue({ status: "ok", data: ["scanner", "scanned"] });
    const { container } = renderSidebar();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Labels" }));
    const editor = screen.getByRole("group", { name: "Edit Labels" });
    expect(editor.querySelector(".lb-chips")).toBeNull();
    const input = screen.getByLabelText("Add label");
    fireEvent.change(input, { target: { value: "sca" } });
    const option = await screen.findByRole("option", { name: "scanned" });
    expect(option.closest(".rail-details")).toBeNull();
    expect(option.closest(".sidebar-pop")).not.toBeNull();
    expect(container.querySelector(".rail .lb-suggest")).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove scanner" })?.closest(".sidebar-pop")).not.toBeNull();
    const listbox = screen.getByRole("listbox", { name: "Label suggestions" });
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.getAttribute("aria-controls")).toBe(listbox.id);
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe(option.id);
    expect(option.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mocks.setTicketLabels).toHaveBeenCalledWith("HAL-482", ["scanned"], []);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByLabelText("Add label")).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit Labels" })),
    );
  });

  it("floats Reporter and Components lists over the sidebar and closes them on an outside press", async () => {
    mocks.reporterUsers.mockResolvedValue({ status: "ok", data: [PRIYA] });
    renderSidebar();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Reporter" }));
    fireEvent.change(screen.getByLabelText("Search people"), { target: { value: "pri" } });
    const reporterOption = await screen.findByRole("option", { name: "Priya Nair" });
    expect(reporterOption.closest(".sidebar-pop")).not.toBeNull();
    expect(reporterOption.closest(".rail-details")).toBeNull();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByLabelText("Search people")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Edit Components" }));
    const filter = screen.getByLabelText("Filter Components");
    expect(filter.getAttribute("role")).toBeNull();
    expect(filter.getAttribute("aria-expanded")).toBeNull();
    expect(filter.getAttribute("aria-controls")).toBeNull();
    expect(filter.getAttribute("aria-autocomplete")).toBeNull();
    const componentOption = screen.getByRole("checkbox", { name: "Scanner Hardware" });
    expect(componentOption.closest(".sidebar-pop")).not.toBeNull();
    expect(componentOption.closest(".rail-details")).toBeNull();
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.queryByRole("checkbox", { name: "Scanner Hardware" })).toBeNull());
  });


  it("shows an app toast when a people write fails after unmount", async () => {
    let resolveSave!: (value: {
      status: "error";
      error: { kind: "invalid"; message: string };
    }) => void;
    mocks.reporterUsers.mockResolvedValue({ status: "ok", data: [PRIYA] });
    mocks.setTicketParticipants.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSave = resolve;
      }),
    );
    const { onTicket } = renderDetachable(makeTicket({ requestParticipants: [] }), [
      ...METAS,
      PARTICIPANTS_FIELD,
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Request participants" }));
    fireEvent.change(screen.getByLabelText("Search people"), { target: { value: "pri" } });
    fireEvent.click(await screen.findByRole("option", { name: "Priya Nair" }));
    fireEvent.click(screen.getByTestId("hide"));
    await act(async () => {
      resolveSave({ status: "error", error: { kind: "invalid", message: "Nope" } });
    });
    expect((await screen.findByRole("status")).textContent).toBe(
      "Couldn't save HAL-482 participants: Nope",
    );
    expect(onTicket).not.toHaveBeenCalled();
  });


  it("leaves the reporter out of Request participants suggestions", async () => {
    const reporter = makeTicket().issue.reporter as UserRef;
    mocks.reporterUsers.mockResolvedValue({ status: "ok", data: [reporter, PRIYA] });
    renderSidebar(makeTicket({ requestParticipants: [] }), {
      fields: [...METAS, PARTICIPANTS_FIELD],
    });
    fireEvent.click(await screen.findByRole("button", { name: "Edit Request participants" }));
    fireEvent.change(screen.getByLabelText("Search people"), { target: { value: "m" } });
    expect(await screen.findByRole("option", { name: "Priya Nair" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Mark Daley" })).toBeNull();
  });

  it("shows picked names when a people write returns account-id placeholders", async () => {
    mocks.reporterUsers.mockResolvedValue({ status: "ok", data: [PRIYA] });
    const placeholder = makeTicket({
      requestParticipants: [
        { ...PRIYA, displayName: PRIYA.accountId, kind: "unknown", email: null },
      ],
    });
    mocks.setTicketParticipants.mockResolvedValueOnce(resolved(placeholder));
    const { onTicket } = renderSidebar(makeTicket({ requestParticipants: [] }), {
      fields: [...METAS, PARTICIPANTS_FIELD],
    });
    fireEvent.click(await screen.findByRole("button", { name: "Edit Request participants" }));
    fireEvent.change(screen.getByLabelText("Search people"), { target: { value: "pri" } });
    fireEvent.click(await screen.findByRole("option", { name: "Priya Nair" }));
    await waitFor(() => expect(onTicket).toHaveBeenCalled());
    const updated = onTicket.mock.calls[0]?.[0] as Ticket;
    expect(updated.issue.requestParticipants[0]?.displayName).toBe("Priya Nair");
  });

  it("explains a field error from Jira when an added person is rejected and rolls back", async () => {
    mocks.reporterUsers.mockResolvedValue({ status: "ok", data: [PRIYA] });
    mocks.setTicketParticipants.mockResolvedValueOnce({
      status: "error",
      error: {
        kind: "invalid",
        message:
          "customfield_10061: Sorry, but the following usernames could not be added as participant to this request: Priya Nair",
      },
    });
    const { onTicket } = renderSidebar(makeTicket(), {
      fields: [...METAS, PARTICIPANTS_FIELD],
    });
    fireEvent.click(await screen.findByRole("button", { name: "Edit Request participants" }));
    fireEvent.change(screen.getByLabelText("Search people"), { target: { value: "pri" } });
    fireEvent.click(await screen.findByRole("option", { name: "Priya Nair" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Jira didn't accept Priya Nair as a participant",
    );
    expect(onTicket).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Remove Priya Nair" })).toBeNull();
  });

  it("selects the first people option on the first ArrowDown and links ARIA to the active option", async () => {
    const aisha: UserRef = {
      accountId: "aisha-3",
      displayName: "Aisha Khan",
      kind: "atlassian",
      email: null,
      avatarUrl: null,
    };
    mocks.reporterUsers.mockResolvedValue({ status: "ok", data: [PRIYA, aisha] });
    const reporter = renderSidebar();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Reporter" }));
    const reporterInput = screen.getByLabelText("Search people");
    expect(reporterInput.getAttribute("aria-expanded")).toBe("false");
    expect(reporterInput.getAttribute("aria-controls")).toBeNull();
    fireEvent.change(reporterInput, { target: { value: "p" } });
    const reporterList = await screen.findByRole("listbox", { name: "People" });
    expect(reporterInput.getAttribute("aria-expanded")).toBe("true");
    expect(reporterInput.getAttribute("aria-controls")).toBe(reporterList.id);
    expect(reporterInput.getAttribute("aria-activedescendant")).toBeNull();
    fireEvent.keyDown(reporterInput, { key: "ArrowDown" });
    const first = screen.getAllByRole("option")[0] as HTMLElement;
    expect(first.textContent).toContain("Priya Nair");
    expect(first.getAttribute("aria-selected")).toBe("true");
    expect(reporterInput.getAttribute("aria-activedescendant")).toBe(first.id);
    reporter.unmount();

    renderSidebar(makeTicket({ requestParticipants: [] }), {
      fields: [...METAS, PARTICIPANTS_FIELD],
    });
    fireEvent.click(await screen.findByRole("button", { name: "Edit Request participants" }));
    const peopleInput = screen.getByLabelText("Search people");
    fireEvent.change(peopleInput, { target: { value: "p" } });
    const peopleList = await screen.findByRole("listbox", { name: "People" });
    expect(peopleInput.getAttribute("aria-activedescendant")).toBeNull();
    fireEvent.keyDown(peopleInput, { key: "ArrowDown" });
    const person = within(peopleList).getAllByRole("option")[0] as HTMLElement;
    expect(person.textContent).toContain("Priya Nair");
    expect(peopleInput.getAttribute("aria-activedescendant")).toBe(person.id);
  });

  it("keeps the people editor open when the popover padding or empty list is pressed", async () => {
    renderSidebar(makeTicket(), { fields: [...METAS, PARTICIPANTS_FIELD] });
    fireEvent.click(await screen.findByRole("button", { name: "Edit Request participants" }));
    const input = screen.getByLabelText("Search people");
    const popover = document.querySelector<HTMLElement>(".sidebar-pop");
    expect(popover).not.toBeNull();
    expect(fireEvent.mouseDown(popover as HTMLElement)).toBe(false);
    expect(screen.getByLabelText("Search people")).toBe(input);
    const remove = await screen.findByRole("button", { name: "Remove Mark Daley" });
    fireEvent.mouseDown(remove);
    expect(screen.getByLabelText("Search people")).toBe(input);
  });

  it("shows No people found only once the query has at least two characters", async () => {
    mocks.reporterUsers.mockResolvedValue({ status: "ok", data: [] });
    const { unmount } = renderSidebar();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Reporter" }));
    const input = screen.getByLabelText("Search people");
    fireEvent.change(input, { target: { value: "p" } });
    await waitFor(() => expect(mocks.reporterUsers).toHaveBeenCalledWith("p"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(screen.queryByText("No people found")).toBeNull();
    fireEvent.change(input, { target: { value: "pr" } });
    await waitFor(() => expect(mocks.reporterUsers).toHaveBeenCalledWith("pr"));
    expect(await screen.findByText("No people found")).toBeTruthy();
    unmount();
  });

  it("lists More fields in editmeta order, hides empty read-only fields and excludes built-ins", async () => {
    const booking = "customfield_10070";
    const impact = "customfield_10072";
    const cascading = "customfield_10076";
    const paragraph = "customfield_10100";
    const incident = "customfield_12172";
    const defs: CustomFieldDef[] = [
      customDef(paragraph, "Backout plan", "paragraph"),
      customDef(cascading, "Product categorization", "cascading"),
      customDef(incident, "Incident manager", "user"),
      customDef(impact, "Impact", "select"),
      customDef(booking, "Booking reference", "text"),
      customDef("labels", "Labels", "labels"),
      customDef("customfield_10050", "Approvers", "multiUser"),
    ];
    const fields = [
      ...METAS,
      customMeta(booking, "Booking reference", "string"),
      customMeta(impact, "Impact", "option", {
        allowedValues: [
          { id: "102", name: "Medium" },
          { id: "103", name: "High" },
        ],
      }),
      customMeta(incident, "Incident manager", "user"),
      APPROVERS_FIELD,
    ];
    const ticket = makeTicket({
      customFields: [
        cfValue(booking, "text", "BK-2041"),
        cfValue(impact, "select", { id: "102", value: "Medium" }),
        cfValue(cascading, "cascading", { value: "Hardware", child: { value: "Scanners" } }),
      ],
    });
    const { container } = renderSidebar(ticket, { fields, customFields: defs });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "More fields" }));
    const labels = Array.from(container.querySelectorAll(".mf-dl dt")).map((dt) => dt.textContent);
    expect(labels).toEqual([
      "Booking reference",
      "Impact",
      "Incident manager",
      "Approvers",
      "Product categorization",
    ]);
    expect(labels).not.toContain("Backout plan");
    expect(labels).not.toContain("Labels");
    const cascadingRow = within(container.querySelector(".mf-dl") as HTMLElement).getByText(
      "Hardware / Scanners",
    );
    expect(cascadingRow.closest("dd")?.querySelector("button")).toBeNull();
    expect(screen.getByRole("button", { name: "Edit Incident manager" }).textContent).toBe("None");
    expect(screen.queryByRole("button", { name: "Edit Product categorization" })).toBeNull();
  });

  it("remembers whether More fields was open across mounts", async () => {
    const booking = "customfield_10070";
    const fields = [...METAS, customMeta(booking, "Booking reference", "string")];
    const defs = [customDef(booking, "Booking reference", "text")];
    const ticket = makeTicket({ customFields: [cfValue(booking, "text", "BK-2041")] });
    const first = renderSidebar(ticket, { fields, customFields: defs });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    const toggle = screen.getByRole("button", { name: "More fields" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(mocks.uiStore.get("ticketMoreFieldsOpen")).toBe(true);
    first.unmount();

    renderSidebar(ticket, { fields, customFields: defs });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    const restored = screen.getByRole("button", { name: "More fields" });
    expect(restored.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(restored);
    expect(mocks.uiStore.get("ticketMoreFieldsOpen")).toBe(false);
  });

  it("renders every supported custom field type including read-only and too-large values", async () => {
    const ids = {
      text: "cf_text",
      paragraph: "cf_paragraph",
      number: "cf_number",
      url: "cf_url",
      date: "cf_date",
      dateTime: "cf_datetime",
      select: "cf_select",
      multiSelect: "cf_multi",
      user: "cf_user",
      multiUser: "cf_multiuser",
      labels: "cf_labels",
      cascading: "cf_cascading",
      versions: "cf_versions",
      groups: "cf_groups",
      tooLarge: "cf_too_large",
    };
    const defs: CustomFieldDef[] = [
      customDef(ids.text, "Booking reference", "text"),
      customDef(ids.paragraph, "Backout plan", "paragraph"),
      customDef(ids.number, "Opportunity value", "number"),
      customDef(ids.url, "Affected URL", "url"),
      customDef(ids.date, "Target date", "date"),
      customDef(ids.dateTime, "Planned start", "dateTime"),
      customDef(ids.select, "Impact", "select"),
      customDef(ids.multiSelect, "Authorized", "multiSelect"),
      customDef(ids.user, "Incident manager", "user"),
      customDef(ids.multiUser, "Reviewers", "multiUser"),
      customDef(ids.labels, "Tags", "labels"),
      customDef(ids.cascading, "Product categorization", "cascading"),
      customDef(ids.versions, "Release versions", "versions"),
      customDef(ids.groups, "Approver groups", "groups"),
      customDef(ids.tooLarge, "Huge field", "text"),
    ];
    const fields = [
      ...METAS,
      customMeta(ids.text, "Booking reference", "string"),
      customMeta(ids.number, "Opportunity value", "number"),
      customMeta(ids.url, "Affected URL", "string"),
      customMeta(ids.date, "Target date", "date"),
      customMeta(ids.dateTime, "Planned start", "datetime"),
      customMeta(ids.select, "Impact", "option", {
        allowedValues: [{ id: "103", name: "High" }],
      }),
      customMeta(ids.multiSelect, "Authorized", "array", {
        schemaItems: "option",
        allowedValues: [
          { id: "201", name: "Safety" },
          { id: "202", name: "Site" },
        ],
      }),
      customMeta(ids.user, "Incident manager", "user"),
      customMeta(ids.multiUser, "Reviewers", "array", {
        schemaItems: "user",
        operations: ["add", "remove"],
      }),
      customMeta(ids.labels, "Tags", "array", { schemaItems: "string" }),
      customMeta(ids.tooLarge, "Huge field", "string"),
    ];
    const ticket = makeTicket({
      customFields: [
        cfValue(ids.text, "text", "BK-2041"),
        cfValue(ids.paragraph, "paragraph", {
          type: "doc",
          version: 1,
          content: [
            { type: "paragraph", content: [{ type: "text", text: "Backout steps" }] },
          ],
        }),
        cfValue(ids.number, "number", 42.5),
        cfValue(ids.url, "url", "https://portal.halden.example/x"),
        cfValue(ids.date, "date", "2027-02-01"),
        cfValue(ids.dateTime, "dateTime", "2027-01-18T12:00:00.000+0000"),
        cfValue(ids.select, "select", { id: "103", value: "High" }),
        cfValue(ids.multiSelect, "multiSelect", [
          { id: "201", value: "Safety" },
          { id: "202", value: "Site" },
        ]),
        cfValue(ids.user, "user", { accountId: "priya-2", displayName: "Priya Nair" }),
        cfValue(ids.multiUser, "multiUser", [
          { accountId: "priya-2", displayName: "Priya Nair" },
          { accountId: "aisha-3", displayName: "Aisha Khan" },
        ]),
        cfValue(ids.labels, "labels", ["alpha", "beta"]),
        cfValue(ids.cascading, "cascading", {
          value: "Hardware",
          child: { value: "Scanners" },
        }),
        cfValue(ids.versions, "versions", [{ id: "1", name: "2026.12" }]),
        cfValue(ids.groups, "groups", [{ name: "Approvers" }]),
        cfValue(ids.tooLarge, "text", null, { name: "Huge field", tooLarge: true }),
      ],
    });
    const { container } = renderSidebar(ticket, { fields, customFields: defs });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "More fields" }));
    const text = container.querySelector(".mf-dl")?.textContent ?? "";
    expect(text).toContain("BK-2041");
    expect(text).toContain("Backout steps");
    expect(text).toContain("42.5");
    expect(text).toContain("https://portal.halden.example/x");
    expect(text).toContain("1 Feb 2027");
    expect(text).toContain("18 Jan 2027");
    expect(text).toContain("High");
    expect(text).toContain("Safety");
    expect(text).toContain("Site");
    expect(text).toContain("Priya Nair");
    expect(text).toContain("Aisha Khan");
    expect(text).toContain("alpha");
    expect(text).toContain("beta");
    expect(text).toContain("Hardware / Scanners");
    expect(text).toContain("2026.12");
    expect(text).toContain("Approvers");
    expect(text).toContain("Too large to show");
    for (const name of [
      "Booking reference",
      "Opportunity value",
      "Affected URL",
      "Target date",
      "Planned start",
      "Impact",
      "Authorized",
      "Incident manager",
      "Reviewers",
      "Tags",
    ]) {
      expect(screen.getByRole("button", { name: `Edit ${name}` })).toBeTruthy();
    }
    for (const name of [
      "Backout plan",
      "Product categorization",
      "Release versions",
      "Approver groups",
      "Huge field",
    ]) {
      expect(screen.queryByRole("button", { name: `Edit ${name}` })).toBeNull();
    }
  });

  it("edits a text field inline with a spinner, Undo, and Escape cancels with focus return", async () => {
    const fieldId = "customfield_10070";
    const fields = [...METAS, customMeta(fieldId, "Booking reference", "string")];
    const defs = [customDef(fieldId, "Booking reference", "text")];
    const initial = makeTicket({ customFields: [cfValue(fieldId, "text", "BK-2041")] });
    let resolveSave!: (value: { status: "ok"; data: Ticket }) => void;
    mocks.setTicketCustomField.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSave = resolve;
      }),
    );
    const { onTicket, container } = renderSidebar(initial, { fields, customFields: defs });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "More fields" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Booking reference" }));
    const input = screen.getByLabelText("Booking reference");
    fireEvent.change(input, { target: { value: "BK-9000" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mocks.setTicketCustomField).toHaveBeenCalledWith("HAL-482", fieldId, {
      valueJson: JSON.stringify("BK-9000"),
      add: [],
      remove: [],
    });
    expect(container.querySelector(".mf-dl .dl-ico .spin")).not.toBeNull();
    expect(screen.getByText("BK-9000")).toBeTruthy();
    const updated = makeTicket({ customFields: [cfValue(fieldId, "text", "BK-9000")] });
    await act(async () => {
      resolveSave({ status: "ok", data: updated });
    });
    await waitFor(() => expect(onTicket).toHaveBeenCalledWith(updated));
    const toast = await screen.findByRole("status");
    expect(toast.textContent).toContain("HAL-482 Booking reference updated");
    mocks.setTicketCustomField.mockResolvedValueOnce(resolved(initial));
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(mocks.setTicketCustomField).toHaveBeenLastCalledWith("HAL-482", fieldId, {
        valueJson: JSON.stringify("BK-2041"),
        add: [],
        remove: [],
        expectedJson: JSON.stringify("BK-9000"),
      }),
    );

    mocks.setTicketCustomField.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Edit Booking reference" }));
    const cancelInput = screen.getByLabelText("Booking reference");
    fireEvent.change(cancelInput, { target: { value: "Never" } });
    fireEvent.keyDown(cancelInput, { key: "Escape" });
    expect(mocks.setTicketCustomField).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Booking reference")).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Edit Booking reference" }),
      ),
    );
  });

  it("writes number, URL, date and date-time values in their Jira shapes", async () => {
    const fields = [
      ...METAS,
      customMeta("cf_number", "Opportunity value", "number"),
      customMeta("cf_url", "Affected URL", "string"),
      customMeta("cf_date", "Target date", "date"),
      customMeta("cf_datetime", "Planned start", "datetime"),
    ];
    const defs = [
      customDef("cf_number", "Opportunity value", "number"),
      customDef("cf_url", "Affected URL", "url"),
      customDef("cf_date", "Target date", "date"),
      customDef("cf_datetime", "Planned start", "dateTime"),
    ];
    const ticket = makeTicket({
      customFields: [
        cfValue("cf_number", "number", 1),
        cfValue("cf_url", "url", "https://old.example/"),
        cfValue("cf_date", "date", "2027-01-01"),
        cfValue("cf_datetime", "dateTime", "2027-01-01T09:00:00.000+0000"),
      ],
    });
    mocks.setTicketCustomField.mockResolvedValue(resolved(ticket));
    renderSidebar(ticket, { fields, customFields: defs });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "More fields" }));
    const write = (name: string, value: string) => {
      fireEvent.click(screen.getByRole("button", { name: `Edit ${name}` }));
      const input = screen.getByLabelText(name);
      fireEvent.change(input, { target: { value } });
      fireEvent.keyDown(input, { key: "Enter" });
    };
    write("Opportunity value", "42.5");
    expect(mocks.setTicketCustomField).toHaveBeenLastCalledWith("HAL-482", "cf_number", {
      valueJson: "42.5",
      add: [],
      remove: [],
    });
    write("Affected URL", "https://portal.halden.example/new");
    expect(mocks.setTicketCustomField).toHaveBeenLastCalledWith("HAL-482", "cf_url", {
      valueJson: JSON.stringify("https://portal.halden.example/new"),
      add: [],
      remove: [],
    });
    write("Target date", "2027-03-04");
    expect(mocks.setTicketCustomField).toHaveBeenLastCalledWith("HAL-482", "cf_date", {
      valueJson: JSON.stringify("2027-03-04"),
      add: [],
      remove: [],
    });
    write("Planned start", "2027-03-04T10:15:00");
    const lastCall = mocks.setTicketCustomField.mock.calls.at(-1) as [
      string,
      string,
      { valueJson: string },
    ];
    expect(lastCall[0]).toBe("HAL-482");
    expect(lastCall[1]).toBe("cf_datetime");
    const written = JSON.parse(lastCall[2].valueJson) as string;
    const offsetMinutes = -new Date(2027, 2, 4, 10, 15, 0).getTimezoneOffset();
    const offset =
      (offsetMinutes >= 0 ? "+" : "-") +
      String(Math.floor(Math.abs(offsetMinutes) / 60)).padStart(2, "0") +
      String(Math.abs(offsetMinutes) % 60).padStart(2, "0");
    expect(written).toBe(`2027-03-04T10:15:00.000${offset}`);
    expect(parseJiraDateTimeMs(written)).toBe(new Date(2027, 2, 4, 10, 15, 0).getTime());
  });

  it("picks a select option with SidebarPopover, writes the id, Undoes and cancels on Escape", async () => {
    const fieldId = "customfield_10072";
    const fields = [
      ...METAS,
      customMeta(fieldId, "Impact", "option", {
        allowedValues: [
          { id: "102", name: "Medium" },
          { id: "103", name: "High" },
        ],
      }),
    ];
    const defs = [customDef(fieldId, "Impact", "select")];
    const initial = makeTicket({
      customFields: [cfValue(fieldId, "select", { id: "102", value: "Medium" })],
    });
    const updated = makeTicket({
      customFields: [cfValue(fieldId, "select", { id: "103", value: "High" })],
    });
    mocks.setTicketCustomField.mockResolvedValueOnce(resolved(updated));
    renderSidebar(initial, { fields, customFields: defs });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "More fields" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Impact" }));
    const listbox = screen.getByRole("listbox", { name: "Impact" });
    expect(listbox.closest(".sidebar-pop")).not.toBeNull();
    fireEvent.click(within(listbox).getByRole("option", { name: "High" }));
    expect(mocks.setTicketCustomField).toHaveBeenCalledWith("HAL-482", fieldId, {
      valueJson: JSON.stringify({ id: "103" }),
      add: [],
      remove: [],
    });
    const toast = await screen.findByRole("status");
    mocks.setTicketCustomField.mockResolvedValueOnce(resolved(initial));
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(mocks.setTicketCustomField).toHaveBeenLastCalledWith("HAL-482", fieldId, {
        valueJson: JSON.stringify({ id: "102", value: "Medium" }),
        add: [],
        remove: [],
        expectedJson: JSON.stringify({ id: "103" }),
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit Impact" }));
    fireEvent.keyDown(screen.getByRole("group", { name: "Edit Impact" }), { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "Impact" })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit Impact" })),
    );
  });

  it("edits multi-select checkboxes with SidebarPopover, writes ids, Undoes and cancels on Escape", async () => {
    const fieldId = "customfield_10073";
    const fields = [
      ...METAS,
      customMeta(fieldId, "Authorized", "array", {
        schemaItems: "option",
        allowedValues: [
          { id: "201", name: "Safety" },
          { id: "202", name: "Site" },
          { id: "203", name: "Environmental" },
        ],
      }),
    ];
    const defs = [customDef(fieldId, "Authorized", "multiSelect")];
    const initial = makeTicket({
      customFields: [
        cfValue(fieldId, "multiSelect", [
          { id: "201", value: "Safety" },
          { id: "203", value: "Environmental" },
        ]),
      ],
    });
    mocks.setTicketCustomField.mockResolvedValue(resolved(initial));
    renderSidebar(initial, { fields, customFields: defs });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "More fields" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Authorized" }));
    const site = screen.getByRole("checkbox", { name: "Site" });
    expect(site.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(site);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(mocks.setTicketCustomField).toHaveBeenCalledWith("HAL-482", fieldId, {
      valueJson: JSON.stringify([{ id: "201" }, { id: "202" }, { id: "203" }]),
      add: [],
      remove: [],
    });
    const toast = await screen.findByRole("status");
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(mocks.setTicketCustomField).toHaveBeenLastCalledWith("HAL-482", fieldId, {
        valueJson: JSON.stringify([
          { id: "201", value: "Safety" },
          { id: "203", value: "Environmental" },
        ]),
        add: [],
        remove: [],
        expectedJson: JSON.stringify([{ id: "201" }, { id: "202" }, { id: "203" }]),
      }),
    );

    mocks.setTicketCustomField.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Edit Authorized" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Site" }));
    fireEvent.keyDown(screen.getByRole("group", { name: "Edit Authorized" }), { key: "Escape" });
    expect(mocks.setTicketCustomField).not.toHaveBeenCalled();
    expect(screen.queryByRole("checkbox", { name: "Site" })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Edit Authorized" }),
      ),
    );
  });

  it("edits a single user picker and a multi-user picker with add/remove and Undo", async () => {
    const userField = "customfield_12172";
    const multiField = "customfield_10079";
    const fields = [
      ...METAS,
      customMeta(userField, "Incident manager", "user"),
      customMeta(multiField, "Reviewers", "array", {
        schemaItems: "user",
        operations: ["add", "remove", "set"],
      }),
    ];
    const defs = [
      customDef(userField, "Incident manager", "user"),
      customDef(multiField, "Reviewers", "multiUser"),
    ];
    const initial = makeTicket({
      customFields: [
        cfValue(multiField, "multiUser", [
          { accountId: "priya-2", displayName: "Priya Nair", avatarUrl: null },
        ]),
      ],
    });
    mocks.reporterUsers.mockResolvedValue({ status: "ok", data: [PRIYA, AISHA] });
    mocks.setTicketCustomField.mockResolvedValue(resolved(initial));
    renderSidebar(initial, { fields, customFields: defs });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "More fields" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Incident manager" }));
    const userInput = screen.getByLabelText("Search people");
    fireEvent.change(userInput, { target: { value: "pri" } });
    fireEvent.click(await screen.findByRole("option", { name: "Priya Nair" }));
    expect(mocks.reporterUsers).toHaveBeenCalledWith("pri");
    expect(mocks.assignableUsers).not.toHaveBeenCalled();
    expect(mocks.setTicketCustomField).toHaveBeenCalledWith("HAL-482", userField, {
      valueJson: JSON.stringify({ accountId: "priya-2" }),
      add: [],
      remove: [],
    });
    const firstToast = await screen.findByRole("status");
    fireEvent.click(within(firstToast).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(mocks.setTicketCustomField).toHaveBeenLastCalledWith("HAL-482", userField, {
        valueJson: "null",
        add: [],
        remove: [],
        expectedJson: JSON.stringify({ accountId: "priya-2" }),
      }),
    );

    mocks.setTicketCustomField.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Edit Reviewers" }));
    const peopleInput = screen.getByLabelText("Search people");
    fireEvent.change(peopleInput, { target: { value: "aish" } });
    fireEvent.click(await screen.findByRole("option", { name: "Aisha Khan" }));
    expect(mocks.setTicketCustomField).toHaveBeenCalledWith("HAL-482", multiField, {
      valueJson: null,
      add: ["aisha-3"],
      remove: [],
    });
    const secondToast = await screen.findByRole("status");
    fireEvent.click(within(secondToast).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(mocks.setTicketCustomField).toHaveBeenLastCalledWith("HAL-482", multiField, {
        valueJson: null,
        add: [],
        remove: ["aisha-3"],
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Remove Priya Nair" }));
    expect(mocks.setTicketCustomField).toHaveBeenLastCalledWith("HAL-482", multiField, {
      valueJson: null,
      add: [],
      remove: ["priya-2"],
    });
  });

  it("edits labels-type custom fields through the chips popover and Undo", async () => {
    const fieldId = "customfield_10101";
    const fields = [...METAS, customMeta(fieldId, "Tags", "array", { schemaItems: "string" })];
    const defs = [customDef(fieldId, "Tags", "labels")];
    const initial = makeTicket({ customFields: [cfValue(fieldId, "labels", ["alpha", "beta"])] });
    mocks.setTicketCustomField.mockResolvedValue(resolved(initial));
    renderSidebar(initial, { fields, customFields: defs });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "More fields" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Tags" }));
    const input = screen.getByLabelText("Add Tags label");
    fireEvent.change(input, { target: { value: "gamma" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(within(screen.getByText("gamma").closest(".chip") as HTMLElement).getByRole("button")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(mocks.setTicketCustomField).toHaveBeenCalledWith("HAL-482", fieldId, {
      valueJson: JSON.stringify(["alpha", "beta", "gamma"]),
      add: [],
      remove: [],
    });
    const toast = await screen.findByRole("status");
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(mocks.setTicketCustomField).toHaveBeenLastCalledWith("HAL-482", fieldId, {
        valueJson: JSON.stringify(["alpha", "beta"]),
        add: [],
        remove: [],
        expectedJson: JSON.stringify(["alpha", "beta", "gamma"]),
      }),
    );
  });

  it("shows cached custom values with their names offline and hides unsupported kinds", () => {
    mocks.ticketFields.mockReturnValue(new Promise(() => {}));
    const fieldId = "customfield_10070";
    const hiddenValue = {
      ...cfValue("customfield_hidden", "text", "Secret", { name: "Hidden field" }),
      kind: "mystery" as CustomFieldValue["kind"],
    };
    const ticket = makeTicket({
      customFields: [
        cfValue(fieldId, "text", "Cached text", { name: "Booking reference" }),
        cfValue("customfield_big", "text", null, { name: "Huge field", tooLarge: true }),
        hiddenValue,
      ],
    });
    renderSidebar(ticket);
    fireEvent.click(screen.getByRole("button", { name: "More fields" }));
    expect(screen.getByText("Booking reference")).toBeTruthy();
    expect(screen.getByText("Cached text")).toBeTruthy();
    expect(screen.getByText("Huge field")).toBeTruthy();
    expect(screen.getByText("Too large to show")).toBeTruthy();
    expect(screen.queryByText("Hidden field")).toBeNull();
    expect(screen.queryByText("Secret")).toBeNull();
    expect(screen.queryByRole("button", { name: `Edit ${fieldId}` })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit Huge field" })).toBeNull();
  });

  it("keeps a select field's archived current option visible and loses it only after picking another", async () => {
    const fieldId = "cf_select";
    const fields = [
      ...METAS,
      customMeta(fieldId, "Impact", "option", {
        allowedValues: [{ id: "103", name: "High" }],
      }),
    ];
    const defs = [customDef(fieldId, "Impact", "select")];
    const initial = makeTicket({
      customFields: [
        cfValue(fieldId, "select", { id: "200", value: "Legacy" }, { name: "Impact" }),
      ],
    });
    const updated = makeTicket({
      customFields: [cfValue(fieldId, "select", { id: "103", value: "High" }, { name: "Impact" })],
    });
    mocks.setTicketCustomField.mockResolvedValueOnce(resolved(updated));
    renderSidebar(initial, { fields, customFields: defs });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "More fields" }));
    expect(screen.getByRole("button", { name: "Edit Impact" }).textContent).toBe("Legacy");
    fireEvent.click(screen.getByRole("button", { name: "Edit Impact" }));
    const archived = screen.getByRole("option", { name: /Legacy/ });
    expect(archived.getAttribute("title")).toBe("Archived");
    // Picking the current archived option changes nothing.
    fireEvent.click(archived);
    expect(mocks.setTicketCustomField).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Edit Impact" }).textContent).toBe("Legacy");

    fireEvent.click(screen.getByRole("button", { name: "Edit Impact" }));
    fireEvent.click(screen.getByRole("option", { name: "High" }));
    expect(mocks.setTicketCustomField).toHaveBeenCalledWith("HAL-482", fieldId, {
      valueJson: JSON.stringify({ id: "103" }),
      add: [],
      remove: [],
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Edit Impact" }).textContent).toBe("High"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit Impact" }));
    const listbox = screen.getByRole("listbox", { name: "Impact" });
    expect(within(listbox).queryByRole("option", { name: /Legacy/ })).toBeNull();
  });

  it("carries archived multi-select options checked and disabled when saving another change", async () => {
    const fieldId = "cf_multi";
    const fields = [
      ...METAS,
      customMeta(fieldId, "Authorized", "array", {
        schemaItems: "option",
        allowedValues: [
          { id: "201", name: "Safety" },
          { id: "202", name: "Site" },
        ],
      }),
    ];
    const defs = [customDef(fieldId, "Authorized", "multiSelect")];
    const initial = makeTicket({
      customFields: [
        cfValue(
          fieldId,
          "multiSelect",
          [
            { id: "200", value: "Legacy" },
            { id: "201", value: "Safety" },
          ],
          { name: "Authorized" },
        ),
      ],
    });
    mocks.setTicketCustomField.mockResolvedValue(resolved(initial));
    renderSidebar(initial, { fields, customFields: defs });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "More fields" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Authorized" }));
    const legacy = screen.getByRole("checkbox", { name: "Legacy" });
    expect(legacy.getAttribute("aria-checked")).toBe("true");
    expect(legacy.getAttribute("aria-disabled")).toBe("true");
    expect(legacy.getAttribute("title")).toBe("Archived");
    fireEvent.click(legacy);
    expect(legacy.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("checkbox", { name: "Site" }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    const written = JSON.stringify([{ id: "201" }, { id: "202" }, { id: "200" }]);
    expect(mocks.setTicketCustomField).toHaveBeenCalledWith("HAL-482", fieldId, {
      valueJson: written,
      add: [],
      remove: [],
    });
    const toast = await screen.findByRole("status");
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(mocks.setTicketCustomField).toHaveBeenLastCalledWith("HAL-482", fieldId, {
        valueJson: JSON.stringify([
          { id: "200", value: "Legacy" },
          { id: "201", value: "Safety" },
        ]),
        add: [],
        remove: [],
        expectedJson: written,
      }),
    );
  });

  it("validates number input strictly without writing invalid text and clears empty to null", async () => {
    const fieldId = "cf_number";
    const fields = [...METAS, customMeta(fieldId, "Opportunity value", "number")];
    const defs = [customDef(fieldId, "Opportunity value", "number")];
    const initial = makeTicket({
      customFields: [cfValue(fieldId, "number", 1, { name: "Opportunity value" })],
    });
    mocks.setTicketCustomField.mockResolvedValue(resolved(initial));
    renderSidebar(initial, { fields, customFields: defs });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "More fields" }));
    const openAndType = (value: string) => {
      fireEvent.click(screen.getByRole("button", { name: "Edit Opportunity value" }));
      const input = screen.getByLabelText("Opportunity value");
      expect(input.getAttribute("type")).toBe("text");
      expect(input.getAttribute("inputmode")).toBe("decimal");
      fireEvent.change(input, { target: { value } });
      fireEvent.keyDown(input, { key: "Enter" });
    };

    for (const invalid of ["12,5", " 12", "0x10", "Infinity", "1.", "1e"]) {
      openAndType(invalid);
      expect((await screen.findByRole("alert")).textContent).toBe(
        "Enter a number for Opportunity value.",
      );
      expect(mocks.setTicketCustomField).not.toHaveBeenCalled();
    }

    openAndType("1e3");
    expect(mocks.setTicketCustomField).toHaveBeenLastCalledWith("HAL-482", fieldId, {
      valueJson: "1000",
      add: [],
      remove: [],
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Edit Opportunity value" }).getAttribute("aria-busy"),
      ).toBeNull(),
    );
    openAndType("");
    expect(mocks.setTicketCustomField).toHaveBeenLastCalledWith("HAL-482", fieldId, {
      valueJson: "null",
      add: [],
      remove: [],
    });
  });

  it("renders http and https URL values as external links and other values as plain text", async () => {
    const urlId = "cf_url";
    const badId = "cf_bad_url";
    const fields = [...METAS, customMeta(urlId, "Affected URL", "string")];
    const defs = [
      customDef(urlId, "Affected URL", "url"),
      customDef(badId, "Bad URL", "url"),
    ];
    const ticket = makeTicket({
      customFields: [
        cfValue(urlId, "url", "https://portal.halden.example/x", { name: "Affected URL" }),
        cfValue(badId, "url", "ftp://files.example/x", { name: "Bad URL" }),
      ],
    });
    renderSidebar(ticket, { fields, customFields: defs });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "More fields" }));
    const link = screen.getByRole("link", { name: "https://portal.halden.example/x" });
    fireEvent.click(link);
    expect(mocks.openExternal).toHaveBeenCalledWith("https://portal.halden.example/x");
    expect(screen.getByRole("button", { name: "Edit Affected URL" })).toBeTruthy();
    expect(screen.getByText("ftp://files.example/x")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "ftp://files.example/x" })).toBeNull();
  });

  it("maps Jira customfield key errors to the field name", async () => {
    const fieldId = "customfield_10070";
    const fields = [...METAS, customMeta(fieldId, "Booking reference", "string")];
    const defs = [customDef(fieldId, "Booking reference", "text")];
    const initial = makeTicket({
      customFields: [cfValue(fieldId, "text", "BK-2041", { name: "Booking reference" })],
    });
    mocks.setTicketCustomField.mockResolvedValueOnce({
      status: "error",
      error: {
        kind: "invalid",
        message: "other: problem; customfield_10070: That value isn't available.",
      },
    });
    renderSidebar(initial, { fields, customFields: defs });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "More fields" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Booking reference" }));
    const input = screen.getByLabelText("Booking reference");
    fireEvent.change(input, { target: { value: "BK-9000" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("other: problem; Booking reference: That value isn't available.");
    expect(alert.textContent).not.toContain(fieldId);
  });

  it("maps Jira customfield keys in Undo failure toasts to the field name", async () => {
    const fieldId = "customfield_10070";
    const fields = [...METAS, customMeta(fieldId, "Booking reference", "string")];
    const defs = [customDef(fieldId, "Booking reference", "text")];
    const initial = makeTicket({
      customFields: [cfValue(fieldId, "text", "BK-2041", { name: "Booking reference" })],
    });
    const updated = makeTicket({
      customFields: [cfValue(fieldId, "text", "BK-9000", { name: "Booking reference" })],
    });
    mocks.setTicketCustomField
      .mockResolvedValueOnce(resolved(updated))
      .mockResolvedValueOnce({
        status: "error",
        error: {
          kind: "invalid",
          message: "customfield_10070: That value isn't available.",
        },
      });
    renderSidebar(initial, { fields, customFields: defs });
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "More fields" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Booking reference" }));
    const input = screen.getByLabelText("Booking reference");
    fireEvent.change(input, { target: { value: "BK-9000" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const toast = await screen.findByRole("status");
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    expect(
      await screen.findByText("Couldn't undo HAL-482: Booking reference: That value isn't available."),
    ).toBeTruthy();
  });

  it("parses Jira's no-colon date-time offset explicitly", () => {
    const utc = Date.UTC(2027, 2, 4, 10, 15, 0, 0);
    expect(parseJiraDateTimeMs("2027-03-04T10:15:00.000+0000")).toBe(utc);
    expect(parseJiraDateTimeMs("2027-03-04T11:15:00.000+0100")).toBe(utc);
    expect(parseJiraDateTimeMs("2027-03-04T05:15:00.000-0500")).toBe(utc);
    expect(parseJiraDateTimeMs("2027-03-04T10:15:00")).toBeNull();
  });

  it("renders More fields in its stored state without an opening transition on first paint", () => {
    mocks.uiStore.set("ticketMoreFieldsOpen", true);
    mocks.uiReady = false;
    let frame: FrameRequestCallback | null = null;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frame = callback;
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const { container, rerender } = render(
      <MoreFieldsSection>
        <span>Stored body</span>
      </MoreFieldsSection>,
    );
    expect(container.querySelector(".mf")).toBeNull();
    mocks.uiReady = true;
    rerender(
      <MoreFieldsSection>
        <span>Stored body</span>
      </MoreFieldsSection>,
    );
    const root = container.querySelector(".mf") as HTMLElement;
    expect(root).not.toBeNull();
    expect(root.className).not.toContain("mf-anim");
    expect(
      container.querySelector(".mf-toggle")?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(container.querySelector(".mf-body")?.getAttribute("data-open")).toBe("true");
    expect(screen.getByText("Stored body")).toBeTruthy();
    act(() => {
      frame?.(0);
    });
    expect(container.querySelector(".mf")?.className).toContain("mf-anim");
  });

  it("ignores optimistic updates after the sidebar unmounts", async () => {
    const fieldId = "customfield_10070";
    const fields = [...METAS, customMeta(fieldId, "Booking reference", "string")];
    const defs = [customDef(fieldId, "Booking reference", "text")];
    const initial = makeTicket({
      customFields: [cfValue(fieldId, "text", "BK-2041", { name: "Booking reference" })],
    });
    let resolveSave!: (value: { status: "ok"; data: Ticket }) => void;
    mocks.setTicketCustomField.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSave = resolve;
      }),
    );
    const rendered = renderDetachable(initial, fields, defs);
    await waitFor(() => expect(mocks.ticketFields).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "More fields" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Booking reference" }));
    const input = screen.getByLabelText("Booking reference");
    fireEvent.change(input, { target: { value: "BK-9000" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    fireEvent.click(screen.getByTestId("hide"));
    const updated = makeTicket({
      customFields: [cfValue(fieldId, "text", "BK-9000", { name: "Booking reference" })],
    });
    await act(async () => {
      resolveSave({ status: "ok", data: updated });
    });
    expect(errors).not.toHaveBeenCalled();
    expect(rendered.onTicket).not.toHaveBeenCalled();
  });

});
