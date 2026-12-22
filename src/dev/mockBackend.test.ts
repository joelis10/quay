import { afterEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import { commands, events } from "../bindings";
import { installMockBackend } from "./mockBackend";

afterEach(() => {
  vi.useRealTimers();
  clearMocks();
  window.localStorage.clear();
  window.history.replaceState({}, "", "/");
});

describe("mockBackend", () => {
  it("answers every command with fictional data and persists ui state", async () => {
    installMockBackend();
    expect(await commands.appInfo()).toMatchObject({ status: "ok" });
    const initial = await commands.connection();
    expect(initial.status).toBe("ok");
    if (initial.status === "ok") {
      expect(initial.data?.site).toBe("https://halden.atlassian.net/");
    }
    const spaces = await commands.spaces();
    expect(spaces.status).toBe("ok");
    if (spaces.status === "ok") {
      expect(spaces.data.map((s) => s.space.key)).toEqual(["HAL", "BRT", "OKA", "MFC", "INT"]);
      expect(spaces.data.map((s) => s.count)).toEqual([3, 7, 0, 2, null]);
    }
    const dashboards = await commands.dashboards();
    expect(dashboards.status).toBe("ok");
    if (dashboards.status === "ok") {
      expect(dashboards.data[0]?.id).toBe("support");
      expect(dashboards.data[0]?.panels.map((p) => p.title)).toEqual([
        "Client replied",
        "Today in Tempo",
        "New and unassigned",
        "Waiting on client for 3+ days",
        "Notes",
      ]);
    }
    const status = await commands.syncStatus();
    expect(status).toMatchObject({ status: "ok", data: { phase: "idle" } });
    const logos = await commands.spaceLogos();
    expect(logos.status).toBe("ok");
    if (logos.status === "ok") {
      expect(logos.data.map((logo) => logo.key)).toEqual(["HAL", "BRT", "OKA", "MFC"]);
      for (const logo of logos.data) expect(logo.dataUrl).toMatch(/^data:image\/svg\+xml/);
    }
    expect(await commands.syncNow()).toEqual({ status: "ok", data: null });

    expect(await commands.uiState("sidebar")).toEqual({ status: "ok", data: null });
    await commands.setUiState("sidebar", JSON.stringify({ hidden: ["space:INT"] }));
    expect(await commands.uiState("sidebar")).toEqual({
      status: "ok",
      data: JSON.stringify({ hidden: ["space:INT"] }),
    });

    const seen = vi.fn();
    const un = await events.cacheChanged.listen(seen);
    await events.cacheChanged.emit({ keys: ["space:HAL"], queries: [], spaces: true });
    expect(seen).toHaveBeenCalledTimes(1);
    un();
  });

  it("shows Space colour sources and applies and resets overrides", async () => {
    installMockBackend();
    const initial = await commands.spaces();
    if (initial.status !== "ok") throw new Error("spaces failed");
    const byKey = new Map(initial.data.map((summary) => [summary.space.key, summary]));
    expect(byKey.get("HAL")).toMatchObject({ colour: "#e4572e", source: "logo" });
    expect(byKey.get("MFC")).toMatchObject({ colour: "#b23a6f", source: "custom" });
    expect(byKey.get("INT")).toMatchObject({ colour: "#6b7480", source: "automatic" });
    expect(byKey.get("INT")?.space.avatarUrl).toBeNull();

    expect(await commands.setSpaceColour("HAL", "#123456")).toEqual({ status: "ok", data: null });
    const overridden = await commands.spaces();
    if (overridden.status !== "ok") throw new Error("spaces failed");
    expect(overridden.data.find((summary) => summary.space.key === "HAL")).toMatchObject({
      colour: "#123456",
      source: "custom",
    });

    expect(await commands.resetSpaceColour("HAL")).toEqual({ status: "ok", data: null });
    const reset = await commands.spaces();
    if (reset.status !== "ok") throw new Error("spaces failed");
    expect(reset.data.find((summary) => summary.space.key === "HAL")).toMatchObject({
      colour: "#e4572e",
      source: "logo",
    });
    expect(await commands.resetSpaceColour("MFC")).toEqual({ status: "ok", data: null });
    const mfc = (await commands.spaces());
    if (mfc.status !== "ok") throw new Error("spaces failed");
    expect(mfc.data.find((summary) => summary.space.key === "MFC")?.source).toBe("automatic");
    expect(await commands.setSpaceColour("HAL", "nope")).toMatchObject({
      status: "error",
      error: { kind: "invalid" },
    });
  });

  it("rejects a bad token after the connect delay", async () => {
    window.history.replaceState({}, "", "/?connect=1");
    installMockBackend();
    expect(await commands.connection()).toEqual({ status: "ok", data: null });
    const bad = await commands.connectJira("halden.atlassian.net", "sam@halden.example", "bad");
    expect(bad).toMatchObject({ status: "error", error: { kind: "auth" } });
    const ok = await commands.connectJira("halden.atlassian.net", "sam@halden.example", "good");
    expect(ok.status).toBe("ok");
    const after = await commands.disconnectJira();
    expect(after).toEqual({ status: "ok", data: null });
    expect(await commands.connection()).toEqual({ status: "ok", data: null });
  });

  it("returns worst-case content under ?content=worst", async () => {
    window.history.replaceState({}, "", "/?content=worst");
    installMockBackend();
    const spaces = await commands.spaces();
    if (spaces.status === "ok") {
      const brightwell = spaces.data.find((s) => s.space.key === "BRT");
      expect(brightwell?.space.name.length).toBe(56);
      expect(brightwell?.count).toBe(1284);
      expect(spaces.data).toHaveLength(40);
      expect(
        spaces.data.filter((s) => s.space.name.startsWith("(Inactive) ")),
      ).toHaveLength(12);
      expect(new Set(spaces.data.map((s) => s.space.key)).size).toBe(40);
    }
    const dash = await commands.dashboards();
    if (dash.status !== "ok") throw new Error("no dashboard");
    const panels = dash.data[0]?.panels ?? [];
    const filterFor = (title: string) => {
      const panel = panels.find((p) => p.title === title);
      if (!panel || panel.kind.type !== "tickets") throw new Error("missing panel " + title);
      return panel.kind.filter;
    };
    const jql = await commands.panelJql(filterFor("Client replied"));
    expect(jql.status).toBe("ok");

    const client = await commands.panelRows(filterFor("Client replied"), 50);
    if (client.status !== "ok") throw new Error("no rows");
    expect(client.data.rows).toHaveLength(8);
    const urgent = client.data.rows.filter((r) => r.prioritised);
    expect(urgent).toHaveLength(2);
    expect(urgent.every((r) => r.summary.startsWith("URGENT"))).toBe(true);
    expect(client.data.rows[0]?.summary.length).toBe(250);
    expect(client.data.rows[1]?.summary.length).toBe(90);
    expect(client.data.rows[1]?.summary.includes(" ")).toBe(false);
    expect(client.data.rows.some((r) => r.lastReply?.author.displayName.length === 45)).toBe(true);
    expect(client.data.rows.some((r) => r.status.name === "Waiting for third-party vendor response")).toBe(true);

    const waiting = await commands.panelRows(filterFor("Waiting on client for 3+ days"), 50);
    if (waiting.status !== "ok") throw new Error("no waiting rows");
    expect(waiting.data.rows).toEqual([]);
    expect(waiting.data.total).toBe(0);
  });

  it("gives today's worst case 14 short overlapping entries totalling 11h 05m", async () => {
    window.history.replaceState({}, "", "/?content=worst");
    installMockBackend();
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const result = await commands.tempoWeek(today);
    if (result.status !== "ok") throw new Error("no week");
    const todayDay = result.data.days.find((day) => day.date === today);
    if (!todayDay) throw new Error("missing today");
    expect(todayDay.entries).toHaveLength(14);
    expect(todayDay.loggedSeconds).toBe(39900);
    expect(todayDay.entries.every((entry) => entry.durationSeconds < 3600)).toBe(true);
    expect(todayDay.entries.every((entry) => (entry.issueSummary ?? "").length >= 200)).toBe(true);
    for (let index = 1; index < todayDay.entries.length; index += 1) {
      const previous = todayDay.entries[index - 1];
      const current = todayDay.entries[index];
      if (!previous || !current) throw new Error("missing entry");
      expect(current.started).toBeLessThan(previous.started + previous.durationSeconds * 1000);
    }
  });


  it("serves seeded notifications, saves settings and tracks read state", async () => {
    installMockBackend();
    const counts = await commands.notificationCounts();
    expect(counts).toEqual({ status: "ok", data: { unread: 3, mutedToday: 14 } });
    const list = await commands.listNotifications(100);
    if (list.status !== "ok") throw new Error("list failed");
    expect(list.data).toHaveLength(3);
    expect(list.data[0]?.ticketKey).toBe("HAL-482");
    expect(list.data[0]?.actorName).toBe("Mark Ellis");
    expect(list.data.every((record) => record.delivered)).toBe(true);

    const settings = await commands.notificationSettings();
    if (settings.status !== "ok") throw new Error("settings failed");
    expect(settings.data.masterEnabled).toBe(true);
    expect(settings.data.matrix.clientReplied.assigned).toBe(true);
    const saved = await commands.saveNotificationSettings({
      ...settings.data,
      masterEnabled: false,
    });
    expect(saved).toMatchObject({ status: "ok", data: { masterEnabled: false } });

    expect(await commands.notificationPermission(false)).toEqual({
      status: "ok",
      data: "authorized",
    });
    expect(await commands.sendTestNotification(true)).toEqual({
      status: "ok",
      data: { sent: true, permission: "authorized", error: null },
    });

    const firstId = list.data[0]?.id ?? 0;
    expect(await commands.markNotificationRead(firstId)).toEqual({ status: "ok", data: null });
    expect(await commands.notificationCounts()).toEqual({
      status: "ok",
      data: { unread: 2, mutedToday: 14 },
    });
    expect(await commands.markAllNotificationsRead()).toEqual({ status: "ok", data: null });
    expect(await commands.notificationCounts()).toEqual({
      status: "ok",
      data: { unread: 0, mutedToday: 14 },
    });
  });

  it("previews denied permission and worst-case notification lists", async () => {
    window.history.replaceState({}, "", "/?content=worst");
    installMockBackend();
    const counts = await commands.notificationCounts();
    if (counts.status !== "ok") throw new Error("counts failed");
    expect(counts.data.unread).toBeGreaterThan(99);
    const list = await commands.listNotifications(100);
    if (list.status !== "ok") throw new Error("list failed");
    expect(list.data.length).toBeGreaterThan(3);
    expect(list.data[0]?.actorName).toBe("Maximiliana Featherstonehaugh-Worthington");

    clearMocks();
    window.history.replaceState({}, "", "/?notif=denied");
    installMockBackend();
    expect(await commands.notificationPermission(false)).toEqual({
      status: "ok",
      data: "denied",
    });
    expect(await commands.sendTestNotification(false)).toEqual({
      status: "ok",
      data: { sent: false, permission: "denied", error: null },
    });
  });

  it("starts disconnected with ?tempo=off", async () => {
    window.history.replaceState({}, "", "/?tempo=off");
    installMockBackend();
    expect(await commands.tempoConnection()).toEqual({ status: "ok", data: null });
  });

  it("serves Tempo week data, saves the target, connects and disconnects", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 18, 10, 0, 0));
    window.history.replaceState({}, "", "/");
    installMockBackend();
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const initial = await commands.tempoConnection();
    expect(initial).toMatchObject({ status: "ok", data: { baseUrl: "https://api.tempo.io/4" } });

    const weekResult = await commands.tempoWeek(today);
    if (weekResult.status !== "ok") throw new Error("no week");
    expect(weekResult.data.days).toHaveLength(7);
    const todayDay = weekResult.data.days.find((day) => day.date === today);
    if (!todayDay) throw new Error("missing today");
    expect(todayDay.entries).toHaveLength(5);
    expect(todayDay.loggedSeconds).toBe(20700);
    expect(todayDay.targetSeconds).toBe(27000);
    expect(weekResult.data.targetSeconds).toBe(135000);
    expect(todayDay.entries.reduce((sum, entry) => sum + entry.durationSeconds, 0)).toBe(20700);

    expect(await commands.tempoDailyTarget()).toEqual({ status: "ok", data: 27000 });
    expect(await commands.setTempoDailyTarget(18000)).toEqual({ status: "ok", data: null });
    expect(await commands.tempoDailyTarget()).toEqual({ status: "ok", data: 18000 });
    const updated = await commands.tempoWeek(today);
    if (updated.status !== "ok") throw new Error("no updated week");
    expect(updated.data.targetSeconds).toBe(90000);
    expect(updated.data.days.find((day) => day.date === today)?.targetSeconds).toBe(18000);

    const seen = vi.fn();
    const un = await events.cacheChanged.listen(seen);
    expect(await commands.disconnectTempo()).toEqual({ status: "ok", data: null });
    expect(await commands.tempoConnection()).toEqual({ status: "ok", data: null });

    const bad = await commands.connectTempo("wrong-token");
    expect(bad).toEqual({
      status: "error",
      error: { kind: "auth", message: "Tempo rejected that token" },
    });

    const ok = await commands.connectTempo("mock-tempo-token");
    expect(ok).toMatchObject({ status: "ok", data: { baseUrl: "https://api.tempo.io/4" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: { keys: [], queries: [], spaces: false, worklogs: true },
      }),
    );
    un();
  });

  it("serves the approvers picker variant and applies and undoes a quick action on Approvers", async () => {
    window.history.replaceState({}, "", "/?approvers=picker");
    installMockBackend();
    const before = await commands.ticket("HAL-100");
    if (before.status !== "ok" || !before.data) throw new Error("ticket failed");
    expect(before.data.issue.approvers.map((person) => person.displayName)).toEqual([
      "Priya Nandakumar",
    ]);
    const fields = await commands.ticketFields("HAL-100");
    if (fields.status !== "ok") throw new Error("ticket fields failed");
    expect(fields.data.approversFieldKey).toBe("customfield_11300");
    expect(fields.data.hasApproversField).toBe(true);
    expect(fields.data.fields.some((field) => field.key === "customfield_10050")).toBe(false);
    expect(fields.data.fields.some((field) => field.key === "customfield_10061")).toBe(false);
    expect(
      fields.data.fields.find((field) => field.key === "customfield_11300")?.operations,
    ).toEqual(["set", "add", "remove"]);
    expect(fields.data.fields.find((field) => field.key === "customfield_10500")?.name).toBe(
      "Request participants",
    );

    const userFields = await commands.quickActionUserFields();
    if (userFields.status !== "ok") throw new Error("user fields failed");
    expect(userFields.data.map((field) => field.id)).toEqual([
      "customfield_11300",
      "customfield_10051",
      "customfield_10500",
    ]);

    const saved = await commands.saveQuickActions({
      version: 2,
      presets: [
        {
          id: "approve",
          name: "Approve",
          changes: [
            {
              kind: "userField",
              field: "Approvers",
              value: {
                kind: "person",
                accountId: "5b10a2844c20165700ede23q",
                displayName: "Aisha Khan",
              },
            },
          ],
          showIn: { send: false, pots: true, actions: true },
          spaces: { all: true, keys: [] },
        },
      ],
    });
    expect(saved.status).toBe("ok");

    const run = await commands.runQuickAction("HAL-100", "approve", {
      comment: null,
      replyType: null,
      fromSend: false,
      asks: {},
      fields: {},
      skipMissingFields: false,
    });
    if (run.status !== "ok") throw new Error("run failed");
    expect(run.data.failed).toBeNull();
    expect(run.data.ticket?.issue.approvers.map((person) => person.displayName)).toEqual([
      "Aisha Khan",
    ]);
    const token = run.data.undoToken ?? "";
    const undo = await commands.undoQuickAction("HAL-100", token);
    if (undo.status !== "ok") throw new Error("undo failed");
    expect(undo.data.ticket?.issue.approvers.map((person) => person.displayName)).toEqual([
      "Priya Nandakumar",
    ]);
    expect(undo.data.restored).toContain("fields");
  });

  it("serves quick action lookups, plans, runs without a comment and undoes from the mock", async () => {
    installMockBackend();
    const presets = await commands.quickActions();
    expect(presets.status).toBe("ok");
    if (presets.status === "ok") {
      expect(presets.data.version).toBe(2);
      expect(presets.data.presets.map((preset) => preset.id)).toEqual([
        "send-and-wait",
        "ill-take-it",
        "send-and-resolve",
      ]);
      expect(presets.data.presets.every((preset) => preset.showIn.actions === true)).toBe(true);
    }

    const allStatuses = await commands.quickActionStatuses([]);
    if (allStatuses.status !== "ok") throw new Error("no statuses");
    expect(allStatuses.data.map((status) => status.name)).toContain("Waiting for customer");
    expect(allStatuses.data.map((status) => status.name)).toContain("In QA");
    const okapiStatuses = await commands.quickActionStatuses(["OKA"]);
    if (okapiStatuses.status !== "ok") throw new Error("no okapi statuses");
    expect(okapiStatuses.data.map((status) => status.name)).not.toContain("In QA");

    const people = await commands.quickActionPeople("pri", []);
    if (people.status !== "ok") throw new Error("no people");
    expect(people.data).toHaveLength(1);
    expect(people.data[0]?.displayName).toBe("Priya Nandakumar");
    expect(people.data[0]?.kind).toBe("atlassian");

    const priorities = await commands.quickActionPriorities();
    const resolutions = await commands.quickActionResolutions();
    const userFields = await commands.quickActionUserFields();
    if (priorities.status !== "ok" || resolutions.status !== "ok" || userFields.status !== "ok") {
      throw new Error("lookups failed");
    }
    expect(priorities.data.map((priority) => priority.name)).toContain("Highest");
    expect(resolutions.data.map((resolution) => resolution.name)).toContain("Done");
    expect(userFields.data.map((field) => field.name)).toEqual([
      "Approvers",
      "Reviewer",
      "Request participants",
    ]);

    const plan = await commands.planQuickAction("HAL-482", "ill-take-it");
    if (plan.status !== "ok") throw new Error("plan failed");
    expect(plan.data.blockedReason).toBeNull();
    expect(plan.data.steps.map((step) => step.outcome.kind)).toEqual(["skip", "apply"]);

    const run = await commands.runQuickAction("HAL-482", "ill-take-it", {
      comment: null,
      replyType: null,
      fromSend: false,
      asks: {},
      fields: {},
      skipMissingFields: false,
    });
    if (run.status !== "ok") throw new Error("run failed");
    expect(run.data.comment).toBeNull();
    expect(run.data.failed).toBeNull();
    expect(run.data.ticket?.issue.status.name).toBe("In progress");
    expect(run.data.undoToken).toBeTruthy();
    const token = run.data.undoToken ?? "";
    const undo = await commands.undoQuickAction("HAL-482", token);
    if (undo.status !== "ok") throw new Error("undo failed");
    expect(undo.data.ticket?.issue.status.name).toBe("Waiting for support");
    expect(undo.data.restored).toContain("status");

    const adf = {
      type: "doc",
      version: 1,
      content: [{
        type: "paragraph",
        content: [
          { type: "text", text: "Hello", marks: [{ type: "strong" }] },
          { type: "text", text: " " },
          { type: "emoji", attrs: { shortName: ":smile:", id: "1f604", text: "😄" } },
        ],
      }],
    };
    const sent = await commands.runQuickAction("HAL-482", "send-and-wait", {
      comment: null,
      commentAdf: JSON.stringify(adf),
      replyType: "replyToCustomer",
      fromSend: true,
      asks: {},
      fields: {},
      skipMissingFields: false,
    });
    if (sent.status !== "ok") throw new Error("send failed");
    expect(sent.data.comment?.added).toBe(true);
    const comments = sent.data.ticket?.comments ?? [];
    const last = comments[comments.length - 1];
    expect(JSON.parse(last?.bodyAdf ?? "")).toEqual(adf);
    expect(last?.bodyText).toContain("Hello 😄");
  });

  it("serves the Epic's child tickets and none for a normal ticket", async () => {
    installMockBackend();
    const children = await commands.ticketChildren("HAL-105");
    expect(children.status).toBe("ok");
    if (children.status === "ok") {
      expect(children.data.total).toBe(5);
      expect(children.data.rows).toHaveLength(5);
      expect(children.data.rows.filter((row) => row.status.category === "done")).toHaveLength(2);
    }
    const ticket = await commands.ticket("HAL-105");
    expect(ticket.status).toBe("ok");
    if (ticket.status === "ok") {
      expect(ticket.data?.issue.issueType).toEqual({ name: "Epic", hierarchyLevel: 1 });
    }
    const none = await commands.ticketChildren("HAL-100");
    expect(none).toEqual({ status: "ok", data: { rows: [], total: 0, done: 0 } });
  });
});

