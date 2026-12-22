import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  AiOverview,
  SimilarTicketsResult,
  ThreadSummaryResult,
  TicketAiState,
  TidyTone,
  TidyUpResult,
} from "../bindings";

const mocks = vi.hoisted(() => ({
  openExternal: vi.fn(),
  aiOverview: vi.fn(),
  aiTicketState: vi.fn(),
  aiSetTicketOverride: vi.fn(),
  aiSummarize: vi.fn(),
  aiTidyTones: vi.fn(),
  aiTidy: vi.fn(),
  aiSimilar: vi.fn(),
  aiCancel: vi.fn(),
  listen: vi.fn(),
  listener: null as null | ((event: { payload: { requestId: string; delta: string } }) => void),
}));

vi.mock("../bindings", () => ({
  OPENCODE_KEY_URL: "https://opencode.ai/auth",
  commands: {
    openExternal: mocks.openExternal,
    aiOverview: mocks.aiOverview,
    aiTicketState: mocks.aiTicketState,
    aiSetTicketOverride: mocks.aiSetTicketOverride,
    aiSummarize: mocks.aiSummarize,
    aiTidyTones: mocks.aiTidyTones,
    aiTidy: mocks.aiTidy,
    aiSimilar: mocks.aiSimilar,
    aiCancel: mocks.aiCancel,
  },
  events: {
    aiStream: { listen: mocks.listen },
  },
}));

import { AiRailLock } from "./RailAi";
import { SentDialog } from "./SentDialog";
import { SimilarTickets } from "./Similar";
import { SummaryButton, SummaryPanel } from "./Summary";
import { TidyButton, TidyPanel } from "./TidyUp";
import { resetAiStoreForTests } from "./request";

function overview(overrides: Partial<AiOverview["settings"]> = {}): AiOverview {
  return {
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
      sensitiveWords: ["password"],
      ...overrides,
    },
    chatgpt: { signedIn: false, email: null, needsSignIn: false, signingIn: false, lastError: null },
    keys: { opencodeGo: true, opencodeZen: false, other: false },
    usageToday: 0,
  };
}

const allowed: TicketAiState = {
  allowed: true,
  overridden: false,
  matchedWord: null,
  matchedLocation: null,
  reason: null,
};

function emit(requestId: string, delta: string) {
  mocks.listener?.({ payload: { requestId, delta } });
}

function summaryResult(overrides: Partial<ThreadSummaryResult> = {}): ThreadSummaryResult {
  return {
    content: {
      happened: ["Leeds scanners stopped syncing.", "Firmware was ruled out."],
      actions: [
        { side: "us", text: "Confirm the fix" },
        { side: "client", text: "Restart the scanners" },
      ],
    },
    cached: false,
    generatedAt: Date.now(),
    sent: "Summarise this support ticket thread.\nTitle: [Person 1] at Client A",
    ...overrides,
  };
}

const tidyResult = (text: string, tone: TidyTone, cached = false): TidyUpResult => ({
  text,
  tone,
  cached,
  sent: "Rewrite [Person 1] draft at Client A",
});

