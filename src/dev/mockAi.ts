import {
  events,
  type AiOverview,
  type AiSettings,
  type CommandError,
  type GoUsage,
  type ModelOption,
  type ProviderKind,
  type SimilarTicketsResult,
  type ThreadSummaryResult,
  type TicketAiState,
  type TidyTone,
  type TidyUpResult,
  type TimesheetSuggestionsInput,
  type TimesheetSuggestionsResult,
} from "../bindings";
import { getMockTicket } from "./mockTicketActions";

const STORAGE_KEY = "quay.mock.ai";

const DEFAULT_SETTINGS: AiSettings = {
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
  summaryThreshold: 8,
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
  sensitiveWords: ["password", "password reset", "credentials", "2FA", "MFA", "login details"],
};

type Stored = {
  settings?: AiSettings;
  keys?: { opencodeGo: boolean; opencodeZen: boolean; other: boolean };
  overrides?: Record<string, string>;
  chatgpt?: { signedIn: boolean; email: string | null; needsSignIn: boolean };
};

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function error(kind: CommandError["kind"], message: string): CommandError {
  return { kind, message } as CommandError;
}

function loadStored(): Stored {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as Stored;
  } catch {
    return {};
  }
}

function saveStored(value: Stored): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    // Storage unavailable: keep state in memory.
  }
}

function adfText(adf: string | null | undefined): string {
  if (!adf) return "";
  try {
    const value = JSON.parse(adf) as unknown;
    const parts: string[] = [];
    const walk = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      const record = node as Record<string, unknown>;
      if (record.type === "text" && typeof record.text === "string") parts.push(record.text);
      if (Array.isArray(record.content)) for (const child of record.content) walk(child);
    };
    walk(value);
    return parts.join(" ");
  } catch {
    return "";
  }
}

export type MockAi = {
  handle: (cmd: string, payload: Record<string, unknown>) => Promise<unknown> | undefined;
};