describe("mockBackend dashboards", () => {
  it("stores dashboard icons and keeps saved dashboards across reloads", async () => {
    installMockBackend();
    const first = await commands.dashboards();
    if (first.status !== "ok") throw new Error("dashboards failed");
    expect(first.data[0]?.icon).toBe("grid");
    const starter = first.data[0];
    if (!starter) throw new Error("missing starter dashboard");
    await commands.saveDashboards([{ ...starter, id: "support", name: "Skipped", icon: "rocket" }]);
    expect(window.localStorage.getItem("quay.mock.dashboards")).toContain('"rocket"');
    clearMocks();
    installMockBackend();
    const again = await commands.dashboards();
    if (again.status !== "ok") throw new Error("dashboards failed");
    expect(again.data).toHaveLength(1);
    expect(again.data[0]?.name).toBe("Skipped");
    expect(again.data[0]?.icon).toBe("rocket");
  });
});

describe("mockBackend jump search", () => {
  it("returns ranked tickets before Spaces with Halden title matches", async () => {
    installMockBackend();
    const result = await commands.searchJump("hal", 8, 4, null);
    if (result.status !== "ok") throw new Error("search failed");
    expect(result.data.tickets).toHaveLength(8);
    expect(result.data.tickets.some((ticket) => ticket.key.startsWith("HAL-"))).toBe(true);
    expect(result.data.tickets.some((ticket) => ticket.summary.includes("Halden"))).toBe(true);
    const firstTitleMatch = result.data.tickets.findIndex((ticket) => !ticket.key.startsWith("HAL-"));
    expect(firstTitleMatch).toBeGreaterThan(0);
    expect(result.data.spaces).toEqual([
      { key: "HAL", name: "Halden Logistics", colour: "#e4572e" },
    ]);
  });
});