beforeEach(() => {
  vi.clearAllMocks();
  resetAiStoreForTests();
  mocks.listener = null;
  mocks.listen.mockImplementation(
    (cb: (event: { payload: { requestId: string; delta: string } }) => void) => {
      mocks.listener = cb;
      return Promise.resolve(() => {});
    },
  );
  mocks.aiOverview.mockResolvedValue({ status: "ok", data: overview() });
  mocks.aiTicketState.mockResolvedValue({ status: "ok", data: allowed });
  mocks.aiCancel.mockResolvedValue({ status: "ok", data: null });
  mocks.openExternal.mockResolvedValue({ status: "ok", data: null });
  mocks.aiTidyTones.mockResolvedValue({
    status: "ok",
    data: ["likeMe", "friendly", "formal", "brief"] as TidyTone[],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("SentDialog", () => {
  it("shows the exact redacted payload and closes on Escape or backdrop", () => {
    const onClose = vi.fn();
    const text = "Draft: hi [Person 1] at Client A";
    const { rerender } = render(<SentDialog text={text} onClose={onClose} />);
    expect(screen.getByRole("dialog", { name: "Sent to AI" })).toBeTruthy();
    expect(screen.getByText(text)).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    const dialog = screen.getByRole("presentation");
    fireEvent.mouseDown(dialog);
    expect(onClose).toHaveBeenCalledTimes(2);
    rerender(<SentDialog text={null} onClose={onClose} />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("thread summary", () => {
  it("streams, cancels, shows the cached indicator and shows what was sent", async () => {
    let resolveSummary: ((value: unknown) => void) | null = null;
    mocks.aiSummarize.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSummary = resolve;
        }),
    );
    render(
      <>
        <SummaryButton ticketKey="HAL-482" updated={10} messageCount={3} />
        <SummaryPanel ticketKey="HAL-482" clientName="Halden Logistics" />
      </>,
    );
    const button = await screen.findByRole("button", { name: "Summarise" });
    fireEvent.click(button);
    await waitFor(() => expect(mocks.aiSummarize).toHaveBeenCalled());
    const [, requestId] = mocks.aiSummarize.mock.calls[0] as [string, string, boolean];
    expect(button.querySelector(".spin")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.getByText("Reading the thread...")).toBeTruthy();
    // Streamed text is shown in the finished layout as it arrives, never raw.
    act(() => emit(requestId, "What's happened:\n- Leeds scanners stopped"));
    act(() => emit(requestId, " syncing.\nOpen act"));
    const firstItem = await screen.findByText("Leeds scanners stopped syncing.");
    expect(firstItem.tagName).toBe("LI");
    expect(screen.queryByText(/What's happened:/)).toBeNull();
    expect(screen.queryByText(/Open act$/)).toBeNull();
    act(() => emit(requestId, "ions:\n- Us: Confirm the fix\n- Cli"));
    await screen.findByText("Confirm the fix");
    expect(screen.queryByText(/Cli$/)).toBeNull();
    act(() =>
      resolveSummary?.({
        status: "ok",
        data: summaryResult(),
      }),
    );
    await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull());
    // The finished summary keeps the streamed lines rather than replacing them.
    expect(screen.getByText("Leeds scanners stopped syncing.")).toBe(firstItem);
    expect(screen.getByText("Confirm the fix")).toBeTruthy();
    expect(screen.getByText("Halden Logistics")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Summarise" })).toBeNull();

    fireEvent.click(screen.getByText("Show what was sent"));
    expect(screen.getByRole("dialog", { name: "Sent to AI" }).textContent).toContain(
      "Title: [Person 1] at Client A",
    );
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    // A cached result shows its indicator and can be dismissed and reopened.
    mocks.aiSummarize.mockResolvedValue({
      status: "ok",
      data: summaryResult({ cached: true }),
    });
    fireEvent.click(screen.getByRole("button", { name: "Close summary" }));
    await screen.findByRole("button", { name: "Summarise" });
    fireEvent.click(screen.getByRole("button", { name: "Summarise" }));
    await screen.findByText("Cached");
    expect(mocks.aiSummarize).toHaveBeenCalledTimes(2);
    // [ticketKey, requestId, auto, fresh]
    expect(mocks.aiSummarize.mock.calls[1]?.[3]).toBe(false);

    // Redo asks for a new summary rather than the cached one.
    mocks.aiSummarize.mockResolvedValue({ status: "ok", data: summaryResult() });
    fireEvent.click(screen.getByRole("button", { name: "Redo" }));
    await waitFor(() => expect(mocks.aiSummarize).toHaveBeenCalledTimes(3));
    expect(mocks.aiSummarize.mock.calls[2]?.[3]).toBe(true);
    await waitFor(() => expect(screen.queryByText("Cached")).toBeNull());
  });

  it("cancels an in-flight summary and aborts it", async () => {
    mocks.aiSummarize.mockImplementation(
      () =>
        new Promise(() => {
          // never resolves; cancel calls aiCancel
        }),
    );
    render(
      <>
        <SummaryButton ticketKey="HAL-482" updated={10} messageCount={3} />
        <SummaryPanel ticketKey="HAL-482" clientName="Halden Logistics" />
      </>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Summarise" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(mocks.aiCancel).toHaveBeenCalled());
    expect(screen.queryByRole("dialog", { name: "Sent to AI" })).toBeNull();
  });

  it("disables the button on a sensitive ticket and honours automatic mode", async () => {
    const locked: TicketAiState = {
      allowed: false,
      overridden: false,
      matchedWord: "password",
      matchedLocation: "title",
      reason: "AI is off. The title mentions “password”.",
    };
    mocks.aiTicketState.mockResolvedValue({ status: "ok", data: locked });
    const first = render(<SummaryButton ticketKey="HAL-100" updated={10} messageCount={3} />);
    const button = await screen.findByRole("button", { name: "Summarise" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(button.getAttribute("title")).toBe("AI is off. The title mentions “password”.");
    expect(mocks.aiSummarize).not.toHaveBeenCalled();
    first.unmount();

    resetAiStoreForTests();
    mocks.aiOverview.mockResolvedValue({
      status: "ok",
      data: overview({ runMode: "automatic", autoSummaries: true }),
    });
    mocks.aiTicketState.mockResolvedValue({ status: "ok", data: allowed });
    mocks.aiSummarize.mockResolvedValue({ status: "ok", data: summaryResult({ cached: true }) });
    render(<SummaryButton ticketKey="HAL-482" updated={10} messageCount={3} />);
    await waitFor(() => expect(mocks.aiSummarize).toHaveBeenCalled());
    expect(mocks.aiSummarize.mock.calls[0]?.[2]).toBe(true);
  });
});

function TidyHarness({ initial = "hi Mark, fixed it" }: { initial?: string }) {
  const [draft, setDraft] = useState(initial);
  return (
    <div>
      <textarea aria-label="Draft" value={draft} onChange={(event) => setDraft(event.target.value)} />
      <TidyButton ticketKey="HAL-482" draft={draft} />
      <TidyPanel ticketKey="HAL-482" onReplace={setDraft} />
    </div>
  );
}

describe("Tidy up", () => {
  it("offers tones, streams, replaces and keeps the draft", async () => {
    let resolveTidy: ((value: unknown) => void) | null = null;
    mocks.aiTidy.mockImplementation(
      (_key: string, _draft: string, tone: TidyTone) =>
        new Promise((resolve) => {
          resolveTidy = (value) => resolve(value);
          if (tone === "friendly") {
            resolve({
              status: "ok",
              data: tidyResult("Hi Mark, fixed and deployed.", "friendly"),
            });
          }
        }),
    );
    render(<TidyHarness />);
    const tidyButton = await screen.findByRole("button", { name: "Tidy up" });
    fireEvent.click(tidyButton);
    await waitFor(() => expect(mocks.aiTidy).toHaveBeenCalled());
    expect((mocks.aiTidy.mock.calls[0] as unknown[])[2]).toBe("likeMe");
    const tidyText = await screen.findByText("Tidying your draft...");
    expect(tidyText).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Like me" })).toBeTruthy();
    act(() =>
      resolveTidy?.({
        status: "ok",
        data: tidyResult("Thanks Mark, that's sorted now.", "likeMe"),
      }),
    );
    await screen.findByText("Thanks Mark, that's sorted now.");
    fireEvent.click(screen.getByText("What was sent"));
    expect(screen.getByRole("dialog", { name: "Sent to AI" }).textContent).toContain(
      "Rewrite [Person 1] draft at Client A",
    );
    fireEvent.keyDown(window, { key: "Escape" });

    // Another tone replaces the result and keeps the same draft until Replace.
    fireEvent.click(screen.getByRole("button", { name: "Friendly" }));
    await waitFor(() =>
      expect(mocks.aiTidy).toHaveBeenLastCalledWith(
        "HAL-482",
        "hi Mark, fixed it",
        "friendly",
        expect.any(String),
      ),
    );
    await screen.findByText("Hi Mark, fixed and deployed.");
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    expect((screen.getByLabelText("Draft") as HTMLTextAreaElement).value).toBe(
      "Hi Mark, fixed and deployed.",
    );
    expect(screen.queryByRole("button", { name: "Replace" })).toBeNull();

    // Keep mine leaves the draft unchanged.
    fireEvent.click(screen.getByRole("button", { name: "Tidy up" }));
    await screen.findByRole("button", { name: "Keep mine" });
    fireEvent.click(screen.getByRole("button", { name: "Keep mine" }));
    expect((screen.getByLabelText("Draft") as HTMLTextAreaElement).value).toBe(
      "Hi Mark, fixed and deployed.",
    );
    expect(screen.queryByRole("button", { name: "Keep mine" })).toBeNull();
  });

  it("hides the Like me tone when the user has no examples", async () => {
    mocks.aiTidyTones.mockResolvedValue({
      status: "ok",
      data: ["friendly", "formal", "brief"] as TidyTone[],
    });
    mocks.aiTidy.mockImplementation((_key: string, _draft: string, tone: TidyTone) =>
      Promise.resolve({ status: "ok", data: tidyResult("Friendly text", tone) }),
    );
    render(<TidyHarness />);
    fireEvent.click(await screen.findByRole("button", { name: "Tidy up" }));
    await waitFor(() => expect(mocks.aiTidy).toHaveBeenCalled());
    expect((mocks.aiTidy.mock.calls[0] as unknown[])[2]).toBe("friendly");
    await screen.findByRole("button", { name: "Friendly" });
    expect(screen.queryByRole("button", { name: "Like me" })).toBeNull();
    await screen.findByText("Friendly text");
  });
});

const similarResult: SimilarTicketsResult = {
  matches: [
    {
      key: "HAL-317",
      summary: "Scanner sync rejects batches with a trailing space",
      spaceKey: "HAL",
      spaceColour: "#e4572e",
      strength: "strong",
      quote: "Sync rejects the batch when depot_code has a trailing space.",
      highlights: ["depot_code has a trailing space"],
      commentId: "c-1",
      commentAuthor: "Priya Nair",
      commentCreated: 1,
      ticketUrl: "https://halden.atlassian.net/browse/HAL-317",
      commentUrl: "https://halden.atlassian.net/browse/HAL-317?focusedCommentId=c-1",
    },
  ],
  ticketsScanned: 41,
  commentsScanned: 212,
  cached: false,
  generatedAt: Date.now(),
  sent: "Suggest Jira search terms.\nTicket: [Person 1] at Client A",
};

describe("Similar tickets", () => {
  it("finds similar with context, opens tickets and shows what was sent", async () => {
    mocks.aiSimilar.mockResolvedValue({ status: "ok", data: similarResult });
    const onOpenTicket = vi.fn();
    render(<SimilarTickets ticketKey="HAL-482" updated={10} messageCount={3} onOpenTicket={onOpenTicket} />);
    const find = await screen.findByRole("button", { name: "Find similar" });
    fireEvent.click(screen.getByRole("button", { name: "Add context" }));
    fireEvent.change(screen.getByLabelText("Context"), {
      target: { value: "Where I suggested a restart" },
    });
    fireEvent.click(find);
    await waitFor(() =>
      expect(mocks.aiSimilar).toHaveBeenCalledWith(
        "HAL-482",
        "Where I suggested a restart",
        expect.any(String),
        false,
      ),
    );
    await screen.findByText("Strong match");
    expect(screen.getByText("Scanner sync rejects batches with a trailing space")).toBeTruthy();
    expect(screen.getByText("depot_code has a trailing space").tagName).toBe("MARK");
    expect(document.querySelector(".ai-found .top .ttl")?.textContent).toBe(
      "Scanner sync rejects batches with a trailing space",
    );
    expect(document.querySelector(".ai-found .src .tag")?.textContent).toBe("Strong match");
    expect(screen.getByText("41 tickets, 212 comments")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "HAL-317" }));
    expect(onOpenTicket).toHaveBeenCalledWith("HAL-317");
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    expect(mocks.openExternal).toHaveBeenCalledWith(
      "https://halden.atlassian.net/browse/HAL-317?focusedCommentId=c-1",
    );
    fireEvent.click(screen.getByText("Show what was sent"));
    expect(screen.getByRole("dialog", { name: "Sent to AI" }).textContent).toContain(
      "Ticket: [Person 1] at Client A",
    );
  });

  it("highlights only matching quote text and renders it as plain text", async () => {
    const first = similarResult.matches[0];
    if (!first) throw new Error("Missing similar fixture");
    const unsafe: SimilarTicketsResult = {
      ...similarResult,
      matches: [
        {
          ...first,
          quote: "Use <b>bold</b> steps for depot_code.",
          highlights: ["<b>bold</b>", "missing"],
        },
      ],
    };
    mocks.aiSimilar.mockResolvedValue({ status: "ok", data: unsafe });
    render(<SimilarTickets ticketKey="HAL-482" updated={10} messageCount={3} />);
    fireEvent.click(await screen.findByRole("button", { name: "Find similar" }));
    const mark = await screen.findByText("<b>bold</b>");
    expect(mark.tagName).toBe("MARK");
    expect(mark.parentElement?.querySelector("b")).toBeNull();
    expect(document.querySelector(".ai-found blockquote")?.textContent).toBe(
      "Use <b>bold</b> steps for depot_code.",
    );
  });

  it("disables Find similar when the ticket is kept from AI", async () => {
    mocks.aiTicketState.mockResolvedValue({
      status: "ok",
      data: {
        allowed: false,
        overridden: false,
        matchedWord: "password",
        matchedLocation: "title",
        reason: "AI is off. The title mentions “password”.",
      },
    });
    render(<SimilarTickets ticketKey="HAL-100" updated={10} messageCount={3} />);
    const find = await screen.findByRole("button", { name: "Find similar" });
    expect((find as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.aiSimilar).not.toHaveBeenCalled();
  });
});

describe("AI rail lock and override", () => {
  it("explains the lock and turns AI on and off for one ticket", async () => {
    let current: TicketAiState = {
      allowed: false,
      overridden: false,
      matchedWord: "password",
      matchedLocation: "title",
      reason: "AI is off. The title mentions “password”.",
    };
    mocks.aiTicketState.mockImplementation(() => Promise.resolve({ status: "ok", data: current }));
    mocks.aiSetTicketOverride.mockImplementation((_key: string, enabled: boolean) => {
      current = enabled
        ? {
            allowed: true,
            overridden: true,
            matchedWord: "password",
            matchedLocation: "title",
            reason: null,
          }
        : {
            allowed: false,
            overridden: false,
            matchedWord: "password",
            matchedLocation: "title",
            reason: "AI is off. The title mentions “password”.",
          };
      return Promise.resolve({ status: "ok", data: current });
    });
    render(<AiRailLock ticketKey="HAL-100" />);
    await screen.findByText("AI is off. The title mentions “password”.");
    fireEvent.click(screen.getByRole("button", { name: "Turn on for this ticket" }));
    await waitFor(() =>
      expect(mocks.aiSetTicketOverride).toHaveBeenCalledWith("HAL-100", true),
    );
    await screen.findByText("AI is on for this ticket.");
    fireEvent.click(screen.getByRole("button", { name: "Turn off for this ticket" }));
    await waitFor(() =>
      expect(mocks.aiSetTicketOverride).toHaveBeenLastCalledWith("HAL-100", false),
    );
    await screen.findByText("AI is off. The title mentions “password”.");
  });
});
