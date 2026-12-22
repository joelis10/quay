import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  ImageUpload,
  AiOverview,
  CommandError,
  QuickActionChange,
  QuickActionPlan,
  QuickActionPreset,
  QuickActionResult,
  Ticket,
  TicketAiState,
  TidyUpResult,
} from "../../bindings";
import {
  deferred,
  flushPromises,
  makeTicket,
  PRIORITY_LOW,
  PRIYA,
  STATUS_PROGRESS,
} from "./testFixtures";

const mocks = vi.hoisted(() => ({
  ticketTransitions: vi.fn(),
  ticketPriorities: vi.fn(),
  assignableUsers: vi.fn(),
  transitionTicket: vi.fn(),
  assignTicket: vi.fn(),
  setTicketPriority: vi.fn(),
  addCommentAdf: vi.fn(),
  addCommentWithImages: vi.fn(),
  openInJira: vi.fn(),
  quickActions: vi.fn(),
  saveQuickActions: vi.fn(),
  uiState: vi.fn(),
  setUiState: vi.fn(),
  planQuickAction: vi.fn(),
  runQuickAction: vi.fn(),
  undoQuickAction: vi.fn(),
  quickActionPeople: vi.fn(),
  quickActionStatuses: vi.fn(),
  quickActionPriorities: vi.fn(),
  quickActionResolutions: vi.fn(),
  quickActionUserFields: vi.fn(),
  spaces: vi.fn(),
  listenCache: vi.fn(),
  aiOverview: vi.fn(),
  aiTicketState: vi.fn(),
  aiTidyTones: vi.fn(),
  aiTidy: vi.fn(),
  aiCancel: vi.fn(),
}));

vi.mock("../../bindings", () => ({
  commands: mocks,
  events: { cacheChanged: { listen: mocks.listenCache } },
}));

import { resetAiStoreForTests } from "../../ai/request";
import { resetUiStateStoreForTests } from "../../data/hooks";
import { ToastHost } from "../../shell/Toast";
import { adfPlainText } from "../editor/convert";
import { Composer } from "./Composer";

type Result<T> = { status: "ok"; data: T } | { status: "error"; error: CommandError };

async function settle() {
  await act(async () => {
    await flushPromises();
  });
}

function messageBox(): HTMLElement {
  return screen.getByRole("textbox", { name: "Message" });
}

function pasteMessage(text: string, html = "") {
  fireEvent.paste(messageBox(), {
    clipboardData: {
      getData: (type: string) => {
        if (type === "text/html") return html;
        if (type === "text/plain") return text;
        return "";
      },
    },
  });
}

function pasteFiles(files: File[], text = "", html = "") {
  fireEvent.paste(messageBox(), {
    clipboardData: {
      files,
      getData: (type: string) => {
        if (type === "text/html") return html;
        if (type === "text/plain") return text;
        return "";
      },
    },
  });
}

function pngFile(name = "shot.png", byteArrays: number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]): File {
  const bytes = new Uint8Array(byteArrays);
  const file = new File([bytes], name, { type: "image/png" });
  if (typeof file.arrayBuffer !== "function") {
    Object.defineProperty(file, "arrayBuffer", {
      value: async () => bytes.buffer.slice(0),
    });
  }
  return file;
}

function stubImageEnvironment(options: { naturalWidth?: number; naturalHeight?: number } = {}) {
  const createObjectURL = vi.fn(() => `blob:mock-${createObjectURL.mock.calls.length}`);
  const revokeObjectURL = vi.fn();
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    writable: true,
    value: createObjectURL,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    writable: true,
    value: revokeObjectURL,
  });
  class MockImage {
    naturalWidth = options.naturalWidth ?? 64;
    naturalHeight = options.naturalHeight ?? 48;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_value: string) {
      setTimeout(() => this.onload?.(), 0);
    }
  }
  const originalImage = globalThis.Image;
  vi.stubGlobal("Image", MockImage);
  return {
    createObjectURL,
    revokeObjectURL,
    restore: () => {
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        writable: true,
        value: originalCreate,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        configurable: true,
        writable: true,
        value: originalRevoke,
      });
      vi.stubGlobal("Image", originalImage);
    },
  };
}

function replaceMessage(text: string) {
  fireEvent.keyDown(messageBox(), { key: "a", metaKey: true });
  pasteMessage(text);
}

function messageText(): string {
  return messageBox().textContent ?? "";
}

function setEditorContentWidth(width: number): void {
  Object.defineProperty(messageBox(), "clientWidth", {
    configurable: true,
    value: width,
  });
}

function pointerEvent(type: string, clientX: number, pointerId = 1): MouseEvent {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX,
    button: 0,
  });
  Object.defineProperty(event, "pointerId", { value: pointerId });
  return event;
}

function imageDragTransfer(files: File[]): DataTransfer {
  return {
    types: ["Files"],
    files,
    items: files.map((file) => ({
      kind: "file" as const,
      type: file.type,
      getAsFile: () => file,
    })),
  } as unknown as DataTransfer;
}

function adfOf(call: unknown[] | undefined, index = 1): unknown {
  return JSON.parse(String(call?.[index] ?? ""));
}

const WAIT_CHANGE: QuickActionChange = { kind: "status", status: "Waiting for customer" };
const SEND_PRESET: QuickActionPreset = {
  id: "wait",
  name: "Send and wait for customer",
  changes: [WAIT_CHANGE],
  showIn: { send: true, pots: false, actions: true },
  spaces: { all: true, keys: [] },
};
const POT_ONLY: QuickActionPreset = {
  id: "take",
  name: "I'll take it",
  changes: [{ kind: "assignee", assignee: { kind: "me" } }],
  showIn: { send: false, pots: true, actions: true },
  spaces: { all: true, keys: [] },
};
const OTHER_SPACE: QuickActionPreset = {
  id: "brt",
  name: "For Brightwell only",
  changes: [{ kind: "priority", priority: "High" }],
  showIn: { send: true, pots: false, actions: true },
  spaces: { all: false, keys: ["BRT"] },
};

const EMPTY_PLAN: QuickActionPlan = {
  ticketKey: "REQ-1",
  presetId: SEND_PRESET.id,
  presetName: SEND_PRESET.name,
  blockedReason: null,
  asks: [],
  needsFields: [],
  steps: [{ change: WAIT_CHANGE, outcome: { kind: "apply", summary: "moved to Waiting for customer" } }],
};

const OK_RESULT: QuickActionResult = {
  ticketKey: "REQ-1",
  presetId: SEND_PRESET.id,
  presetName: SEND_PRESET.name,
  comment: { added: true, public: true, error: null },
  steps: [
    {
      change: WAIT_CHANGE,
      status: "applied",
      message: "moved to Waiting for customer",
    },
  ],
  failed: null,
  undoToken: "undo-1",
  ticket: makeTicket({ key: "REQ-1", status: STATUS_PROGRESS }),
};

async function fillAndChoosePreset(name = "Send and wait for customer") {
  pasteMessage("Hello there");
  fireEvent.click(screen.getByRole("button", { name: "Send and more" }));
  const menu = await screen.findByRole("menu", { name: "Send and" });
  fireEvent.click(await within(menu).findByRole("menuitem", { name: new RegExp(name) }));
}

beforeEach(() => {
  vi.resetAllMocks();
  resetUiStateStoreForTests();
  resetAiStoreForTests();
  mocks.aiOverview.mockResolvedValue({
    status: "error",
    error: { kind: "notConnected", message: "" },
  });
  mocks.aiTicketState.mockResolvedValue({
    status: "error",
    error: { kind: "notConnected", message: "" },
  });
  mocks.aiTidyTones.mockResolvedValue({ status: "ok", data: ["friendly"] });
  mocks.aiTidy.mockResolvedValue({
    status: "ok",
    data: { text: "", tone: "friendly", cached: false, sent: "" },
  });
  mocks.aiCancel.mockResolvedValue({ status: "ok", data: null });
  mocks.addCommentAdf.mockResolvedValue({
    status: "ok",
    data: makeTicket({ key: "REQ-1", status: STATUS_PROGRESS }),
  } satisfies Result<Ticket>);
  mocks.quickActions.mockResolvedValue({
    status: "ok",
    data: { version: 2, presets: [SEND_PRESET, POT_ONLY, OTHER_SPACE] },
  });
  mocks.saveQuickActions.mockImplementation((data: unknown) =>
    Promise.resolve({ status: "ok", data }),
  );
  mocks.uiState.mockResolvedValue({ status: "ok", data: null });
  mocks.setUiState.mockResolvedValue({ status: "ok", data: null });
  mocks.planQuickAction.mockResolvedValue({ status: "ok", data: EMPTY_PLAN });
  mocks.runQuickAction.mockResolvedValue({ status: "ok", data: OK_RESULT });
  mocks.undoQuickAction.mockResolvedValue({
    status: "ok",
    data: {
      ticketKey: "REQ-1",
      restored: ["status"],
      skipped: [],
      failed: null,
      commentKept: true,
      ticket: makeTicket({ key: "REQ-1" }),
    },
  });
  mocks.quickActionPeople.mockResolvedValue({ status: "ok", data: [PRIYA] });
  mocks.quickActionStatuses.mockResolvedValue({ status: "ok", data: [] });
  mocks.quickActionPriorities.mockResolvedValue({ status: "ok", data: [] });
  mocks.quickActionResolutions.mockResolvedValue({
    status: "ok",
    data: [{ id: "1", name: "Done" }],
  });
  mocks.quickActionUserFields.mockResolvedValue({ status: "ok", data: [] });
  mocks.openInJira.mockResolvedValue({ status: "ok", data: null });
  mocks.spaces.mockResolvedValue({ status: "ok", data: [] });
  mocks.listenCache.mockResolvedValue(() => {});
});