describe("mockBackend seen index and remote jump search", () => {
  it("includes dashboard panel tickets locally, such as MFC-107 for okapi", async () => {
    installMockBackend();
    const result = await commands.searchJump("okapi", 8, 4, null);
    if (result.status !== "ok") throw new Error("search failed");
    const panel = result.data.tickets.find((ticket) => ticket.key === "MFC-107");
    expect(panel?.summary).toContain("Okapi Studio invoice template");
    expect(result.data.spaces.map((space) => space.key)).toContain("OKA");
  });

  it("records a list-only ticket after viewing the Space list and finds it by key and title", async () => {
    installMockBackend();
    const before = await commands.searchJump("borrowdale", 8, 4, null);
    if (before.status !== "ok") throw new Error("search failed");
    expect(before.data.tickets).toEqual([]);

    const page = await commands.spaceTickets(
      "HAL",
      { statusCategories: [], statuses: [], assignee: "anyone", issueTypes: [], text: null },
      { field: "updated", direction: "desc" },
      "100",
      50,
    );
    if (page.status !== "ok") throw new Error("space list failed");
    const listOnly = page.data.rows.find((row) => row.key === "HAL-120");
    expect(listOnly?.summary).toContain("Borrowdale");

    const byKey = await commands.searchJump("hal-120", 8, 4, "HAL");
    if (byKey.status !== "ok") throw new Error("search failed");
    expect(byKey.data.tickets.map((ticket) => ticket.key)).toEqual(["HAL-120"]);
    const byTitle = await commands.searchJump("borrowdale", 8, 4, null);
    if (byTitle.status !== "ok") throw new Error("search failed");
    expect(byTitle.data.tickets.map((ticket) => ticket.key)).toEqual(["HAL-120"]);
  });

  it("finds a never-seen ticket through remote search and records it", async () => {
    window.history.replaceState({}, "", "/?slow=1");
    installMockBackend();
    const localBefore = await commands.searchJump("borrowdale", 8, 4, null);
    if (localBefore.status !== "ok") throw new Error("search failed");
    expect(localBefore.data.tickets).toEqual([]);

    const remote = await commands.searchJumpRemote("hal-120");
    if (remote.status !== "ok") throw new Error("remote search failed");
    expect(remote.data.map((ticket) => ticket.key)).toEqual(["HAL-120"]);
    expect(remote.data[0]?.summary).toContain("Borrowdale");
    const unknown = await commands.searchJumpRemote("XHF-1569");
    expect(unknown).toEqual({ status: "ok", data: [] });
    const title = await commands.searchJumpRemote("quarterly");
    if (title.status !== "ok") throw new Error("remote search failed");
    expect(title.data.length).toBeGreaterThan(0);
    expect(title.data.length).toBeLessThanOrEqual(8);

    const localAfter = await commands.searchJump("hal-120", 8, 4, null);
    if (localAfter.status !== "ok") throw new Error("search failed");
    expect(localAfter.data.tickets.map((ticket) => ticket.key)).toEqual(["HAL-120"]);
  });
});