export function createMockAi(options: { worst?: boolean; tokenStream?: boolean } = {}): MockAi {
  const stored = loadStored();
  let settings: AiSettings = { ...copy(DEFAULT_SETTINGS), ...(stored.settings ?? {}) };
  let keys = stored.keys ?? { opencodeGo: true, opencodeZen: false, other: false };
  let overrides: Record<string, string> = stored.overrides ?? {};
  let chatgpt = stored.chatgpt ?? { signedIn: false, email: null as string | null, needsSignIn: false };
  let signingIn = false;
  let lastError: string | null = null;
  const usageToday = options.worst ? 40 : 6;
  const cancelled = new Set<string>();
  let requestCounter = 0;

  const persist = () => {
    saveStored({ settings, keys, overrides, chatgpt });
  };

  const overview = (): AiOverview => ({
    settings: copy(settings),
    chatgpt: {
      signedIn: chatgpt.signedIn,
      email: chatgpt.email,
      needsSignIn: chatgpt.needsSignIn,
      signingIn,
      lastError,
    },
    keys: copy(keys),
    usageToday,
  });

  const sensitiveFor = (key: string): { word: string; location: "title" | "description" | "comment" } | null => {
    const ticket = getMockTicket(key);
    const words = settings.sensitiveWords.filter((word) => word.trim() !== "");
    const test = (text: string) => {
      const lower = text.toLowerCase();
      return words.find((word) => lower.includes(word.trim().toLowerCase()));
    };
    if (ticket) {
      const titleHit = test(ticket.issue.summary);
      if (titleHit) return { word: titleHit, location: "title" };
      const descriptionHit = test(adfText(ticket.issue.descriptionAdf));
      if (descriptionHit) return { word: descriptionHit, location: "description" };
      for (const comment of ticket.comments) {
        const hit = test(comment.bodyText);
        if (hit) return { word: hit, location: "comment" };
      }
    }
    // A deterministic sensitive ticket for the browser preview.
    if (key === "HAL-100" && words.length > 0) {
      return { word: words[0] ?? "password", location: "title" };
    }
    return null;
  };

  const ticketState = (key: string): TicketAiState => {
    const hit = sensitiveFor(key);
    const overrideWord = overrides[key];
    const overridden = typeof overrideWord === "string";
    const blocked = hit !== null && !overridden;
    let reason: string | null = null;
    if (blocked && hit) {
      const place =
        hit.location === "title"
          ? "The title"
          : hit.location === "description"
            ? "The description"
            : "A comment";
      reason = `AI is off. ${place} mentions “${hit.word}”.`;
    }
    return {
      allowed: !blocked,
      overridden,
      matchedWord: hit?.word ?? null,
      matchedLocation: hit?.location ?? null,
      reason,
    };
  };

  const emitStream = (text: string, chunkCount = 4) => {
    const chunks: string[] = [];
    const size = Math.max(1, Math.ceil(text.length / chunkCount));
    for (let index = 0; index < text.length; index += size) {
      chunks.push(text.slice(index, index + size));
    }
    return chunks;
  };

  const runStream = async <T>(
    requestId: string,
    displayText: string,
    result: () => T,
    ms = 1100,
  ): Promise<T> => {
    // `?aistream=tokens`: tiny pieces every few milliseconds, like real providers.
    const chunks = options.tokenStream
      ? emitStream(displayText, Math.ceil(displayText.length / 3))
      : emitStream(displayText);
    const step = options.tokenStream ? 8 : Math.max(60, Math.floor(ms / Math.max(1, chunks.length)));
    for (const chunk of chunks) {
      if (cancelled.has(requestId)) throw error("ai", "Cancelled");
      await delay(step);
      if (cancelled.has(requestId)) throw error("ai", "Cancelled");
      void events.aiStream.emit({ requestId, delta: chunk }).catch(() => {});
    }
    await delay(120);
    if (cancelled.has(requestId)) throw error("ai", "Cancelled");
    return result();
  };

  const tidyText = (tone: TidyTone): string => {
    switch (tone) {
      case "likeMe":
        return "Thanks Mark, that's sorted now. The Leeds depot code had a trailing space, so sync was rejecting the batch. I've fixed the config and added a trim, so it won't come back. Can you restart the scanners and confirm?";
      case "friendly":
        return "Hi Mark, good news. The Leeds depot code had a trailing space, and that was making sync reject every batch. I've fixed the configuration and added a trim so it won't happen again. Could you restart the scanners and let me know if they sync?";
      case "formal":
        return "Good afternoon Mark. The cause was a trailing space in the Leeds depot code, which caused the sync service to reject each batch. We have corrected the configuration and now trim depot codes automatically. Please restart the scanners and confirm.";
      case "brief":
        return "Hi Mark, fixed. A trailing space in the Leeds depot code was blocking sync. Please restart the scanners and confirm.";
    }
  };

  const sentPreview = (key: string, task: "summary" | "tidy" | "similar", extra = ""): string => {
    const ticket = getMockTicket(key);
    const title = ticket?.issue.summary ?? "Pallet scanner sync failing";
    if (task === "summary") {
      return `Summarise this support ticket thread for the agent.\n\nUse exactly this format:\nWhat's happened:\n- one short line per point\nOpen actions:\n- Us: something the team needs to do\n- Client: something the client needs to do\n\nOnly include open actions that are still outstanding. Use British English.\n\nTicket\nTitle: ${title}\nSpace: Client A\nPeople and client names are replaced with placeholders such as [Person 1] and Client A.`;
    }
    if (task === "tidy") {
      return `Rewrite this support reply in the style of the examples.\n\nExamples:\n1. "Thanks [Person 2], that's sorted now. The export was timing out on big orders so we've split it into batches."\n2. "Hi [Person 3], found it. The footer template had a fixed height so long totals ran into it. Fixed and deployed."\n3. "Morning [Person 4], can you send a screenshot of the error? Then we can dig in."\n\nTheir last message:\n"Any news? [Person 5] are doing manual counts again tonight and I need to tell the shift manager by 17:30."\n\nDraft:\n"hi [Person 1], found it - the leeds depot code had a trailing space so sync rejected it. fixed in config + added trim on our side so wont happen again. can u restart scanners and confirm"`;
    }
    return `Suggest Jira search terms to find tickets similar to this ticket.\n\nTicket\nTitle: ${title}\nSpace: Client A\n${extra ? `Extra context from the agent:\n"${extra}"` : ""}\n\nCandidates are labelled with [Person 1], Client A and exact cached comments.`;
  };

  const summaryResult = (key: string, requestId: string): Promise<ThreadSummaryResult> => {
    const raw = `What's happened:\n- Leeds scanners stopped syncing on Monday. Other depots are fine.\n- Firmware and network were ruled out on Tuesday.\n- Sync rejects every Leeds batch with INVALID_DEPOT.\n\nOpen actions:\n- Us: Confirm the fix and explain the cause\n- Client: Restart the Leeds scanners`;
    return runStream(requestId, raw, () => ({
      content: {
        happened: [
          "Leeds scanners stopped syncing on Monday. Other depots are fine.",
          "Firmware and network were ruled out on Tuesday.",
          "Sync rejects every Leeds batch with INVALID_DEPOT.",
        ],
        actions: [
          { side: "us", text: "Confirm the fix and explain the cause" },
          { side: "client", text: "Restart the Leeds scanners" },
        ],
      },
      cached: false,
      generatedAt: Date.now(),
      sent: sentPreview(key, "summary"),
    }));
  };

  return {
    handle(cmd, payload) {
      const key = typeof payload.ticketKey === "string" ? payload.ticketKey : "";
      const requestId = typeof payload.requestId === "string" ? payload.requestId : `mock-${++requestCounter}`;
      switch (cmd) {
        case "ai_overview":
          return Promise.resolve(copy(overview()));
        case "ai_save_settings": {
          const next = payload.settings as AiSettings | undefined;
          if (next) {
            settings = copy(next);
            persist();
          }
          return Promise.resolve(copy(overview()));
        }
        case "ai_set_key": {
          const provider = payload.provider as ProviderKind;
          const value = typeof payload.key === "string" ? payload.key.trim() : "";
          if (provider === "chatGpt") {
            return Promise.reject(error("invalid", "ChatGPT signs in with your ChatGPT account"));
          }
          if (!value) return Promise.reject(error("invalid", "Enter a key"));
          if ((provider === "openCodeGo" || provider === "openCodeZen") && !value.startsWith("oc_sk_")) {
            return Promise.reject(error("invalid", "OpenCode keys start with oc_sk_"));
          }
          if (provider === "openCodeGo") keys = { ...keys, opencodeGo: true };
          if (provider === "openCodeZen") keys = { ...keys, opencodeZen: true };
          if (provider === "other") keys = { ...keys, other: true };
          persist();
          return Promise.resolve(copy(overview()));
        }
        case "ai_clear_key": {
          const provider = payload.provider as ProviderKind;
          if (provider === "openCodeGo") keys = { ...keys, opencodeGo: false };
          if (provider === "openCodeZen") keys = { ...keys, opencodeZen: false };
          if (provider === "other") keys = { ...keys, other: false };
          persist();
          return Promise.resolve(copy(overview()));
        }
        case "ai_models": {
          const provider = payload.provider as ProviderKind;
          const lists: Record<string, ModelOption[]> = {
            openCodeGo: [
              { id: "glm-5.3", name: "GLM 5.3" },
              { id: "kimi-k3", name: "Kimi K3" },
              { id: "qwen3.8-flash", name: "Qwen3.8 Flash" },
              { id: "minimax-m3", name: "MiniMax M3" },
            ],
            openCodeZen: [
              { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
              { id: "gpt-6-luna", name: "GPT 6 Luna" },
              { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
            ],
            other: [
              { id: "qwen3:14b", name: "Qwen3 14B" },
              { id: "llama3.2", name: "Llama 3.2" },
            ],
          };
          return delay(200).then(() => copy(lists[provider] ?? []));
        }
        case "ai_go_usage": {
          const usage: GoUsage = options.worst
            ? {
                rolling: { status: "rateLimited", percent: 100, resetsAt: "2026-12-18T18:40:00.000Z" },
                weekly: { status: "ok", percent: 94, resetsAt: "2026-12-21T00:00:00.000Z" },
                monthly: { status: "ok", percent: 62, resetsAt: "2026-12-31T00:00:00.000Z" },
              }
            : {
                rolling: { status: "ok", percent: 12, resetsAt: "2026-12-18T18:40:00.000Z" },
                weekly: { status: "ok", percent: 31, resetsAt: "2026-12-21T00:00:00.000Z" },
                monthly: { status: "ok", percent: 18, resetsAt: "2026-12-31T00:00:00.000Z" },
              };
          return delay(150).then(() => copy(usage));
        }
        case "ai_test_other": {
          return delay(600).then(() => "OK");
        }
        case "ai_chatgpt_start": {
          signingIn = true;
          lastError = null;
          chatgpt = { ...chatgpt, needsSignIn: false };
          void delay(1200).then(() => {
            signingIn = false;
            chatgpt = { signedIn: true, email: "sam@example.com", needsSignIn: false };
            persist();
          });
          return Promise.resolve(null);
        }
        case "ai_chatgpt_cancel": {
          signingIn = false;
          return Promise.resolve(null);
        }
        case "ai_chatgpt_sign_out": {
          signingIn = false;
          lastError = null;
          chatgpt = { signedIn: false, email: null, needsSignIn: false };
          persist();
          return Promise.resolve(copy(overview()));
        }
        case "ai_ticket_state":
          return Promise.resolve(ticketState(key));
        case "ai_set_ticket_override": {
          if (payload.enabled === true) {
            const hit = sensitiveFor(key);
            overrides = { ...overrides, [key]: hit?.word ?? "manual override" };
          } else {
            overrides = Object.fromEntries(
              Object.entries(overrides).filter(([entryKey]) => entryKey !== key),
            );
          }
          persist();
          return Promise.resolve(ticketState(key));
        }
        case "ai_cancel": {
          cancelled.add(requestId);
          return Promise.resolve(null);
        }
        case "ai_summarize":
          if (!ticketState(key).allowed) {
            return Promise.reject(error("ai", ticketState(key).reason ?? "AI is off for this ticket."));
          }
          return summaryResult(key, requestId);
        case "ai_tidy_tones": {
          const tones: TidyTone[] = settings.likeMe
            ? ["likeMe", "friendly", "formal", "brief"]
            : ["friendly", "formal", "brief"];
          return delay(150).then(() => tones);
        }
        case "ai_tidy": {
          const tone = (payload.tone as TidyTone) ?? "friendly";
          const text = tidyText(tone);
          return runStream(requestId, text, (): TidyUpResult => ({
            text,
            tone,
            cached: false,
            sent: sentPreview(key, "tidy"),
          }));
        }
        case "ai_similar": {
          const extra = typeof payload.extraContext === "string" ? payload.extraContext : "";
          const result: SimilarTicketsResult = {
            matches: [
              {
                key: "HAL-317",
                summary: options.worst
                  ? "Pallet scanner sync rejects every batch from the Leeds, Wakefield, Doncaster and Hull depots after the firmware upgrade because depot_code has a trailing space, and manual counts are needed every night until the fix is deployed"
                  : "Scanner sync rejects batches with a trailing space",
                spaceKey: "HAL",
                spaceColour: "#e4572e",
                strength: "strong",
                quote:
                  "Sync rejects the batch when depot_code has a trailing space. Trimmed it in config, see runbook step 4.",
                highlights: ["depot_code has a trailing space"],
                commentId: "c-317",
                commentAuthor: "Priya Nandan",
                commentCreated: Date.now() - 86_400_000 * 280,
                ticketUrl: "https://halden.atlassian.net/browse/HAL-317",
                commentUrl: "https://halden.atlassian.net/browse/HAL-317?focusedCommentId=c-317",
              },
              {
                key: "BRT-988",
                summary: options.worst
                  ? "Store IDs with leading or trailing whitespace fail to import from supplier spreadsheets, which blocks the nightly stock sync and leaves the website showing yesterday's availability"
                  : "Store IDs with whitespace fail to import",
                spaceKey: "BRT",
                spaceColour: "#2e7dbd",
                strength: "related",
                quote: "Same whitespace problem on store IDs. The importer strips them now.",
                highlights: ["whitespace problem on store IDs"],
                commentId: "c-988",
                commentAuthor: "Sam Okafor",
                commentCreated: Date.now() - 86_400_000 * 180,
                ticketUrl: "https://halden.atlassian.net/browse/BRT-988",
                commentUrl: "https://halden.atlassian.net/browse/BRT-988?focusedCommentId=c-988",
              },
            ],
            ticketsScanned: 41,
            commentsScanned: 212,
            cached: false,
            generatedAt: Date.now(),
            sent: sentPreview(key, "similar", extra),
          };
          return delay(900).then(() => copy(result));
        }
        case "ai_timesheet_suggestions": {
          if (!settings.timesheetEnabled) {
            return Promise.reject(
              error("ai", "Timesheet suggestions are turned off in Settings › AI."),
            );
          }
          const auto = payload.auto === true;
          if (auto && settings.runMode !== "automatic") {
            return Promise.reject(error("ai", "Automatic AI is off in Settings › AI."));
          }
          if (auto && !settings.autoTimesheet) {
            return Promise.reject(
              error("ai", "Automatic timesheet suggestions are off in Settings › AI."),
            );
          }
          const input = payload.input as TimesheetSuggestionsInput | undefined;
          const tickets = input?.recentTickets ?? [];
          const templates: Record<string, { durationSeconds: number; description: string }> = {
            "HAL-482": {
              durationSeconds: 3900,
              description: "Traced Leeds sync failures to a trailing space in the depot code",
            },
            "HAL-479": {
              durationSeconds: 3650,
              description: "Retested the driver app route cache on depot tablets",
            },
            "HAL-100": {
              durationSeconds: 2700,
              description: "Reviewed scanner sync logs from the Leeds depot",
            },
            "INT-12": {
              durationSeconds: 1800,
              description: "Daily standup with the support team",
            },
            "BRT-1039": {
              durationSeconds: 3600,
              description: "Fixed invoice footer overlap and checked page totals",
            },
            "OKA-74": {
              durationSeconds: 2700,
              description: "Adjusted webhook retry backoff and queue timing",
            },
            "MFC-214": {
              durationSeconds: 3300,
              description: "Checked gift card refund balance and retry flow",
            },
            "BRT-1043": {
              durationSeconds: 3120,
              description: "Mapped missing allergen fields in recipe import",
            },
            "INT-9": {
              durationSeconds: 1500,
              description: "Sorted expense receipts for the week",
            },
          };
          const extra = [
            {
              key: "BRT-1039",
              summary: "Invoice PDF footer",
              durationSeconds: 3600,
              description: "Fixed invoice footer overlap and checked page totals",
            },
            {
              key: "INT-12",
              summary: "Daily standup",
              durationSeconds: 1800,
              description: "Daily standup with the support team",
            },
            {
              key: "OKA-74",
              summary: "Webhook retry backoff",
              durationSeconds: 2700,
              description: "Adjusted webhook retry backoff and queue timing",
            },
            {
              key: "MFC-214",
              summary: "Gift card refund balance",
              durationSeconds: 3300,
              description: "Checked gift card refund balance and retry flow",
            },
            {
              key: "BRT-1043",
              summary: "Recipe import drops allergen fields",
              durationSeconds: 3120,
              description: "Mapped missing allergen fields in recipe import",
            },
            {
              key: "HAL-479",
              summary: "Driver app route cache",
              durationSeconds: 3000,
              description: "Retested the driver route cache at the Leeds depot",
            },
            {
              key: "INT-9",
              summary: "Expenses",
              durationSeconds: 1500,
              description: "Sorted expense receipts for the week",
            },
          ];
          const count = options.worst ? 8 : 4;
          const cards = Array.from({ length: count }, (_, index) => {
            const ticket = tickets[index];
            const fallback = extra[index % extra.length] ?? {
              key: "HAL-482",
              summary: "Pallet scanner sync failing",
              durationSeconds: 3900,
              description: "Traced Leeds sync failures to a trailing space in the depot code",
            };
            const key = ticket?.key ?? (index === 0 ? "HAL-482" : fallback.key);
            const template = templates[key];
            return {
              ticketKey: key,
              ticketSummary:
                ticket?.summary ?? (index === 0 ? "Pallet scanner sync failing" : fallback.summary),
              durationSeconds:
                template?.durationSeconds ??
                (index === 0 ? 3900 : fallback.durationSeconds),
              description:
                template?.description ??
                (index === 0
                  ? "Traced Leeds sync failures to a trailing space in the depot code"
                  : fallback.description),
            };
          });
          const result: TimesheetSuggestionsResult = {
            cards,
            cached: false,
            generatedAt: Date.now(),
            sent: `Suggest timesheet entries for ${input?.day ?? "today"} from the activity and recent tickets below.`,
          };
          return delay(700).then(() => copy(result));
        }
        default:
          return undefined;
      }
    },
  };
}