describe("Composer", () => {
  it("renders the reply modes on requests and does not write on mount", () => {
    const ticket = makeTicket({ key: "REQ-1" });
    const { container } = render(<Composer ticket={ticket} onTicket={vi.fn()} />);
    const composer = container.querySelector(".composer");
    expect(composer).not.toBeNull();
    expect(composer?.classList.contains("internal")).toBe(false);
    const reply = screen.getByRole<HTMLButtonElement>("button", { name: "Reply" });
    const note = screen.getByRole<HTMLButtonElement>("button", { name: "Internal note" });
    expect(reply.getAttribute("aria-pressed")).toBe("true");
    expect(note.getAttribute("aria-pressed")).toBe("false");
    const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
    expect(send.className).toContain("btn primary sm");
    expect(send.disabled).toBe(true);
    expect(container.querySelector(".split")?.querySelectorAll("button")).toHaveLength(2);
    const more = container.querySelector(".split [aria-haspopup]");
    expect(more).not.toBeNull();
    expect(more?.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("textbox", { name: "Message" })).toBeTruthy();
    expect(mocks.addCommentAdf).not.toHaveBeenCalled();
  });

  it("shows the reply modes for a service-desk ticket without a request type", () => {
    const ticket = makeTicket({ key: "OLD-1" });
    ticket.issue.requestType = null;
    const { container } = render(<Composer ticket={ticket} onTicket={vi.fn()} />);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Reply" })).toBeTruthy();
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Internal note" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: "Internal note" }));
    expect(container.querySelector(".composer")?.classList.contains("internal")).toBe(true);
    expect(screen.getByText("Write an internal note")).toBeTruthy();
  });

  it("switches to an internal note with the amber tint and Add note label", () => {
    const { container } = render(
      <Composer ticket={makeTicket({ key: "REQ-2" })} onTicket={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: "Internal note" }));
    expect(container.querySelector(".composer")?.classList.contains("internal")).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add note" })).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Internal note" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: "Reply" }));
    expect(container.querySelector(".composer")?.classList.contains("internal")).toBe(false);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" })).toBeTruthy();
  });

  it("uses a Comment placeholder and Comment button on non-request issues", async () => {
    const ticket = makeTicket({ key: "ISS-1", isRequest: false });
    const onTicket = vi.fn();
    const fresh = makeTicket({ key: "ISS-1", isRequest: false, priority: PRIORITY_LOW });
    mocks.addCommentAdf.mockResolvedValue({ status: "ok", data: fresh });
    const { container } = render(<Composer ticket={ticket} onTicket={onTicket} />);
    expect(container.querySelector(".seg")).toBeNull();
    expect(messageBox().getAttribute("aria-placeholder")).toBe("Write a comment");
    expect(screen.getByText("Write a comment")).toBeTruthy();
    pasteMessage("Hello");
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: "Comment" }));
    expect(mocks.addCommentAdf).toHaveBeenCalledWith("ISS-1", expect.any(String), true);
    const adf = adfOf(mocks.addCommentAdf.mock.calls[0]);
    expect(adf).toMatchObject({ type: "doc", version: 1 });
    expect(adfPlainText(adf)).toBe("Hello");
    await settle();
    expect(onTicket).toHaveBeenCalledWith(fresh);
  });

  it("sends replies publicly and internal notes privately", async () => {
    mocks.addCommentAdf.mockResolvedValue({
      status: "ok",
      data: makeTicket({ key: "REQ-3" }),
    });
    const { unmount } = render(
      <Composer ticket={makeTicket({ key: "REQ-3" })} onTicket={vi.fn()} />,
    );
    pasteMessage("Public reply");
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }));
    expect(mocks.addCommentAdf).toHaveBeenLastCalledWith("REQ-3", expect.any(String), true);
    expect(adfPlainText(adfOf(mocks.addCommentAdf.mock.calls[0]))).toBe("Public reply");
    await settle();
    unmount();

    render(<Composer ticket={makeTicket({ key: "REQ-4" })} onTicket={vi.fn()} />);
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: "Internal note" }));
    pasteMessage("Internal note");
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: "Add note" }));
    expect(mocks.addCommentAdf).toHaveBeenLastCalledWith("REQ-4", expect.any(String), false);
    expect(adfPlainText(adfOf(mocks.addCommentAdf.mock.calls[1]))).toBe("Internal note");
  });

  it("disables Send for empty and whitespace-only text", () => {
    render(<Composer ticket={makeTicket({ key: "REQ-5" })} onTicket={vi.fn()} />);
    const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
    expect(send.disabled).toBe(true);
    pasteMessage("   \n  ");
    expect(send.disabled).toBe(true);
    replaceMessage("Hello");
    expect(send.disabled).toBe(false);
  });

  it("sends with Meta+Enter and Ctrl+Enter, but not plain Enter", async () => {
    render(<Composer ticket={makeTicket({ key: "REQ-6" })} onTicket={vi.fn()} />);
    pasteMessage("One");
    fireEvent.keyDown(messageBox(), { key: "Enter" });
    expect(mocks.addCommentAdf).not.toHaveBeenCalled();
    fireEvent.keyDown(messageBox(), { key: "Enter", metaKey: true });
    expect(mocks.addCommentAdf).toHaveBeenCalledWith("REQ-6", expect.any(String), true);
    expect(adfPlainText(adfOf(mocks.addCommentAdf.mock.calls[0]))).toBe("One");
    await settle();
    pasteMessage("Two");
    fireEvent.keyDown(messageBox(), { key: "Enter", ctrlKey: true });
    expect(mocks.addCommentAdf).toHaveBeenLastCalledWith("REQ-6", expect.any(String), true);
    expect(adfPlainText(adfOf(mocks.addCommentAdf.mock.calls[1]))).toBe("Two");
    expect(mocks.addCommentAdf).toHaveBeenCalledTimes(2);
  });

  it("shows a spinner, disables Send and makes the editor read-only while sending, then clears on success", async () => {
    const write = deferred<Result<Ticket>>();
    mocks.addCommentAdf.mockReturnValue(write.promise);
    const fresh = makeTicket({ key: "REQ-7", status: STATUS_PROGRESS });
    const onTicket = vi.fn();
    const { unmount } = render(<Composer ticket={makeTicket({ key: "REQ-7" })} onTicket={onTicket} />);
    pasteMessage("Some reply");
    const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
    fireEvent.click(send);
    expect(mocks.addCommentAdf).toHaveBeenCalledWith("REQ-7", expect.any(String), true);
    expect(adfPlainText(adfOf(mocks.addCommentAdf.mock.calls[0]))).toBe("Some reply");
    expect(send.disabled).toBe(true);
    expect(send.querySelector(".spin")).not.toBeNull();
    expect(messageBox().getAttribute("aria-readonly")).toBe("true");
    const before = messageText();
    pasteMessage("ignored");
    expect(messageText()).toBe(before);
    await act(async () => {
      write.resolve({ status: "ok", data: fresh });
      await flushPromises();
    });
    expect(onTicket).toHaveBeenCalledWith(fresh);
    expect(messageText()).toBe("");
    expect(messageBox().getAttribute("aria-readonly")).toBe("false");
    expect(send.disabled).toBe(true);
    unmount();

    render(<Composer ticket={makeTicket({ key: "REQ-7" })} onTicket={vi.fn()} />);
    expect(messageText()).toBe("");
  });

  it("clears a sent draft even if the composer unmounted mid-send, and blocks a second send meanwhile", async () => {
    const write = deferred<Result<Ticket>>();
    mocks.addCommentAdf.mockReturnValue(write.promise);
    const first = render(<Composer ticket={makeTicket({ key: "REQ-INFLIGHT" })} onTicket={vi.fn()} />);
    pasteMessage("Sent once");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(mocks.addCommentAdf).toHaveBeenCalledTimes(1);
    first.unmount();

    // Back on the ticket while the first send is still running: nothing can be sent again.
    const onTicket = vi.fn();
    const second = render(<Composer ticket={makeTicket({ key: "REQ-INFLIGHT" })} onTicket={onTicket} />);
    expect(messageText()).toBe("Sent once");
    const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
    expect(send.disabled).toBe(true);
    fireEvent.keyDown(messageBox(), { key: "Enter", metaKey: true });
    expect(mocks.addCommentAdf).toHaveBeenCalledTimes(1);

    const fresh = makeTicket({ key: "REQ-INFLIGHT", status: STATUS_PROGRESS });
    await act(async () => {
      write.resolve({ status: "ok", data: fresh });
      await flushPromises();
    });
    expect(onTicket).toHaveBeenCalledWith(fresh);
    expect(messageText()).toBe("");
    second.unmount();
    render(<Composer ticket={makeTicket({ key: "REQ-INFLIGHT" })} onTicket={vi.fn()} />);
    expect(messageText()).toBe("");
  });

  it("drops pasted image nodes this draft doesn't own and never loads their URL", async () => {
    render(<Composer ticket={makeTicket({ key: "IMG-FOREIGN" })} onTicket={vi.fn()} />);
    pasteMessage(
      "before after",
      '<p>before</p><div data-local-image="img-999" data-url="https://tracker.invalid/pixel.png" data-file-name="x.png" data-mime="image/png"></div><p>after</p>',
    );
    await settle();
    expect(messageText()).toContain("before");
    expect(messageText()).toContain("after");
    expect(document.querySelector(".composer-local-image")).toBeNull();
    expect(document.querySelector('img[src*="tracker.invalid"]')).toBeNull();
  });

  it("keeps the text, draft and shows the backend error inline on failure", async () => {
    mocks.addCommentAdf.mockResolvedValue({
      status: "error",
      error: { kind: "invalid", message: "Comment is too long" },
    });
    const onTicket = vi.fn();
    const { unmount } = render(<Composer ticket={makeTicket({ key: "REQ-8" })} onTicket={onTicket} />);
    pasteMessage("Draft text");
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }));
    await settle();
    const alert = screen.getByRole("alert");
    expect(alert.className).toBe("tag warn");
    expect(alert.textContent).toBe("Comment is too long");
    expect(onTicket).not.toHaveBeenCalled();
    expect(messageText()).toBe("Draft text");
    expect(messageBox().getAttribute("aria-readonly")).toBe("false");
    unmount();

    render(<Composer ticket={makeTicket({ key: "REQ-8" })} onTicket={vi.fn()} />);
    expect(messageText()).toBe("Draft text");
  });

  it("handles rejected writes as inline errors and keeps the draft", async () => {
    mocks.addCommentAdf.mockRejectedValue({ kind: "network", message: "Can't reach Jira" });
    const onTicket = vi.fn();
    render(<Composer ticket={makeTicket({ key: "REQ-9" })} onTicket={onTicket} />);
    pasteMessage("Keep me");
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }));
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("Can't reach Jira");
    expect(onTicket).not.toHaveBeenCalled();
    expect(messageText()).toBe("Keep me");
  });

  it("keeps drafts per ticket key across unmount and resets the mode for a new ticket", () => {
    const { unmount } = render(
      <Composer ticket={makeTicket({ key: "REQ-10" })} onTicket={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: "Internal note" }));
    pasteMessage("alpha");
    unmount();

    const second = render(<Composer ticket={makeTicket({ key: "REQ-11" })} onTicket={vi.fn()} />);
    expect(messageText()).toBe("");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Reply" }).getAttribute("aria-pressed")).toBe("true");
    pasteMessage("beta");
    second.unmount();

    const back = render(<Composer ticket={makeTicket({ key: "REQ-10" })} onTicket={vi.fn()} />);
    expect(messageText()).toBe("alpha");
    back.rerender(<Composer ticket={makeTicket({ key: "REQ-10" })} onTicket={vi.fn()} />);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Reply" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("lists Send presets for this Space with New preset and Manage presets in the menu", async () => {
    const onOpenSettings = vi.fn();
    render(
      <Composer
        ticket={makeTicket({ key: "MENU-1", status: STATUS_PROGRESS })}
        onTicket={vi.fn()}
        onOpenSettings={onOpenSettings}
      />,
    );
    await waitFor(() => expect(mocks.quickActions).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Send and more" }));
    const menu = await screen.findByRole("menu", { name: "Send and" });
    const item = await within(menu).findByRole("menuitem", {
      name: /Send and wait for customer/,
    });
    expect(item.textContent).toContain("Status: Waiting for customer");
    expect((item as HTMLButtonElement).disabled).toBe(true);
    expect(within(menu).queryByText(/I'll take it/)).toBeNull();
    expect(within(menu).queryByText(/For Brightwell only/)).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: "New preset" })).toBeTruthy();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Manage presets" }));
    expect(onOpenSettings).toHaveBeenCalledWith("actions");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("operates the Send menu by keyboard and closes on Escape", async () => {
    render(<Composer ticket={makeTicket({ key: "KEY-1" })} onTicket={vi.fn()} />);
    await waitFor(() => expect(mocks.quickActions).toHaveBeenCalled());
    pasteMessage("Hi");
    const more = screen.getByRole("button", { name: "Send and more" });
    fireEvent.click(more);
    const menu = await screen.findByRole("menu", { name: "Send and" });
    const first = await within(menu).findByRole("menuitem", {
      name: /Send and wait for customer/,
    });
    await waitFor(() => expect(document.activeElement).toBe(first));
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "New preset" }));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it("runs a Send preset with the comment, shows a spinner and success toast with Undo", async () => {
    const write = deferred<Result<QuickActionResult>>();
    mocks.runQuickAction.mockReturnValue(write.promise);
    mocks.undoQuickAction.mockResolvedValue({
      status: "ok",
      data: {
        ticketKey: "SEND-1",
        restored: ["status"],
        skipped: [],
        failed: null,
        commentKept: true,
        ticket: makeTicket({ key: "SEND-1" }),
      },
    });
    const onTicket = vi.fn();
    render(
      <ToastHost>
        <Composer ticket={makeTicket({ key: "SEND-1" })} onTicket={onTicket} />
      </ToastHost>,
    );
    await waitFor(() => expect(mocks.quickActions).toHaveBeenCalled());
    pasteMessage("Hello there");
    fireEvent.click(screen.getByRole("button", { name: "Send and more" }));
    const menu = await screen.findByRole("menu", { name: "Send and" });
    fireEvent.click(await within(menu).findByRole("menuitem", { name: /Send and wait/ }));
    await waitFor(() => expect(mocks.runQuickAction).toHaveBeenCalledTimes(1));
    expect(mocks.planQuickAction).toHaveBeenCalledWith("SEND-1", "wait");
    expect(mocks.addCommentAdf).not.toHaveBeenCalled();
    expect(mocks.runQuickAction).toHaveBeenCalledWith(
      "SEND-1",
      "wait",
      expect.objectContaining({
        commentAdf: expect.any(String),
        fromSend: true,
        replyType: "replyToCustomer",
        skipMissingFields: false,
      }),
    );
    const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(send.getAttribute("aria-busy")).toBe("true");
    expect(send.querySelector(".spin")).not.toBeNull();
    expect(send.querySelector(".sr")?.textContent).toBe("Send");
    expect(messageBox().getAttribute("aria-readonly")).toBe("true");
    expect(messageText()).toBe("Hello there");
    const sentAdf = (mocks.runQuickAction.mock.calls[0]?.[2] as { commentAdf?: string } | undefined)?.commentAdf;
    expect(adfPlainText(JSON.parse(sentAdf ?? ""))).toBe("Hello there");

    const fresh = makeTicket({ key: "SEND-1", status: STATUS_PROGRESS });
    await act(async () => {
      write.resolve({
        status: "ok",
        data: { ...OK_RESULT, ticketKey: "SEND-1", ticket: fresh },
      });
      await flushPromises();
    });
    expect(messageText()).toBe("");
    expect(messageBox().getAttribute("aria-readonly")).toBe("false");
    expect(onTicket).toHaveBeenCalledWith(fresh);
    expect(screen.getByRole("status").textContent).toContain(
      "Sent, moved to Waiting for customer",
    );
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(mocks.undoQuickAction).toHaveBeenCalledWith("SEND-1", "undo-1"));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain("Restored status. The reply stays."),
    );
  });

  it("sends nothing when the chosen Send preset can't be used here, keeps the draft and says why", async () => {
    mocks.planQuickAction.mockResolvedValue({
      status: "ok",
      data: { ...EMPTY_PLAN, presetId: "wait", blockedReason: "No Waiting for customer status in Test" },
    });
    render(
      <ToastHost>
        <Composer ticket={makeTicket({ key: "SEND-1" })} onTicket={vi.fn()} />
      </ToastHost>,
    );
    await waitFor(() => expect(mocks.quickActions).toHaveBeenCalled());
    pasteMessage("Hello there");
    fireEvent.click(screen.getByRole("button", { name: "Send and more" }));
    const menu = await screen.findByRole("menu", { name: "Send and" });
    fireEvent.click(await within(menu).findByRole("menuitem", { name: /Send and wait/ }));
    const notice = await screen.findByRole("dialog", { name: "Nothing changed" });
    expect(notice.textContent).toContain("No Waiting for customer status in Test.");
    expect(notice.textContent).toContain("Your reply hasn't been sent.");
    expect(mocks.runQuickAction).not.toHaveBeenCalled();
    expect(mocks.addCommentAdf).not.toHaveBeenCalled();
    expect(messageText()).toBe("Hello there");
  });

  it("asks for a person in an anchored people picker before running", async () => {
    mocks.planQuickAction.mockResolvedValue({
      status: "ok",
      data: {
        ...EMPTY_PLAN,
        ticketKey: "ASK-1",
        asks: [{ field: "assignee", label: "Assignee" }],
      },
    });
    render(<Composer ticket={makeTicket({ key: "ASK-1" })} onTicket={vi.fn()} />);
    await waitFor(() => expect(mocks.quickActions).toHaveBeenCalled());
    await fillAndChoosePreset();
    const pop = await screen.findByRole("dialog", { name: "Pick Assignee" });
    expect(within(pop).getByRole("searchbox", { name: "Search people for Assignee" })).toBeTruthy();
    const option = await within(pop).findByRole("option", { name: /Priya Nandakumar/ });
    expect(mocks.quickActionPeople).toHaveBeenCalledWith("", ["HAL"]);
    fireEvent.click(option);
    await waitFor(() =>
      expect(mocks.runQuickAction).toHaveBeenCalledWith(
        "ASK-1",
        "wait",
        expect.objectContaining({ asks: { assignee: "acct-priya" }, fields: {} }),
      ),
    );
    expect(screen.queryByRole("dialog", { name: "Pick Assignee" })).toBeNull();
  });

  it("asks for transition fields and submits their answers", async () => {
    const resolveChange: QuickActionChange = { kind: "status", status: "Resolved" };
    const resolvePreset: QuickActionPreset = {
      id: "resolve",
      name: "Resolve it",
      changes: [resolveChange],
      showIn: { send: true, pots: false, actions: true },
      spaces: { all: true, keys: [] },
    };
    const field = {
      key: "resolution",
      name: "Resolution",
      kind: "resolution" as const,
      multi: false,
      options: [{ id: "1", name: "Done" }],
    };
    mocks.quickActions.mockResolvedValue({
      status: "ok",
      data: { version: 2, presets: [resolvePreset] },
    });
    mocks.planQuickAction.mockResolvedValue({
      status: "ok",
      data: {
        ticketKey: "FLD-1",
        presetId: "resolve",
        presetName: "Resolve it",
        blockedReason: null,
        asks: [],
        needsFields: [field],
        steps: [
          {
            change: resolveChange,
            outcome: {
              kind: "needFields",
              transitionId: "t-6",
              status: "Resolved",
              fields: [field],
            },
          },
        ],
      },
    });
    render(
      <ToastHost>
        <Composer ticket={makeTicket({ key: "FLD-1" })} onTicket={vi.fn()} />
      </ToastHost>,
    );
    await waitFor(() => expect(mocks.quickActions).toHaveBeenCalled());
    pasteMessage("Fixed");
    fireEvent.click(screen.getByRole("button", { name: "Send and more" }));
    const menu = await screen.findByRole("menu", { name: "Send and" });
    fireEvent.click(await within(menu).findByRole("menuitem", { name: /Resolve it/ }));
    const dialog = await screen.findByRole("dialog", { name: "More fields needed" });
    const run = within(dialog).getByRole("button", { name: "Run preset" }) as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("Resolution value"), {
      target: { value: "Done" },
    });
    expect(run.disabled).toBe(false);
    fireEvent.click(run);
    await waitFor(() =>
      expect(mocks.runQuickAction).toHaveBeenCalledWith(
        "FLD-1",
        "resolve",
        expect.objectContaining({
          fields: { resolution: { kind: "resolution", id: "1", name: "Done" } },
        }),
      ),
    );
  });

  it("skips a transition that needs fields when the Pots policy says Skip", async () => {
    mocks.uiState.mockImplementation((key: string) =>
      Promise.resolve({
        status: "ok",
        data:
          key === "pots"
            ? JSON.stringify({ layout: "2x3", order: [], ifSpaceCant: "grey", ifMoreFields: "skip" })
            : null,
      }),
    );
    const resolvePreset: QuickActionPreset = {
      id: "resolve",
      name: "Resolve it",
      changes: [{ kind: "status", status: "Resolved" }],
      showIn: { send: true, pots: false, actions: true },
      spaces: { all: true, keys: [] },
    };
    mocks.quickActions.mockResolvedValue({
      status: "ok",
      data: { version: 2, presets: [resolvePreset] },
    });
    mocks.planQuickAction.mockResolvedValue({
      status: "ok",
      data: {
        ticketKey: "SKIP-1",
        presetId: "resolve",
        presetName: "Resolve it",
        blockedReason: null,
        asks: [],
        needsFields: [
          { key: "resolution", name: "Resolution", kind: "resolution", multi: false, options: [] },
        ],
        steps: [],
      },
    });
    render(<Composer ticket={makeTicket({ key: "SKIP-1" })} onTicket={vi.fn()} />);
    await waitFor(() => expect(mocks.quickActions).toHaveBeenCalled());
    pasteMessage("Done");
    fireEvent.click(screen.getByRole("button", { name: "Send and more" }));
    const menu = await screen.findByRole("menu", { name: "Send and" });
    fireEvent.click(await within(menu).findByRole("menuitem", { name: /Resolve it/ }));
    await waitFor(() => expect(mocks.runQuickAction).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("dialog", { name: "More fields needed" })).toBeNull();
    expect(mocks.runQuickAction).toHaveBeenCalledWith(
      "SKIP-1",
      "resolve",
      expect.objectContaining({ skipMissingFields: true, fields: {} }),
    );
  });

  it("shows a partial failure inline, lists what happened and only clears after a sent comment", async () => {
    const failure: QuickActionResult = {
      ticketKey: "FAIL-1",
      presetId: "wait",
      presetName: SEND_PRESET.name,
      comment: { added: true, public: true, error: null },
      steps: [
        {
          change: { kind: "priority", priority: "High" },
          status: "applied",
          message: "set priority to High",
        },
        {
          change: { kind: "status", status: "Resolved" },
          status: "failed",
          message: "Couldn't change the status: Jira returned 500: Internal server error",
        },
        {
          change: { kind: "label", label: "tier-2" },
          status: "notRun",
          message: "Not reached",
        },
      ],
      failed: "Couldn't change the status: Jira returned 500: Internal server error",
      undoToken: "undo-2",
      ticket: makeTicket({ key: "FAIL-1" }),
    };
    mocks.runQuickAction.mockResolvedValue({ status: "ok", data: failure });
    render(
      <ToastHost>
        <Composer ticket={makeTicket({ key: "FAIL-1" })} onTicket={vi.fn()} />
      </ToastHost>,
    );
    await waitFor(() => expect(mocks.quickActions).toHaveBeenCalled());
    await fillAndChoosePreset();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't change the status");
    expect(alert.textContent).toContain("Done: Sent, set priority to High.");
    expect(messageText()).toBe("");
    expect(screen.getByRole("status").textContent).toContain(
      "Partly done: Sent, set priority to High",
    );
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
  });

  it("keeps the draft when the comment itself fails", async () => {
    mocks.runQuickAction.mockResolvedValue({
      status: "ok",
      data: {
        ticketKey: "KEEP-1",
        presetId: "wait",
        presetName: SEND_PRESET.name,
        comment: {
          added: false,
          public: true,
          error: "Couldn't send the reply: Jira returned 500: Internal server error",
        },
        steps: [
          {
            change: WAIT_CHANGE,
            status: "notRun",
            message: "Not reached",
          },
        ],
        failed: "Couldn't send the reply: Jira returned 500: Internal server error",
        undoToken: null,
        ticket: null,
      },
    });
    render(<Composer ticket={makeTicket({ key: "KEEP-1" })} onTicket={vi.fn()} />);
    await waitFor(() => expect(mocks.quickActions).toHaveBeenCalled());
    await fillAndChoosePreset();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't send the reply");
    expect(messageText()).toBe("Hello there");
  });

  it("sends rich formatting as ADF", async () => {
    mocks.addCommentAdf.mockResolvedValue({
      status: "ok",
      data: makeTicket({ key: "FMT-1" }),
    });
    render(<Composer ticket={makeTicket({ key: "FMT-1" })} onTicket={vi.fn()} />);
    pasteMessage("Hello");
    fireEvent.keyDown(messageBox(), { key: "a", metaKey: true });
    const bar = await screen.findByRole("toolbar", { name: "Formatting" });
    fireEvent.click(within(bar).getByRole("button", { name: "Bold" }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(mocks.addCommentAdf).toHaveBeenCalledWith("FMT-1", expect.any(String), true);
    const adf = adfOf(mocks.addCommentAdf.mock.calls[0]) as {
      content?: { content?: { text?: string; marks?: unknown[] }[] }[];
    };
    expect(adf.content?.[0]?.content?.[0]).toMatchObject({
      type: "text",
      text: "Hello",
      marks: [{ type: "strong" }],
    });
    await settle();
  });

  it("opens the emoji picker from the toolbar, inserts with the default skin tone and remembers it", async () => {
    mocks.uiState.mockImplementation((key: string) =>
      Promise.resolve({
        status: "ok",
        data: key === "emojiSkinTone" ? JSON.stringify(1) : null,
      }),
    );
    mocks.addCommentAdf.mockResolvedValue({
      status: "ok",
      data: makeTicket({ key: "EMO-1" }),
    });
    render(<Composer ticket={makeTicket({ key: "EMO-1" })} onTicket={vi.fn()} />);
    await waitFor(() => expect(mocks.uiState).toHaveBeenCalledWith("emojiSkinTone"));
    pasteMessage("Hi ");
    const emojiButton = screen.getByRole("button", { name: "Emoji" });
    expect(emojiButton.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(emojiButton);
    expect(emojiButton.getAttribute("aria-expanded")).toBe("true");
    const dialog = await screen.findByRole("dialog", { name: "Emoji" });
    const search = await within(dialog).findByRole("searchbox", { name: "Search emoji" }, { timeout: 4000 });
    fireEvent.change(search, { target: { value: "thumbs" } });
    const option = await within(dialog).findByRole(
      "button",
      { name: /:thumbsup_tone1: thumbs up/ },
      { timeout: 4000 },
    );
    fireEvent.click(option);
    expect(screen.queryByRole("dialog", { name: "Emoji" })).toBeNull();
    await waitFor(() => expect(messageText()).toContain("👍🏻"));
    expect(mocks.setUiState).toHaveBeenCalledWith("composerRecentEmoji", JSON.stringify(["1f44d"]));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const adf = adfOf(mocks.addCommentAdf.mock.calls[0]) as {
      content?: { content?: { type?: string; attrs?: unknown }[] }[];
    };
    expect(adf.content?.[0]?.content).toContainEqual({
      type: "emoji",
      attrs: { shortName: ":thumbsup_tone1:", id: "1f44d-1f3fb", text: "👍🏻" },
    });
    await settle();
  });

  it("gives Tidy up the plain-text draft and builds paragraphs from its replacement", async () => {
    const overview = {
      settings: {
        provider: "openCodeGo",
        opencodeGoModel: "glm-5.3",
        opencodeZenModel: "claude-haiku-5-5",
        other: { baseUrl: "", model: "" },
        runMode: "manual",
        autoSummaries: false,
        autoSimilar: false,
        autoTimesheet: false,
        dailyLimit: 40,
        idleDays: 30,
        summaryThreshold: 2,
        similarScope: "sameSpace",
        likeMe: true,
        timesheetEnabled: true,
        privacy: {
          hideNames: true,
          hidePeople: true,
          hideContacts: true,
          hideSecrets: true,
          showSent: true,
          ttlDays: 7,
        },
        sensitiveWords: [],
      },
      chatgpt: { signedIn: false, email: null, needsSignIn: false, signingIn: false, lastError: null },
      keys: { opencodeGo: true, opencodeZen: false, other: false },
      usageToday: 0,
    } satisfies AiOverview;
    const allowed = {
      allowed: true,
      overridden: false,
      matchedWord: null,
      matchedLocation: null,
      reason: null,
    } satisfies TicketAiState;
    const result = {
      text: "Better first\n\nBetter second",
      tone: "friendly",
      cached: false,
      sent: "sent",
    } satisfies TidyUpResult;
    mocks.aiOverview.mockResolvedValue({ status: "ok", data: overview });
    mocks.aiTicketState.mockResolvedValue({ status: "ok", data: allowed });
    mocks.aiTidy.mockResolvedValue({ status: "ok", data: result });
    const { container } = render(
      <Composer ticket={makeTicket({ key: "TIDY-1" })} onTicket={vi.fn()} />,
    );
    pasteMessage("Hi Mark\n\nSecond paragraph");
    const tidyButton = await screen.findByRole("button", { name: "Tidy up" });
    await waitFor(() => expect((tidyButton as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(tidyButton);
    await waitFor(() =>
      expect(mocks.aiTidy).toHaveBeenCalledWith(
        "TIDY-1",
        "Hi Mark\n\nSecond paragraph",
        "friendly",
        expect.any(String),
      ),
    );
    const replace = await screen.findByRole("button", { name: "Replace" });
    fireEvent.click(replace);
    await waitFor(() => expect(messageText()).toBe("Better firstBetter second"));
    expect(container.querySelectorAll(".composer-input p")).toHaveLength(2);
  });

  it("opens the preset modal from New preset", async () => {
    render(<Composer ticket={makeTicket({ key: "NEW-1" })} onTicket={vi.fn()} />);
    await waitFor(() => expect(mocks.quickActions).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Send and more" }));
    const menu = await screen.findByRole("menu", { name: "Send and" });
    fireEvent.click(await within(menu).findByRole("menuitem", { name: "New preset" }));
    await screen.findByRole("dialog", { name: "New preset" });
  });

  it("renders the one-row toolbar order, shortcut tooltips, pressed states and More formatting menu", async () => {
    mocks.addCommentAdf.mockResolvedValue({ status: "ok", data: makeTicket({ key: "TB-1" }) });
    const { container } = render(
      <Composer ticket={makeTicket({ key: "TB-1" })} onTicket={vi.fn()} />,
    );
    const toolbar = container.querySelector(".composer-f");
    expect(toolbar).not.toBeNull();
    const children = Array.from(toolbar?.children ?? []);
    expect(children[0]?.classList.contains("composer-mode")).toBe(true);
    expect(children[1]?.classList.contains("composer-fmt")).toBe(true);
    expect(children[2]?.classList.contains("composer-emoji-btn")).toBe(true);
    expect(children[3]?.classList.contains("composer-attach-btn")).toBe(true);
    expect(children[4]?.classList.contains("spacer")).toBe(true);
    expect(children[children.length - 1]?.classList.contains("split")).toBe(true);
    expect(container.querySelector(".composer-hint")).toBeNull();
    expect(container.textContent).not.toContain("Enter to send");
    expect(screen.getByRole("button", { name: "Send" }).getAttribute("title")).toBe("Send ⌘Enter");
    const alert = container.querySelector(".composer-alert");
    expect(alert?.nextElementSibling).toBe(toolbar);
    expect(alert?.contains(toolbar as Node)).toBe(false);
    const group = screen.getByRole("group", { name: "Formatting" });
    const names = within(group)
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label"));
    expect(names).toEqual([
      "Bold ⌘B",
      "Italic ⌘I",
      "Underline ⌘U",
      "Strikethrough ⌘⇧S",
      "Code ⌘⇧M",
      "Link ⌘K",
      "Bullet list ⌘⇧8",
      "Numbered list ⌘⇧7",
      "Quote ⌘⇧9",
      "Code block",
      "More formatting",
    ]);
    const bold = within(group).getByRole("button", { name: "Bold ⌘B" });
    const italic = within(group).getByRole("button", { name: "Italic ⌘I" });
    const secondary = within(group).getByRole("button", { name: "Underline ⌘U" });
    expect(bold.className).toContain("composer-fmt-primary");
    expect(italic.className).toContain("composer-fmt-primary");
    expect(secondary.className).toContain("composer-fmt-secondary");
    const link = within(group).getByRole("button", { name: "Link ⌘K" });
    expect(link.className).toContain("composer-fmt-primary");

    pasteMessage("Hello");
    fireEvent.click(bold);
    await waitFor(() => expect(bold.getAttribute("aria-pressed")).toBe("true"));
    expect(messageBox().getAttribute("contenteditable")).toBe("true");
    const mouse = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    bold.dispatchEvent(mouse);
    expect(mouse.defaultPrevented).toBe(true);

    fireEvent.keyDown(messageBox(), { key: "a", metaKey: true });
    fireEvent.click(within(group).getByRole("button", { name: "Bold ⌘B" }));
    await waitFor(() =>
      expect(within(group).getByRole("button", { name: "Bold ⌘B" }).getAttribute("aria-pressed")).toBe(
        "true",
      ),
    );

    const more = screen.getByRole("button", { name: "More formatting" });
    // Drawn as a path like the other icons, not font-dependent text.
    expect(more.querySelector("svg path")).not.toBeNull();
    expect(more.querySelector("svg text")).toBeNull();
    fireEvent.click(more);
    const menu = await screen.findByRole("menu", { name: "More formatting" });
    // Checkbox items report the format at the cursor (the CSS container query
    // hides Bold, Italic and Link here while they're still in the row).
    const items = within(menu).getAllByRole("menuitemcheckbox");
    expect(items).toHaveLength(10);
    const codeBlockItem = within(menu).getByRole("menuitemcheckbox", { name: "Code block" });
    expect(codeBlockItem.getAttribute("aria-checked")).toBe("false");
    expect(codeBlockItem.querySelector("kbd")).toBeNull();
    const menuBold = within(menu).getByRole("menuitemcheckbox", { name: /Bold/ });
    expect(menuBold.getAttribute("aria-checked")).toBe("true");
    expect(menuBold.classList.contains("format-menu-primary")).toBe(true);
    fireEvent.click(menuBold);
    await waitFor(() => expect(screen.queryByRole("menu", { name: "More formatting" })).toBeNull());
    expect(screen.getByRole("button", { name: "Bold ⌘B" }).getAttribute("aria-pressed")).toBe("false");

    // Closing More from its own button puts focus back in the text.
    fireEvent.click(more);
    await screen.findByRole("menu", { name: "More formatting" });
    fireEvent.click(more);
    await waitFor(() => expect(screen.queryByRole("menu", { name: "More formatting" })).toBeNull());
    expect(document.activeElement).toBe(messageBox());

    const linkButton = within(group).getByRole("button", { name: "Link ⌘K" });
    fireEvent.click(linkButton);
    expect(await screen.findByRole("dialog", { name: "Link" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });

    // Toggle a block from the toolbar and send the resulting ADF.
    pasteMessage("List item");
    fireEvent.keyDown(messageBox(), { key: "a", metaKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Bullet list ⌘⇧8" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Bullet list ⌘⇧8" }).getAttribute("aria-pressed")).toBe(
        "true",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(mocks.addCommentAdf).toHaveBeenCalledWith("TB-1", expect.any(String), true);
    const adf = adfOf(mocks.addCommentAdf.mock.calls[0]) as {
      content?: { type?: string; content?: { content?: { type?: string; marks?: unknown[] }[] }[] }[];
    };
    expect(adf.content?.[0]?.type).toBe("bulletList");
    await settle();
  });

  it("pastes an image preview without pasting clipboard text, rejects non-images and over-10 MB files, keeps a removed image for undo, and revokes on unmount", async () => {
    const env = stubImageEnvironment();
    try {
      const { container, unmount } = render(
        <Composer ticket={makeTicket({ key: "IMG-PASTE-1" })} onTicket={vi.fn()} />,
      );
      pasteFiles([pngFile()], "SHOULD NOT APPEAR", "<p>SHOULD NOT APPEAR</p>");
      const preview = await waitFor(() => {
        const image = container.querySelector<HTMLImageElement>(".composer-local-image-img");
        expect(image).not.toBeNull();
        return image as HTMLImageElement;
      });
      expect(preview.getAttribute("src")).toBe("blob:mock-1");
      expect(preview.alt).toBe("shot.png");
      expect(messageText()).not.toContain("SHOULD NOT APPEAR");
      expect(env.createObjectURL).toHaveBeenCalledTimes(1);

      const remove = screen.getByRole("button", { name: "Remove shot.png" });
      fireEvent.click(remove);
      await waitFor(() => expect(container.querySelector(".composer-local-image")).toBeNull());
      // Undo can bring the image back, so removing it keeps its object URL.
      expect(env.revokeObjectURL).not.toHaveBeenCalled();
      fireEvent.keyDown(messageBox(), { key: "z", metaKey: true });
      const restored = await waitFor(() => {
        const image = container.querySelector<HTMLImageElement>(".composer-local-image-img");
        expect(image).not.toBeNull();
        return image as HTMLImageElement;
      });
      expect(restored.getAttribute("src")).toBe("blob:mock-1");
      fireEvent.click(screen.getByRole("button", { name: "Remove shot.png" }));
      await waitFor(() => expect(container.querySelector(".composer-local-image")).toBeNull());

      // Non-image and over-10 MB files show the short inline message near the toolbar.
      pasteFiles([
        new File(["hello"], "notes.txt", { type: "text/plain" }),
        {
          name: "huge.png",
          type: "image/png",
          size: 10 * 1024 * 1024 + 1,
        } as unknown as File,
      ]);
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe("Images only, up to 10 MB");
      expect(container.querySelector(".composer-local-image")).toBeNull();
      expect(env.createObjectURL).toHaveBeenCalledTimes(1);

      // On unmount both the removed image and the one still in the draft are revoked.
      pasteFiles([pngFile("second.png")]);
      await waitFor(() => expect(container.querySelector(".composer-local-image")).not.toBeNull());
      unmount();
      await waitFor(() => expect(env.revokeObjectURL).toHaveBeenCalledWith("blob:mock-2"));
      expect(env.revokeObjectURL).toHaveBeenCalledWith("blob:mock-1");
    } finally {
      env.restore();
    }
  });

  it("pastes a copy of an image the draft owns under a new key, and sends each image once", async () => {
    const env = stubImageEnvironment();
    try {
      const { container } = render(<Composer ticket={makeTicket({ key: "IMG-COPY-1" })} onTicket={vi.fn()} />);
      pasteFiles([pngFile("copy.png")]);
      await waitFor(() => expect(container.querySelector(".composer-local-image")).not.toBeNull());
      // Learn the image's key from a send that fails.
      mocks.addCommentWithImages.mockResolvedValueOnce({
        status: "error",
        error: { kind: "network", message: "Can't reach Jira" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(mocks.addCommentWithImages).toHaveBeenCalledTimes(1));
      await settle();
      const firstImages = mocks.addCommentWithImages.mock.calls[0]?.[3] as ImageUpload[];
      const key = firstImages[0]?.placeholderKey ?? "";
      expect(key).not.toBe("");

      // Paste the editor's own clipboard HTML for that image back in.
      pasteMessage(
        "",
        `<div data-local-image="${key}" data-file-name="copy.png" data-url="https://tracker.invalid/p.png" data-mime="image/png" data-width="1" data-height="1" data-width-pct="50"></div>`,
      );
      await waitFor(() => expect(container.querySelectorAll(".composer-local-image")).toHaveLength(2));
      const copiedWrappers = container.querySelectorAll<HTMLElement>(".composer-local-image");
      expect(Array.from(copiedWrappers).map((wrapper) => wrapper.style.width)).toEqual(["25%", "50%"]);
      // The copy uses the draft's own object URL, never the pasted one.
      for (const img of container.querySelectorAll<HTMLImageElement>(".composer-local-image-img")) {
        expect(img.getAttribute("src")).toMatch(/^blob:mock-/);
      }

      mocks.addCommentWithImages.mockResolvedValueOnce({
        status: "ok",
        data: { ticket: makeTicket({ key: "IMG-COPY-1" }), uploaded: [], error: null },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(mocks.addCommentWithImages).toHaveBeenCalledTimes(2));
      const images = mocks.addCommentWithImages.mock.calls[1]?.[3] as ImageUpload[];
      const keys = images.map((image) => image.placeholderKey);
      expect(keys).toHaveLength(2);
      expect(new Set(keys).size).toBe(2);
      const adf = JSON.stringify(adfOf(mocks.addCommentWithImages.mock.calls[1]));
      for (const k of keys) expect(adf.split(`local-image:${k}`).length - 1).toBe(1);
      await settle();
    } finally {
      env.restore();
    }
  });

  it("keeps pasted image previews and blobs in per-ticket drafts across ticket switches", async () => {
    const env = stubImageEnvironment();
    try {
      const ticketA = makeTicket({ key: "IMG-DRAFT-A" });
      const ticketB = makeTicket({ key: "IMG-DRAFT-B" });
      const { container, rerender, unmount } = render(
        <Composer ticket={ticketA} onTicket={vi.fn()} />,
      );
      pasteFiles([pngFile("draft.png")]);
      await waitFor(() => expect(container.querySelector(".composer-local-image")).not.toBeNull());
      rerender(<Composer ticket={ticketB} onTicket={vi.fn()} />);
      await waitFor(() => expect(container.querySelector(".composer-local-image")).toBeNull());
      expect(env.revokeObjectURL).not.toHaveBeenCalled();
      rerender(<Composer ticket={ticketA} onTicket={vi.fn()} />);
      await waitFor(() => expect(container.querySelector(".composer-local-image")).not.toBeNull());
      expect(container.querySelector(".composer-local-image-img")?.getAttribute("src")).toBe(
        "blob:mock-1",
      );
      unmount();
    } finally {
      env.restore();
    }
  });

  it("uploads images only on Send, sends placeholder ADF plus bytes through the new command, and keeps uploaded ids after a failed post", async () => {
    const env = stubImageEnvironment();
    try {
      const fresh = makeTicket({ key: "IMG-SEND-1" });
      const write = deferred<Result<{ ticket: typeof fresh; uploaded: unknown[]; error: null }>>();
      mocks.addCommentWithImages.mockReturnValueOnce(write.promise);
      const onTicket = vi.fn();
      const first = render(
        <Composer ticket={makeTicket({ key: "IMG-SEND-1" })} onTicket={onTicket} />,
      );
      pasteFiles([pngFile("deposit.png")]);
      await waitFor(() => expect(document.querySelector(".composer-local-image")).not.toBeNull());
      expect(env.createObjectURL).toHaveBeenCalledTimes(1);
      expect(mocks.addCommentWithImages).not.toHaveBeenCalled();

      const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
      expect(send.disabled).toBe(false);
      fireEvent.click(send);
      await waitFor(() => expect(mocks.addCommentWithImages).toHaveBeenCalledTimes(1));
      expect(send.disabled).toBe(true);
      expect(send.querySelector(".spin")).not.toBeNull();
      expect(messageBox().getAttribute("aria-readonly")).toBe("true");
      const [key, adfJson, isPublic, images] = mocks.addCommentWithImages.mock.calls[0] as [
        string,
        string,
        boolean,
        { placeholderKey: string; name: string; mime: string; bytes: number[] }[],
      ];
      expect(key).toBe("IMG-SEND-1");
      expect(isPublic).toBe(true);
      const adf = JSON.parse(adfJson) as {
        content?: { type?: string; attrs?: { layout?: string }; content?: { attrs?: Record<string, unknown> }[] }[];
      };
      const mediaSingle = adf.content?.find((node) => node.type === "mediaSingle");
      expect(mediaSingle?.attrs).toMatchObject({
        layout: "align-start",
        width: 25,
        widthType: "percentage",
      });
      const media = mediaSingle?.content?.[0]?.attrs;
      expect(media?.type).toBe("file");
      expect(media?.id).toMatch(/^local-image:img-/);
      expect(media?.collection).toBe("");
      expect(media?.alt).toBe("deposit.png");
      expect(media?.width).toBe(64);
      expect(media?.height).toBe(48);
      expect(images).toHaveLength(1);
      expect(images[0]?.name).toBe("deposit.png");
      expect(images[0]?.mime).toBe("image/png");
      expect(images[0]?.bytes.slice(0, 4)).toEqual([0x89, 0x50, 0x4e, 0x47]);
      expect(`local-image:${images[0]?.placeholderKey}`).toBe(media?.id);

      const uploaded = [
        {
          placeholderKey: images[0]?.placeholderKey ?? "",
          attachmentId: "93001",
          mediaId: "00000000-0000-4000-8000-000000000001",
          width: 64,
          height: 48,
        },
      ];
      await act(async () => {
        write.resolve({ status: "ok", data: { ticket: fresh, uploaded, error: null } });
        await flushPromises();
      });
      expect(onTicket).toHaveBeenCalledWith(fresh);
      expect(messageText()).toBe("");
      expect(env.revokeObjectURL).toHaveBeenCalledWith("blob:mock-1");
      first.unmount();

      // Failed post keeps the draft and resolved media id; retry sends no bytes.
      const failedTicket = makeTicket({ key: "IMG-SEND-2" });
      const onTicket2 = vi.fn();
      mocks.addCommentWithImages.mockReset();
      mocks.addCommentWithImages.mockImplementationOnce(async (_key, _adf, _pub, uploads) => ({
        status: "ok",
        data: {
          ticket: null,
          uploaded: (uploads as { placeholderKey: string }[]).map((upload) => ({
            placeholderKey: upload.placeholderKey,
            attachmentId: "93002",
            mediaId: "00000000-0000-4000-8000-000000000002",
            width: 64,
            height: 48,
          })),
          error: { kind: "network", message: "Couldn't post the comment" },
        },
      }));
      mocks.addCommentWithImages.mockImplementationOnce(async () => ({
        status: "ok",
        data: { ticket: failedTicket, uploaded: [], error: null },
      }));
      const second = render(<Composer ticket={makeTicket({ key: "IMG-SEND-2" })} onTicket={onTicket2} />);
      pasteFiles([pngFile("retry.png")]);
      await waitFor(() => expect(second.container.querySelector(".composer-local-image")).not.toBeNull());
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Couldn't post the comment"));
      expect(messageBox().getAttribute("aria-readonly")).toBe("false");
      expect(second.container.querySelector(".composer-local-image")).not.toBeNull();
      expect(onTicket2).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(mocks.addCommentWithImages).toHaveBeenCalledTimes(2));
      const [, retryAdf, , retryImages] = mocks.addCommentWithImages.mock.calls[1] as [
        string,
        string,
        boolean,
        unknown[],
      ];
      expect(retryImages).toEqual([]);
      expect(retryAdf).toContain("00000000-0000-4000-8000-000000000002");
      expect(retryAdf).not.toContain("local-image:");
      await waitFor(() => expect(onTicket2).toHaveBeenCalledWith(failedTicket));
      second.unmount();

      render(<Composer ticket={makeTicket({ key: "IMG-SEND-3" })} onTicket={vi.fn()} />);
      pasteFiles([pngFile("internal.png")]);
      await waitFor(() => expect(document.querySelector(".composer-local-image")).not.toBeNull());
      fireEvent.click(screen.getByRole("button", { name: "Internal note" }));
      const noted = makeTicket({ key: "IMG-SEND-3" });
      mocks.addCommentWithImages.mockResolvedValueOnce({
        status: "ok",
        data: { ticket: noted, uploaded: [], error: null },
      });
      fireEvent.click(screen.getByRole("button", { name: "Add note" }));
      await waitFor(() => expect(mocks.addCommentWithImages).toHaveBeenCalledTimes(3));
      expect(mocks.addCommentWithImages.mock.calls[2]?.[2]).toBe(false);
      await waitFor(() => expect(document.querySelector(".composer-local-image")).toBeNull());
    } finally {
      env.restore();
    }
  });

  it("revokes image URLs on unmount and rehydrates the draft preview from the retained Blob on remount", async () => {
    const env = stubImageEnvironment();
    try {
      const ticket = makeTicket({ key: "IMG-REMOUNT-1" });
      const first = render(<Composer ticket={ticket} onTicket={vi.fn()} />);
      pasteFiles([pngFile("remount.png")]);
      await waitFor(() =>
        expect(first.container.querySelector(".composer-local-image-img")?.getAttribute("src")).toBe(
          "blob:mock-1",
        ),
      );
      first.unmount();
      await waitFor(() => expect(env.revokeObjectURL).toHaveBeenCalledWith("blob:mock-1"));
      const second = render(<Composer ticket={ticket} onTicket={vi.fn()} />);
      await waitFor(() =>
        expect(second.container.querySelector(".composer-local-image-img")?.getAttribute("src")).toBe(
          "blob:mock-2",
        ),
      );
      expect(env.createObjectURL).toHaveBeenCalledTimes(2);
      second.unmount();
    } finally {
      env.restore();
    }
  });

  it("drops an image file into the editor as a preview without inserting text", async () => {
    const env = stubImageEnvironment();
    try {
      render(<Composer ticket={makeTicket({ key: "IMG-DROP-1" })} onTicket={vi.fn()} />);
      fireEvent.drop(messageBox(), {
        dataTransfer: { files: [pngFile("dropped.png")], types: ["Files"] },
        clientX: 20,
        clientY: 20,
      });
      await waitFor(() =>
        expect(document.querySelector(".composer-local-image-img")?.getAttribute("alt")).toBe(
          "dropped.png",
        ),
      );
      expect(document.querySelectorAll(".composer-local-image")).toHaveLength(1);
      expect(messageText()).toBe("");
    } finally {
      env.restore();
    }
  });

  it("refuses Send and presets when the draft contains an image and leaves the draft untouched", async () => {
    const env = stubImageEnvironment();
    try {
      render(<Composer ticket={makeTicket({ key: "IMG-PRESET-1" })} onTicket={vi.fn()} />);
      await waitFor(() => expect(mocks.quickActions).toHaveBeenCalled());
      pasteFiles([pngFile("preset.png")]);
      await waitFor(() => expect(document.querySelector(".composer-local-image")).not.toBeNull());
      fireEvent.click(screen.getByRole("button", { name: "Send and more" }));
      const menu = await screen.findByRole("menu", { name: "Send and" });
      const item = await within(menu).findByRole("menuitem", { name: /Send and wait for customer/ });
      expect((item as HTMLButtonElement).disabled).toBe(false);
      fireEvent.click(item);
      expect((await screen.findByRole("alert")).textContent).toBe(
        "Send images with Send, then run the preset",
      );
      expect(mocks.planQuickAction).not.toHaveBeenCalled();
      expect(mocks.runQuickAction).not.toHaveBeenCalled();
      expect(mocks.addCommentAdf).not.toHaveBeenCalled();
      expect(mocks.addCommentWithImages).not.toHaveBeenCalled();
      expect(document.querySelector(".composer-local-image")).not.toBeNull();
    } finally {
      env.restore();
    }
  });
  it("toggles Code block from More formatting and shows Quote and Code block active in their blocks", async () => {
    const { container } = render(
      <Composer ticket={makeTicket({ key: "BLOCK-1" })} onTicket={vi.fn()} />,
    );
    const more = screen.getByRole("button", { name: "More formatting" });
    fireEvent.click(more);
    let menu = await screen.findByRole("menu", { name: "More formatting" });
    const item = within(menu).getByRole("menuitemcheckbox", { name: "Code block" });
    expect(item.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(item);
    await waitFor(() => expect(container.querySelector(".composer-code-block")).not.toBeNull());
    expect(screen.queryByRole("menu", { name: "More formatting" })).toBeNull();
    expect(document.activeElement).toBe(messageBox());

    fireEvent.click(more);
    menu = await screen.findByRole("menu", { name: "More formatting" });
    await waitFor(() =>
      expect(
        within(menu).getByRole("menuitemcheckbox", { name: "Code block" }).getAttribute("aria-checked"),
      ).toBe("true"),
    );
    fireEvent.click(within(menu).getByRole("menuitemcheckbox", { name: "Code block" }));
    await waitFor(() => expect(container.querySelector(".composer-code-block")).toBeNull());
    expect(container.querySelector(".composer-input p")).not.toBeNull();

    pasteMessage("quote");
    fireEvent.keyDown(messageBox(), { key: "a", metaKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Quote ⌘⇧9" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Quote ⌘⇧9" }).getAttribute("aria-pressed")).toBe("true");
    });
    expect(container.querySelector("blockquote.adf-quote")).not.toBeNull();
    fireEvent.click(more);
    menu = await screen.findByRole("menu", { name: "More formatting" });
    expect(
      within(menu).getByRole("menuitemcheckbox", { name: /Quote/ }).getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("attaches images with the hidden file input, validates through the same path and resets the input", async () => {
    const env = stubImageEnvironment();
    try {
      const { container } = render(
        <Composer ticket={makeTicket({ key: "ATTACH-1" })} onTicket={vi.fn()} />,
      );
      const button = screen.getByRole("button", { name: "Attach image" });
      const input = container.querySelector<HTMLInputElement>('input[type="file"]');
      expect(input).not.toBeNull();
      expect(input?.multiple).toBe(true);
      expect(input?.accept).toBe("image/png,image/jpeg,image/gif,image/webp");
      expect(input?.hidden).toBe(true);
      const click = vi.spyOn(input as HTMLInputElement, "click").mockImplementation(() => {});
      fireEvent.click(button);
      expect(click).toHaveBeenCalledTimes(1);
      click.mockRestore();

      Object.defineProperty(input, "files", {
        configurable: true,
        value: [pngFile("café 日本 ü.png")],
      });
      fireEvent.change(input as HTMLInputElement);
      await waitFor(() =>
        expect(container.querySelector(".composer-local-image-img")?.getAttribute("alt")).toBe(
          "café 日本 ü.png",
        ),
      );
      expect((input as HTMLInputElement).value).toBe("");

      Object.defineProperty(input, "files", {
        configurable: true,
        value: [new File(["hello"], "notes.txt", { type: "text/plain" })],
      });
      fireEvent.change(input as HTMLInputElement);
      expect((await screen.findByRole("alert")).textContent).toBe("Images only, up to 10 MB");
      const alertNode = screen.getByRole("alert");
      expect(alertNode.closest(".composer-f")).toBeNull();
      expect(alertNode.closest(".composer-alert")).not.toBeNull();
      expect(container.querySelectorAll(".composer-local-image")).toHaveLength(1);
      expect((input as HTMLInputElement).value).toBe("");
      // Editing the draft clears the message's alert role and collapses the line.
      pasteMessage("Clear it");
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      expect(container.querySelector(".composer-alert")?.classList.contains("open")).toBe(false);
    } finally {
      env.restore();
    }
  });

  it("highlights the composer during a file drag, accepts a drop outside the editor and ignores non-file drags", async () => {
    const env = stubImageEnvironment();
    try {
      const { container } = render(
        <Composer ticket={makeTicket({ key: "DROP-2" })} onTicket={vi.fn()} />,
      );
      const section = container.querySelector(".composer") as HTMLElement;
      const toolbar = container.querySelector(".composer-f") as HTMLElement;
      fireEvent.dragEnter(toolbar, { dataTransfer: { types: ["text/plain"], files: [] } });
      expect(section.classList.contains("is-file-drop")).toBe(false);

      const transfer = imageDragTransfer([pngFile("finder.png")]);
      const enter = createEvent.dragEnter(toolbar, { dataTransfer: transfer });
      toolbar.dispatchEvent(enter);
      expect(enter.defaultPrevented).toBe(true);
      await waitFor(() => expect(section.classList.contains("is-file-drop")).toBe(true));
      const over = createEvent.dragOver(toolbar, { dataTransfer: transfer });
      toolbar.dispatchEvent(over);
      expect(over.defaultPrevented).toBe(true);
      expect(section.classList.contains("is-file-drop")).toBe(true);

      const leave = createEvent.dragLeave(section, { dataTransfer: transfer });
      section.dispatchEvent(leave);
      await waitFor(() => expect(section.classList.contains("is-file-drop")).toBe(false));

      fireEvent.dragEnter(toolbar, { dataTransfer: transfer });
      await waitFor(() => expect(section.classList.contains("is-file-drop")).toBe(true));
      const drop = createEvent.drop(toolbar, { dataTransfer: transfer });
      toolbar.dispatchEvent(drop);
      expect(drop.defaultPrevented).toBe(true);
      await waitFor(() => expect(section.classList.contains("is-file-drop")).toBe(false));
      await waitFor(() =>
        expect(container.querySelector(".composer-local-image-img")?.getAttribute("alt")).toBe(
          "finder.png",
        ),
      );
    } finally {
      env.restore();
    }
  });

  it("keeps non-ASCII image names in previews, drafts and the attachment payload", async () => {
    const env = stubImageEnvironment();
    try {
      const ticket = makeTicket({ key: "UNI-1" });
      const first = render(<Composer ticket={ticket} onTicket={vi.fn()} />);
      pasteFiles([pngFile("café 日本 ü.png")]);
      await waitFor(() =>
        expect(first.container.querySelector(".composer-local-image-img")?.getAttribute("alt")).toBe(
          "café 日本 ü.png",
        ),
      );
      first.unmount();
      const second = render(<Composer ticket={ticket} onTicket={vi.fn()} />);
      await waitFor(() =>
        expect(second.container.querySelector(".composer-local-image-img")?.getAttribute("alt")).toBe(
          "café 日本 ü.png",
        ),
      );
      mocks.addCommentWithImages.mockResolvedValueOnce({
        status: "ok",
        data: { ticket, uploaded: [], error: null },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(mocks.addCommentWithImages).toHaveBeenCalledTimes(1));
      const [, adfJson, , images] = mocks.addCommentWithImages.mock.calls[0] as [
        string,
        string,
        boolean,
        ImageUpload[],
      ];
      expect(images[0]?.name).toBe("café 日本 ü.png");
      expect(JSON.parse(adfJson).content[0].content[0].attrs.alt).toBe("café 日本 ü.png");
      await settle();
    } finally {
      env.restore();
    }
  });

  it("resizes images live with quarter snapping, natural-width cap, keyboard steps, undo, cancel and sends the chosen width", async () => {
    const env = stubImageEnvironment({ naturalWidth: 640, naturalHeight: 320 });
    try {
      const ticket = makeTicket({ key: "RESIZE-1" });
      const { container } = render(<Composer ticket={ticket} onTicket={vi.fn()} />);
      setEditorContentWidth(800);
      pasteFiles([pngFile("shot.png")]);
      const wrapper = await waitFor(() => {
        const node = container.querySelector<HTMLElement>(".composer-local-image");
        expect(node).not.toBeNull();
        return node as HTMLElement;
      });
      // 640px natural width in an 800px editor is 80%; the largest quarter step is 75%.
      expect(wrapper.style.width).toBe("75%");
      const handles = screen.getAllByRole("slider", { name: "Resize shot.png" });
      expect(handles).toHaveLength(2);
      for (const handle of handles) {
        expect(handle.getAttribute("aria-valuenow")).toBe("75");
        expect(handle.getAttribute("aria-valuetext")).toBe("75%");
        expect(handle.getAttribute("aria-valuemin")).toBe("25");
        expect(handle.getAttribute("aria-valuemax")).toBe("80");
      }
      const left = handles[0] as HTMLElement;
      const right = handles[1] as HTMLElement;
      const size = wrapper.querySelector<HTMLElement>(".composer-image-size");
      expect(size?.dataset.size).toBe("75%");

      const addSpy = vi.spyOn(window, "addEventListener");
      const removeSpy = vi.spyOn(window, "removeEventListener");
      right.dispatchEvent(pointerEvent("pointerdown", 600));
      expect(addSpy.mock.calls.some(([type]) => type === "pointermove")).toBe(true);
      window.dispatchEvent(pointerEvent("pointermove", 400));
      expect(wrapper.style.width).toBe("50%");
      expect(right.getAttribute("aria-valuenow")).toBe("50");
      expect(size?.dataset.size).toBe("50%");
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(wrapper.style.width).toBe("75%");
      expect(right.getAttribute("aria-valuenow")).toBe("75");
      for (const type of ["pointermove", "pointerup", "pointercancel", "keydown"]) {
        expect(removeSpy.mock.calls.some(([name]) => name === type)).toBe(true);
      }

      right.dispatchEvent(pointerEvent("pointerdown", 600));
      window.dispatchEvent(pointerEvent("pointermove", 400));
      expect(wrapper.style.width).toBe("50%");
      window.dispatchEvent(pointerEvent("pointercancel", 400));
      expect(wrapper.style.width).toBe("75%");

      right.dispatchEvent(pointerEvent("pointerdown", 600));
      window.dispatchEvent(pointerEvent("pointermove", 400));
      window.dispatchEvent(pointerEvent("pointerup", 400));
      expect(wrapper.style.width).toBe("50%");
      expect(removeSpy.mock.calls.filter(([name]) => name === "pointermove").length).toBeGreaterThan(1);
      addSpy.mockRestore();
      removeSpy.mockRestore();

      fireEvent.keyDown(left, { key: "ArrowRight" });
      expect(wrapper.style.width).toBe("75%");
      expect(left.getAttribute("aria-valuenow")).toBe("75");
      fireEvent.keyDown(left, { key: "ArrowRight" });
      expect(wrapper.style.width).toBe("80%");
      fireEvent.keyDown(left, { key: "ArrowRight" });
      expect(wrapper.style.width).toBe("80%");
      fireEvent.keyDown(left, { key: "ArrowLeft" });
      expect(wrapper.style.width).toBe("75%");
      fireEvent.keyDown(left, { key: "End" });
      expect(wrapper.style.width).toBe("80%");
      fireEvent.keyDown(left, { key: "Home" });
      expect(wrapper.style.width).toBe("25%");
      fireEvent.keyDown(left, { key: "ArrowRight" });
      expect(wrapper.style.width).toBe("50%");

      // Undo and redo from a focused resize handle.
      fireEvent.keyDown(right, { key: "z", metaKey: true });
      await waitFor(() => expect(wrapper.style.width).toBe("25%"));
      fireEvent.keyDown(right, { key: "z", metaKey: true, shiftKey: true });
      await waitFor(() => expect(wrapper.style.width).toBe("50%"));
      fireEvent.keyDown(right, { key: "y", ctrlKey: true });
      await waitFor(() => expect(wrapper.style.width).toBe("50%"));

      mocks.addCommentWithImages.mockResolvedValueOnce({
        status: "ok",
        data: { ticket, uploaded: [], error: null },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(mocks.addCommentWithImages).toHaveBeenCalledTimes(1));
      const adf = adfOf(mocks.addCommentWithImages.mock.calls[0]) as {
        content?: { type?: string; attrs?: Record<string, unknown> }[];
      };
      const mediaSingle = adf.content?.find((node) => node.type === "mediaSingle");
      expect(mediaSingle?.attrs).toEqual({
        layout: "align-start",
        width: 50,
        widthType: "percentage",
      });
      await settle();
    } finally {
      env.restore();
    }
  });

  it("keeps a chosen image width in the draft across unmount and remount", async () => {
    const env = stubImageEnvironment({ naturalWidth: 640, naturalHeight: 320 });
    try {
      const ticket = makeTicket({ key: "RESIZE-DRAFT-1" });
      const first = render(<Composer ticket={ticket} onTicket={vi.fn()} />);
      setEditorContentWidth(800);
      pasteFiles([pngFile("draft.png")]);
      const wrapper = await waitFor(() => {
        const node = first.container.querySelector<HTMLElement>(".composer-local-image");
        expect(node).not.toBeNull();
        return node as HTMLElement;
      });
      expect(wrapper.style.width).toBe("75%");
      const left = screen.getAllByRole("slider", { name: "Resize draft.png" })[0] as HTMLElement;
      fireEvent.keyDown(left, { key: "ArrowLeft" });
      await waitFor(() => expect(wrapper.style.width).toBe("50%"));
      first.unmount();

      const second = render(<Composer ticket={ticket} onTicket={vi.fn()} />);
      setEditorContentWidth(800);
      await waitFor(() =>
        expect(second.container.querySelector<HTMLElement>(".composer-local-image")?.style.width).toBe("50%"),
      );
      const reloaded = screen.getAllByRole("slider", { name: "Resize draft.png" })[0] as HTMLElement;
      expect(reloaded.getAttribute("aria-valuenow")).toBe("50");
    } finally {
      env.restore();
    }
  });

  it("keeps a stored width from an older draft instead of applying the new tall-image default", async () => {
    const env = stubImageEnvironment({ naturalWidth: 1200, naturalHeight: 4000 });
    try {
      const ticket = makeTicket({ key: "RESIZE-DRAFT-2" });
      const first = render(<Composer ticket={ticket} onTicket={vi.fn()} />);
      setEditorContentWidth(800);
      pasteFiles([pngFile("old-tall.png")]);
      const wrapper = await waitFor(() => {
        const node = first.container.querySelector<HTMLElement>(".composer-local-image");
        expect(node).not.toBeNull();
        return node as HTMLElement;
      });
      // New default for a very tall image is 25%; the older draft stored 100%.
      expect(wrapper.style.width).toBe("25%");
      const handle = screen.getAllByRole("slider", { name: "Resize old-tall.png" })[0] as HTMLElement;
      fireEvent.keyDown(handle, { key: "End" });
      await waitFor(() => expect(wrapper.style.width).toBe("100%"));
      first.unmount();

      const second = render(<Composer ticket={ticket} onTicket={vi.fn()} />);
      setEditorContentWidth(800);
      await waitFor(() =>
        expect(second.container.querySelector<HTMLElement>(".composer-local-image")?.style.width).toBe(
          "100%",
        ),
      );
      const reloaded = screen.getAllByRole("slider", { name: "Resize old-tall.png" })[0] as HTMLElement;
      expect(reloaded.getAttribute("aria-valuenow")).toBe("100");
    } finally {
      env.restore();
    }
  });

  it("defaults image widths from natural width without upscaling for 1px, 64px, 300px and 4000px images", async () => {
    const cases: [number, number, string, string, string, number][] = [
      [1, 1, "0.1", "0.1", "0.1", 0.8],
      [64, 64, "8", "8", "8", 64],
      [300, 300, "25", "25", "37.5", 200],
      [4000, 100, "100", "25", "100", 800],
    ];
    for (const [naturalWidth, naturalHeight, pct, min, max, previewPx] of cases) {
      const env = stubImageEnvironment({ naturalWidth, naturalHeight });
      try {
        const { container, unmount } = render(
          <Composer ticket={makeTicket({ key: `IMG-DEF-${naturalWidth}` })} onTicket={vi.fn()} />,
        );
        setEditorContentWidth(800);
        pasteFiles([pngFile(`${naturalWidth}.png`)]);
        const wrapper = await waitFor(() => {
          const node = container.querySelector<HTMLElement>(".composer-local-image");
          expect(node).not.toBeNull();
          return node as HTMLElement;
        });
        expect(wrapper.style.width).toBe(`${pct}%`);
        const handle = screen.getAllByRole("slider", { name: `Resize ${naturalWidth}.png` })[0] as HTMLElement;
        expect(handle.getAttribute("aria-valuenow")).toBe(pct);
        expect(handle.getAttribute("aria-valuemin")).toBe(min);
        expect(handle.getAttribute("aria-valuemax")).toBe(max);
        // Preview CSS width in pixels never exceeds the natural width.
        const previewPercent = Number.parseFloat(wrapper.style.width);
        expect((previewPercent / 100) * 800).toBeCloseTo(previewPx, 5);
        unmount();
      } finally {
        env.restore();
      }
    }
  });

  it("starts large and tall images at the largest quarter width that fits 360px tall and sends that width", async () => {
    // 3000x2000 in 800px: 75% would be 400px tall, so it starts at 50% and
    // the preview is drawn at 50%, matching the handles and the sent width.
    let env = stubImageEnvironment({ naturalWidth: 3000, naturalHeight: 2000 });
    try {
      const ticket = makeTicket({ key: "IMG-HEIGHT-1" });
      const { container, unmount } = render(<Composer ticket={ticket} onTicket={vi.fn()} />);
      setEditorContentWidth(800);
      pasteFiles([pngFile("wide-tall.png")]);
      const wrapper = await waitFor(() => {
        const node = container.querySelector<HTMLElement>(".composer-local-image");
        expect(node).not.toBeNull();
        return node as HTMLElement;
      });
      expect(wrapper.style.width).toBe("50%");
      const handle = screen.getAllByRole("slider", { name: "Resize wide-tall.png" })[0] as HTMLElement;
      expect(handle.getAttribute("aria-valuenow")).toBe("50");
      expect(wrapper.querySelector<HTMLElement>(".composer-image-size")?.dataset.size).toBe("50%");
      mocks.addCommentWithImages.mockResolvedValueOnce({
        status: "ok",
        data: { ticket, uploaded: [], error: null },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(mocks.addCommentWithImages).toHaveBeenCalledTimes(1));
      const adf = adfOf(mocks.addCommentWithImages.mock.calls[0]) as {
        content?: { type?: string; attrs?: Record<string, unknown> }[];
      };
      const mediaSingle = adf.content?.find((node) => node.type === "mediaSingle");
      expect(mediaSingle?.attrs).toEqual({
        layout: "align-start",
        width: 50,
        widthType: "percentage",
      });
      await settle();
      unmount();
    } finally {
      env.restore();
    }

    // 1200x4000 is so tall that even 25% is over 360px; it never drops below
    // 25% and is sent at 25% at the same width shown.
    env = stubImageEnvironment({ naturalWidth: 1200, naturalHeight: 4000 });
    try {
      const ticket = makeTicket({ key: "IMG-HEIGHT-2" });
      const { container } = render(<Composer ticket={ticket} onTicket={vi.fn()} />);
      setEditorContentWidth(800);
      pasteFiles([pngFile("very-tall.png")]);
      const wrapper = await waitFor(() => {
        const node = container.querySelector<HTMLElement>(".composer-local-image");
        expect(node).not.toBeNull();
        return node as HTMLElement;
      });
      expect(wrapper.style.width).toBe("25%");
      const handle = screen.getAllByRole("slider", { name: "Resize very-tall.png" })[0] as HTMLElement;
      expect(handle.getAttribute("aria-valuenow")).toBe("25");
      mocks.addCommentWithImages.mockResolvedValueOnce({
        status: "ok",
        data: { ticket, uploaded: [], error: null },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(mocks.addCommentWithImages).toHaveBeenCalledTimes(2));
      const adf = adfOf(mocks.addCommentWithImages.mock.calls[1]) as {
        content?: { type?: string; attrs?: Record<string, unknown> }[];
      };
      const mediaSingle = adf.content?.find((node) => node.type === "mediaSingle");
      expect(mediaSingle?.attrs).toEqual({
        layout: "align-start",
        width: 25,
        widthType: "percentage",
      });
      await settle();
    } finally {
      env.restore();
    }
  });

  it("drops empty code blocks at send and keeps Send disabled for an otherwise empty document", async () => {
    const first = render(<Composer ticket={makeTicket({ key: "EMPTY-CODE-1" })} onTicket={vi.fn()} />);
    const more = screen.getByRole("button", { name: "More formatting" });
    fireEvent.click(more);
    const menu = await screen.findByRole("menu", { name: "More formatting" });
    fireEvent.click(within(menu).getByRole("menuitemcheckbox", { name: "Code block" }));
    await waitFor(() => expect(first.container.querySelector(".composer-code-block")).not.toBeNull());
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
    expect(screen.queryByText("Write a reply")).toBeNull();
    first.unmount();

    render(<Composer ticket={makeTicket({ key: "EMPTY-CODE-2" })} onTicket={vi.fn()} />);
    pasteMessage("", "<p>Hello</p><pre></pre>");
    await waitFor(() => expect(messageText()).toContain("Hello"));
    await waitFor(() => expect(document.querySelector(".composer-code-block")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocks.addCommentAdf).toHaveBeenCalledTimes(1));
    const adf = adfOf(mocks.addCommentAdf.mock.calls[0]) as { content?: { type: string }[] };
    expect(adf.content?.map((node) => node.type)).toEqual(["paragraph"]);
    await settle();
  });

  it("disables Code block in More formatting inside a list item", async () => {
    const { container } = render(
      <Composer ticket={makeTicket({ key: "LIST-CODE-1" })} onTicket={vi.fn()} />,
    );
    pasteMessage("item");
    fireEvent.keyDown(messageBox(), { key: "a", metaKey: true });
    fireEvent.click(screen.getByRole("button", { name: "More formatting" }));
    let menu = await screen.findByRole("menu", { name: "More formatting" });
    fireEvent.click(within(menu).getByRole("menuitemcheckbox", { name: /Numbered list/ }));
    await waitFor(() => expect(container.querySelector("ol li")).not.toBeNull());

    const more = screen.getByRole("button", { name: "More formatting" });
    fireEvent.click(more);
    menu = await screen.findByRole("menu", { name: "More formatting" });
    const item = within(menu).getByRole<HTMLButtonElement>("menuitemcheckbox", { name: "Code block" });
    expect(item.disabled).toBe(true);
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.classList.contains("format-menu-disabled")).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Code block" }).disabled).toBe(true);
    fireEvent.click(item);
    expect(container.querySelector(".composer-code-block")).toBeNull();
    expect(screen.getByRole("menu", { name: "More formatting" })).toBeTruthy();
  });

  it("turns a multi-line code block back into one paragraph per line", async () => {
    const { container } = render(
      <Composer ticket={makeTicket({ key: "MULTILINE-CODE-1" })} onTicket={vi.fn()} />,
    );
    pasteMessage("", "<pre>a\nb\nc</pre>");
    await waitFor(() => expect(container.querySelector(".composer-code-block")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "More formatting" }));
    const menu = await screen.findByRole("menu", { name: "More formatting" });
    fireEvent.click(within(menu).getByRole("menuitemcheckbox", { name: "Code block" }));
    await waitFor(() => expect(container.querySelector(".composer-code-block")).toBeNull());
    const paragraphs = Array.from(container.querySelectorAll(".composer-input p")).map((p) => p.textContent);
    expect(paragraphs).toEqual(["a", "b", "c"]);
  });

  it("shares the image limit between batches added while others are still being read", async () => {
    const env = stubImageEnvironment();
    try {
      const { container } = render(
        <Composer ticket={makeTicket({ key: "CAP-RACE-1" })} onTicket={vi.fn()} />,
      );
      // Two batches of six, the second before the first has finished reading.
      pasteFiles(Array.from({ length: 6 }, (_, index) => pngFile(`first-${index + 1}.png`)));
      pasteFiles(Array.from({ length: 6 }, (_, index) => pngFile(`second-${index + 1}.png`)));
      expect((await screen.findByRole("alert")).textContent).toBe(
        "Up to 10 images per reply. 2 images weren't added.",
      );
      await waitFor(() => expect(container.querySelectorAll(".composer-local-image")).toHaveLength(10));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(container.querySelectorAll(".composer-local-image")).toHaveLength(10);
      // Ten is allowed, so the reply can still be sent.
      expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false);
    } finally {
      env.restore();
    }
  });

  it("refuses excess image count and total size at insert time for paste, drop and Attach", async () => {
    // Paste 11 valid images: ten are inserted and the eleventh is refused.
    let env = stubImageEnvironment();
    try {
      const { container, unmount } = render(
        <Composer ticket={makeTicket({ key: "CAP-PASTE-1" })} onTicket={vi.fn()} />,
      );
      pasteFiles(Array.from({ length: 11 }, (_, index) => pngFile(`many-${index + 1}.png`)));
      await waitFor(() => expect(container.querySelectorAll(".composer-local-image")).toHaveLength(10));
      expect((await screen.findByRole("alert")).textContent).toBe(
        "Up to 10 images per reply. 1 image wasn't added.",
      );
      expect(container.querySelectorAll(".composer-local-image")).toHaveLength(10);
      expect(env.createObjectURL).toHaveBeenCalledTimes(10);
      unmount();
    } finally {
      env.restore();
    }

    // Drop 11 valid images: ten are inserted and the eleventh is refused.
    env = stubImageEnvironment();
    try {
      const { container, unmount } = render(
        <Composer ticket={makeTicket({ key: "CAP-DROP-1" })} onTicket={vi.fn()} />,
      );
      const files = Array.from({ length: 11 }, (_, index) => pngFile(`drop-${index + 1}.png`));
      fireEvent.drop(messageBox(), {
        dataTransfer: { files, types: ["Files"] },
        clientX: 20,
        clientY: 20,
      });
      await waitFor(() => expect(container.querySelectorAll(".composer-local-image")).toHaveLength(10));
      expect((await screen.findByRole("alert")).textContent).toBe(
        "Up to 10 images per reply. 1 image wasn't added.",
      );
      expect(env.createObjectURL).toHaveBeenCalledTimes(10);
      unmount();
    } finally {
      env.restore();
    }

    // Attach input also refuses an eleventh image.
    env = stubImageEnvironment();
    try {
      const { container, unmount } = render(
        <Composer ticket={makeTicket({ key: "CAP-ATTACH-1" })} onTicket={vi.fn()} />,
      );
      pasteFiles(Array.from({ length: 10 }, (_, index) => pngFile(`ten-${index + 1}.png`)));
      await waitFor(() => expect(container.querySelectorAll(".composer-local-image")).toHaveLength(10));
      const input = container.querySelector<HTMLInputElement>('input[type="file"]') as HTMLInputElement;
      Object.defineProperty(input, "files", { configurable: true, value: [pngFile("eleventh.png")] });
      fireEvent.change(input);
      expect((await screen.findByRole("alert")).textContent).toBe(
        "Up to 10 images per reply. 1 image wasn't added.",
      );
      expect(container.querySelectorAll(".composer-local-image")).toHaveLength(10);
      unmount();
    } finally {
      env.restore();
    }

    // Four 10 MB images fill the 40 MB total; the fifth small image is refused.
    env = stubImageEnvironment();
    try {
      const { container, unmount } = render(
        <Composer ticket={makeTicket({ key: "CAP-TOTAL-1" })} onTicket={vi.fn()} />,
      );
      const big = Array.from({ length: 4 }, (_, index) => {
        const file = pngFile(`big-${index + 1}.png`);
        Object.defineProperty(file, "size", { configurable: true, value: 10 * 1024 * 1024 });
        return file;
      });
      pasteFiles([...big, pngFile("small.png")]);
      await waitFor(() => expect(container.querySelectorAll(".composer-local-image")).toHaveLength(4));
      expect((await screen.findByRole("alert")).textContent).toBe(
        "Those images are too large to send together. 1 image wasn't added.",
      );
      expect(container.querySelectorAll(".composer-local-image")).toHaveLength(4);
      expect(env.createObjectURL).toHaveBeenCalledTimes(4);
      unmount();
    } finally {
      env.restore();
    }
  });

  it("selects the image node on handle focus and keeps other keys away from stale editor text", async () => {
    const env = stubImageEnvironment({ naturalWidth: 640, naturalHeight: 320 });
    try {
      const { container } = render(
        <Composer ticket={makeTicket({ key: "HANDLE-FOCUS-1" })} onTicket={vi.fn()} />,
      );
      setEditorContentWidth(800);
      pasteFiles([pngFile("shot.png")]);
      await waitFor(() => expect(container.querySelector(".composer-local-image")).not.toBeNull());
      pasteMessage("Keep");
      await waitFor(() => expect(messageText()).toContain("Keep"));
      const wrapper = container.querySelector(".composer-local-image") as HTMLElement;
      const handle = screen.getAllByRole("slider", { name: "Resize shot.png" })[0] as HTMLElement;
      act(() => handle.focus());
      expect(wrapper.classList.contains("ProseMirror-selectednode")).toBe(true);
      for (const key of ["Enter", "Backspace", "a", "Delete"]) {
        fireEvent.keyDown(handle, { key });
      }
      expect(messageText()).toContain("Keep");
      expect(container.querySelectorAll(".composer-local-image")).toHaveLength(1);
      expect(wrapper.classList.contains("ProseMirror-selectednode")).toBe(true);
    } finally {
      env.restore();
    }
  });

});
