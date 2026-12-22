import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { commands, events, type ActivityContext, type Connection, type Dashboard } from "./bindings";
import { ConnectScreen } from "./connect/ConnectScreen";
import { DashboardView } from "./dashboard/DashboardView";
import { DashboardHeader } from "./dashboard/DashboardHeader";
import { normaliseDashboardIcon, type DashboardIconId } from "./dashboard/icons";
import { FilterEditor } from "./dashboard/FilterEditor";
import { commandErrorText } from "./dashboard/errors";
import { createPanel, type NewPanelType } from "./dashboard/panelTemplates";
import {
  adoptImportedDashboard,
  createEmptyDashboard,
  duplicateDashboard,
  reorderDashboards,
} from "./dashboard/dashboardList";
import { useConnection, useDashboards, useSpaces, useUiState } from "./data/hooks";
import { useSpaceLogos } from "./ui/spaceLogos";
import { SettingsView } from "./settings/SettingsView";
import { requestSettingsFocus } from "./settings/focus";
import { SpaceView } from "./space/SpaceView";
import { PotsHost } from "./actions/PotsHost";
import {
  SETTINGS_DEFAULT_SECTION,
  isSettingsLocation,
  settingsDestinationLabel,
  settingsId,
  settingsSection,
} from "./settings/sections";
import { AppShell, PageHeader } from "./shell/AppShell";
import { QuitShortcut } from "./shell/QuitShortcut";
import { NotificationTools } from "./shell/NotificationCenter";
import {
  applySidebarAction,
  buildSections,
  emptyOverlay,
  type SidebarOverlay,
} from "./shell/liveSidebar";
import { SyncButton } from "./shell/SyncButton";
import { ToastHost, useToast } from "./shell/Toast";
import { TicketView } from "./ticket/TicketView";
import { hasFileTransfer } from "./ticket/editor/fileTransfer";
import { TimesheetView } from "./timesheet/TimesheetView";
import { callCommand } from "./timesheet/commands";
import { TrayPopover } from "./tray/TrayPopover";
import { useNavigation } from "./shell/useNavigation";
import { PageTransition } from "./ui/PageTransition";
import { useAppliedAccent, useAppliedSidebarTint, useAppliedTheme } from "./shell/useAppearance";
import { useAppliedTitleBar } from "./shell/useTitleBar";
import type { DashboardSidebarAction, SidebarAction, SidebarSection } from "./shell/sidebarModel";
import { dayFor, formatDuration } from "./tempo/format";
import { useTempoWeek } from "./tempo/useTempoWeek";
import "./styles/connect.css";

function titleFor(sections: SidebarSection[], activeId: string): string {
  if (isSettingsLocation(activeId)) return "Settings";
  if (activeId.startsWith("ticket:")) return activeId.slice("ticket:".length);
  for (const section of sections) {
    const item = section.items.find((i) => i.id === activeId);
    if (item) return item.label;
  }
  return "";
}

function destinationFor(sections: SidebarSection[], id: string): string {
  return settingsDestinationLabel(id) ?? titleFor(sections, id);
}

function withoutKey<T>(map: Record<string, T>, key: string): Record<string, T> {
  if (!(key in map)) return map;
  const entries = Object.entries(map).filter(([item]) => item !== key);
  return Object.fromEntries(entries) as Record<string, T>;
}

function cloneDashboard(dashboard: Dashboard): Dashboard {
  return JSON.parse(JSON.stringify(dashboard)) as Dashboard;
}

function Shell({
  connection,
  onReconnect,
  onDisconnected,
}: {
  connection: Connection;
  onReconnect: () => void;
  onDisconnected: () => void;
}) {
  const toast = useToast();
  const dashboards = useDashboards();
  const spaces = useSpaces();
  const tempo = useTempoWeek();
  // Keep the shared Space logo cache and its CacheChanged listener alive for
  // the whole connected session; individual SpaceLogo tiles share it.
  useSpaceLogos();
  const [overlay, setOverlay] = useUiState<SidebarOverlay>("sidebar", emptyOverlay);
  const [activeId, setActiveId, activeReady] = useUiState<string>("activeItem", "dash:support");
  const [collapsed, setCollapsed] = useUiState<boolean>("sidebarCollapsed", false);
  const [showSpaceLogos] = useUiState<boolean>("sidebarSpaceLogos", true);
  const [drafts, setDrafts] = useState<Record<string, Dashboard>>({});
  const [ticketSummary, setTicketSummary] = useState<{ key: string; summary: string } | null>(
    null,
  );
  const contextSeq = useRef(0);
  const contextChain = useRef<Promise<unknown>>(Promise.resolve());
  const [savingId, setSavingId] = useState<string | null>(null);
  const [saveErrors, setSaveErrors] = useState<Record<string, string>>({});
  const [newFilterPanel, setNewFilterPanel] = useState<{
    dashboardId: string;
    panelId: string;
  } | null>(null);
  const [focusDashboardName, setFocusDashboardName] = useState<string | null>(null);
  const dashboardsRef = useRef<Dashboard[]>([]);
  const aliveRef = useRef(true);

  useEffect(() => {
    dashboardsRef.current = dashboards.data ?? [];
  }, [dashboards.data]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const exists = useCallback(
    (id: string) => {
      if (id.startsWith("dash:")) {
        if (dashboards.data === undefined) return true;
        const dashboardId = id.slice("dash:".length);
        return dashboards.data.some((dashboard) => dashboard.id === dashboardId);
      }
      if (id.startsWith("space:")) {
        if (spaces.data === undefined) return true;
        const spaceKey = id.slice("space:".length);
        return spaces.data.some((summary) => summary.space.key === spaceKey);
      }
      if (isSettingsLocation(id)) return settingsSection(id) !== null;
      return id === "timesheet" || id.startsWith("ticket:");
    },
    [dashboards.data, spaces.data],
  );

  const {
    navigate,
    back,
    forward,
    canBack,
    canForward,
    backTarget,
    forwardTarget,
  } = useNavigation({ activeId, setActiveId, ready: activeReady, exists });

  const openItem = (id: string) => {
    navigate(id);
  };

  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | undefined;
    events.notificationClicked
      .listen((event) => {
        if (!live) return;
        if (event.payload.isTest) {
          navigate(settingsId("notifications"));
          toast.show("Test notification clicked");
        } else if (event.payload.ticketKey) {
          navigate(`ticket:${event.payload.ticketKey}`);
        }
      })
      .then((un) => {
        if (live) unlisten = un;
        else un();
      })
      .catch(() => {});
    return () => {
      live = false;
      unlisten?.();
    };
  }, [navigate, toast]);

  const todayTotal =
    tempo.connected === true && tempo.week
      ? formatDuration(dayFor(tempo.week, tempo.today)?.loggedSeconds ?? 0)
      : undefined;

  const sections = useMemo(
    () => buildSections(dashboards.data ?? [], spaces.data ?? [], overlay, todayTotal),
    [dashboards.data, spaces.data, overlay, todayTotal],
  );

  const onAction = (action: SidebarAction) => {
    if (action.type === "hide" && action.id.startsWith("dash:")) {
      const shown = (sections.find((section) => section.id === "dashboards")?.items ?? []).filter(
        (item) => !item.hidden,
      ).length;
      if (shown <= 1) {
        toast.show("Keep at least one dashboard shown");
        return;
      }
    }
    setOverlay((current) => applySidebarAction(current, action, sections));
    if (action.type === "hide") {
      const id = action.id;
      toast.show("Hidden from sidebar", () =>
        setOverlay((current) => applySidebarAction(current, { type: "show", id }, sections)),
      );
    }
  };

  const saveDashboard = (updated: Dashboard) => {
    const current = dashboards.data ?? [];
    const next = current.some((d) => d.id === updated.id)
      ? current.map((d) => (d.id === updated.id ? updated : d))
      : [...current, updated];
    void commands
      .saveDashboards(next)
      .then((r) => {
        if (r.status === "ok") dashboards.reload();
        else toast.show("Couldn't save dashboard");
      })
      .catch(() => toast.show("Couldn't save dashboard"));
  };

  const activeDashboard =
    activeId.startsWith("dash:")
      ? (dashboards.data ?? []).find((d) => `dash:${d.id}` === activeId)
      : undefined;
  const activeDraft = activeDashboard ? drafts[activeDashboard.id] : undefined;
  const dashboardEditing = activeDraft !== undefined;
  const shownDashboard = activeDraft ?? activeDashboard;
  const dashboardDirty = Boolean(
    activeDashboard &&
      activeDraft &&
      JSON.stringify(activeDraft) !== JSON.stringify(activeDashboard),
  );
  const activeSaveError =
    activeDashboard && activeDraft ? (saveErrors[activeDashboard.id] ?? null) : null;

  const changeDraft = (dashboardId: string, next: Dashboard) => {
    setDrafts((previous) => ({ ...previous, [dashboardId]: next }));
    setSaveErrors((previous) => withoutKey(previous, dashboardId));
  };

  const startEdit = (saved: Dashboard) => {
    setSaveErrors((previous) => withoutKey(previous, saved.id));
    setDrafts((previous) =>
      previous[saved.id] ? previous : { ...previous, [saved.id]: cloneDashboard(saved) },
    );
  };

  const cancelEdit = (dashboardId: string) => {
    setDrafts((previous) => withoutKey(previous, dashboardId));
    setSaveErrors((previous) => withoutKey(previous, dashboardId));
    setNewFilterPanel((current) =>
      current && current.dashboardId === dashboardId ? null : current,
    );
  };

  const addPanelFromHeader = (type: NewPanelType) => {
    if (!activeDashboard) return;
    const dashboardId = activeDashboard.id;
    const base = drafts[dashboardId] ?? cloneDashboard(activeDashboard);
    const panel = createPanel(type, base.panels);
    changeDraft(dashboardId, { ...base, panels: [...base.panels, panel] });
    if (type === "tickets") setNewFilterPanel({ dashboardId, panelId: panel.id });
  };

  const doneEditing = async (dashboardId: string) => {
    if (savingId !== null) return;
    const draft = drafts[dashboardId];
    if (!draft) return;
    setSavingId(dashboardId);
    setSaveErrors((previous) => withoutKey(previous, dashboardId));
    const current = dashboards.data ?? [];
    const next = current.some((d) => d.id === dashboardId)
      ? current.map((d) => (d.id === dashboardId ? draft : d))
      : [...current, draft];
    let result: { status: "ok"; data: null } | { status: "error"; error: unknown };
    try {
      result = await commands.saveDashboards(next);
    } catch (reason) {
      result = { status: "error", error: reason };
    }
    if (!aliveRef.current) return;
    setSavingId(null);
    if (result.status === "ok") {
      setDrafts((previous) => withoutKey(previous, dashboardId));
      setNewFilterPanel((currentFilter) =>
        currentFilter && currentFilter.dashboardId === dashboardId ? null : currentFilter,
      );
      dashboards.reload();
      toast.show("Layout saved");
    } else {
      setSaveErrors((previous) => ({
        ...previous,
        [dashboardId]: commandErrorText(result.error),
      }));
    }
  };

  const saveDashboardsList = async (next: Dashboard[]): Promise<boolean> => {
    let result: { status: "ok"; data: null } | { status: "error"; error: unknown };
    try {
      result = await commands.saveDashboards(next);
    } catch (reason) {
      result = { status: "error", error: reason };
    }
    if (!aliveRef.current) return false;
    if (result.status === "ok") {
      dashboards.reload();
      return true;
    }
    toast.show(`Couldn't save dashboard: ${commandErrorText(result.error)}`);
    return false;
  };

  const clearDashboardOverlay = () => {
    setOverlay((previous) => {
      const order = Object.fromEntries(
        Object.entries(previous.order ?? {}).filter(([key]) => key !== "dashboards"),
      );
      const labels = Object.fromEntries(
        Object.entries(previous.labels ?? {}).filter(([key]) => !key.startsWith("dash:")),
      );
      const orderChanged = Object.keys(order).length !== Object.keys(previous.order ?? {}).length;
      const labelsChanged = Object.keys(labels).length !== Object.keys(previous.labels ?? {}).length;
      if (!orderChanged && !labelsChanged) return previous;
      return { order, hidden: previous.hidden ?? [], labels };
    });
  };

  const createDashboard = async () => {
    const current = dashboards.data ?? [];
    const dashboard = createEmptyDashboard(current);
    clearDashboardOverlay();
    if (!(await saveDashboardsList([...current, dashboard]))) return;
    setDrafts((previous) => ({ ...previous, [dashboard.id]: cloneDashboard(dashboard) }));
    setSaveErrors((previous) => withoutKey(previous, dashboard.id));
    setFocusDashboardName(dashboard.id);
    navigate(`dash:${dashboard.id}`);
  };

  const renameDashboard = async (dashboardId: string, rawName: string) => {
    const name = rawName.trim();
    if (!name) return;
    const current = dashboards.data ?? [];
    const existing = current.find((dashboard) => dashboard.id === dashboardId);
    if (!existing || existing.name === name) return;
    const next = current.map((dashboard) =>
      dashboard.id === dashboardId ? { ...dashboard, name } : dashboard,
    );
    clearDashboardOverlay();
    if (!(await saveDashboardsList(next))) return;
    setDrafts((previous) => {
      const draft = previous[dashboardId];
      if (!draft) return previous;
      return { ...previous, [dashboardId]: { ...draft, name } };
    });
  };

  const changeDashboardIcon = async (dashboardId: string, rawIcon: DashboardIconId) => {
    const icon = normaliseDashboardIcon(rawIcon);
    const current = dashboards.data ?? [];
    const existing = current.find((dashboard) => dashboard.id === dashboardId);
    if (!existing) return;
    setDrafts((previous) => {
      const draft = previous[dashboardId];
      if (!draft || draft.icon === icon) return previous;
      return { ...previous, [dashboardId]: { ...draft, icon } };
    });
    if (normaliseDashboardIcon(existing.icon) === icon) return;
    const next = current.map((dashboard) =>
      dashboard.id === dashboardId ? { ...dashboard, icon } : dashboard,
    );
    if (!(await saveDashboardsList(next))) return;
  };

  const duplicateDashboardById = async (dashboardId: string) => {
    const current = dashboards.data ?? [];
    const index = current.findIndex((dashboard) => dashboard.id === dashboardId);
    const source = current[index];
    if (!source) return;
    const copy = duplicateDashboard(source, current);
    const next = [...current.slice(0, index + 1), copy, ...current.slice(index + 1)];
    clearDashboardOverlay();
    if (!(await saveDashboardsList(next))) return;
    toast.show(`Duplicated \u201c${source.name}\u201d`);
  };

  const deleteDashboard = async (dashboardId: string) => {
    const current = dashboards.data ?? [];
    if (current.length <= 1) {
      toast.show("Keep at least one dashboard");
      return;
    }
    const index = current.findIndex((dashboard) => dashboard.id === dashboardId);
    const removed = current[index];
    if (!removed) return;
    const next = current.filter((dashboard) => dashboard.id !== dashboardId);
    clearDashboardOverlay();
    if (!(await saveDashboardsList(next))) return;
    setDrafts((previous) => withoutKey(previous, dashboardId));
    setSaveErrors((previous) => withoutKey(previous, dashboardId));
    setNewFilterPanel((currentFilter) =>
      currentFilter && currentFilter.dashboardId === dashboardId ? null : currentFilter,
    );
    if (activeId === `dash:${dashboardId}`) {
      const fallback = next[Math.min(index, next.length - 1)] ?? next[0];
      if (fallback) navigate(`dash:${fallback.id}`);
    }
    toast.show(`Deleted \u201c${removed.name}\u201d`, () => {
      const snapshot = dashboardsRef.current;
      const base = snapshot.some((dashboard) => dashboard.id === removed.id) ? next : snapshot;
      if (base.some((dashboard) => dashboard.id === removed.id)) return;
      const at = Math.min(Math.max(0, index), base.length);
      const restored = [...base.slice(0, at), removed, ...base.slice(at)];
      void saveDashboardsList(restored);
    });
  };

  const exportDashboardById = async (dashboardId: string) => {
    const dashboard = (dashboards.data ?? []).find((item) => item.id === dashboardId);
    if (!dashboard) return;
    try {
      const result = await commands.exportDashboard(dashboard);
      if (!aliveRef.current) return;
      if (result.status === "error") {
        toast.show(`Couldn't export dashboard: ${commandErrorText(result.error)}`);
      } else if (result.data) {
        toast.show(`Exported to ${result.data}`);
      }
    } catch (reason) {
      if (aliveRef.current) {
        toast.show(`Couldn't export dashboard: ${commandErrorText(reason)}`);
      }
    }
  };

  const importDashboard = async () => {
    try {
      const result = await commands.importDashboard();
      if (!aliveRef.current) return;
      if (result.status === "error") {
        toast.show(`Couldn't import dashboard: ${commandErrorText(result.error)}`);
        return;
      }
      if (!result.data) return;
      const current = dashboards.data ?? [];
      const adopted = adoptImportedDashboard(result.data, current);
      clearDashboardOverlay();
      if (!(await saveDashboardsList([...current, adopted]))) return;
      toast.show(`Imported \u201c${adopted.name}\u201d`);
      navigate(`dash:${adopted.id}`);
    } catch (reason) {
      if (aliveRef.current) {
        toast.show(`Couldn't import dashboard: ${commandErrorText(reason)}`);
      }
    }
  };

  const moveDashboard = async (dashboardId: string, beforeId: string | null) => {
    const next = reorderDashboards(dashboards.data ?? [], dashboardId, beforeId);
    if (!next) return;
    clearDashboardOverlay();
    await saveDashboardsList(next);
  };

  const onDashboardAction = (action: DashboardSidebarAction) => {
    switch (action.type) {
      case "new":
        void createDashboard();
        break;
      case "import":
        void importDashboard();
        break;
      case "rename":
        void renameDashboard(action.dashboardId, action.name);
        break;
      case "icon":
        void changeDashboardIcon(action.dashboardId, action.icon);
        break;
      case "duplicate":
        void duplicateDashboardById(action.dashboardId);
        break;
      case "export":
        void exportDashboardById(action.dashboardId);
        break;
      case "delete":
        void deleteDashboard(action.dashboardId);
        break;
      case "move":
        void moveDashboard(action.dashboardId, action.beforeId);
        break;
    }
  };

  const ticketKey = activeId.startsWith("ticket:") ? activeId.slice("ticket:".length) : "";
  const onTicketSummary = useCallback(
    (summary: string) =>
      setTicketSummary((previous) =>
        previous && previous.key === ticketKey && previous.summary === summary
          ? previous
          : { key: ticketKey, summary },
      ),
    [ticketKey],
  );
  const sendActivityContext = useCallback((context: ActivityContext | null) => {
    const seq = ++contextSeq.current;
    contextChain.current = contextChain.current
      .catch(() => {})
      .then(async () => {
        // Serialise calls so a late IPC cannot overwrite a newer context.
        if (seq !== contextSeq.current) return;
        await callCommand("setActivityContext", context);
      });
  }, []);
  const contextSummary = ticketSummary && ticketSummary.key === ticketKey ? ticketSummary.summary : "";
  const currentContext = useMemo<ActivityContext | null>(
    () => (ticketKey && contextSummary ? { ticketKey, summary: contextSummary } : null),
    [ticketKey, contextSummary],
  );
  const currentContextRef = useRef<ActivityContext | null>(currentContext);
  useEffect(() => {
    currentContextRef.current = currentContext;
    sendActivityContext(currentContext);
  }, [currentContext, sendActivityContext]);
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") sendActivityContext(null);
      else sendActivityContext(currentContextRef.current);
    };
    const onPageHide = () => sendActivityContext(null);
    const onFocus = () => sendActivityContext(currentContextRef.current);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("focus", onFocus);
      sendActivityContext(null);
    };
  }, [sendActivityContext]);
  const settingsLocation = isSettingsLocation(activeId);
  const settingsActive = settingsSection(activeId) ?? SETTINGS_DEFAULT_SECTION;

  // Settings sections share one page key: they cross-fade in place instead.
  const pageKey = !activeReady ? "pending" : settingsLocation ? "settings" : activeId;

  let content = <div className="content" />;
  if (!activeReady) {
    // Wait for the remembered selection rather than flashing the default.
  } else if (settingsLocation) {
    content = (
      <SettingsView
        connection={connection}
        onDisconnected={onDisconnected}
        section={settingsActive}
        onSection={(section) => {
          if (settingsSection(activeId) === section) return;
          navigate(settingsId(section));
        }}
      />
    );
  } else if (ticketKey) {
    content = (
      <TicketView
        key={ticketKey}
        ticketKey={ticketKey}
        me={connection.accountId}
        meName={connection.displayName}
        onConnectTempo={() => navigate(settingsId("accounts"))}
        onOpenTicket={(key) => navigate(`ticket:${key}`)}
        onSummaryChange={onTicketSummary}
        onOpenSettings={(section) => {
          if (section === "tickets") requestSettingsFocus("settings-details");
          navigate(settingsId(section));
        }}
        spaceHint={(spaces.data ?? []).find(
          (summary) => summary.space.key === ticketKey.slice(0, ticketKey.lastIndexOf("-")),
        )}
      />
    );
  } else if (activeId.startsWith("space:")) {
    const spaceKey = activeId.slice("space:".length);
    content = (
      <SpaceView
        key={spaceKey}
        spaceKey={spaceKey}
        space={(spaces.data ?? []).find((summary) => summary.space.key === spaceKey)}
        me={connection.accountId}
        onOpenItem={openItem}
      />
    );
  } else if (activeId === "timesheet") {
    content = (
      <TimesheetView
        onOpenItem={openItem}
        onOpenSettings={() => navigate(settingsId("tracking"))}
        onOpenAccounts={() => navigate(settingsId("accounts"))}
      />
    );
  } else if (activeDashboard) {
    content = (
      <DashboardView
        dashboard={shownDashboard ?? activeDashboard}
        me={connection.accountId}
        editing={dashboardEditing}
        spaces={spaces.data}
        onOpenItem={openItem}
        onSave={saveDashboard}
        onChange={
          dashboardEditing
            ? (next) => changeDraft(activeDashboard.id, next)
            : undefined
        }
        saveError={activeSaveError}
      />
    );
  }

  const tools = (
    <>
      <SyncButton onReconnect={onReconnect} />
      <NotificationTools
        spaces={spaces.data ?? []}
        onOpenSettings={() => navigate(settingsId("notifications"))}
        onOpenTicket={(key) => navigate(`ticket:${key}`)}
      />
    </>
  );

  return (
    <PotsHost onOpenSettings={(section) => navigate(settingsId(section))}>
      <AppShell
        sections={sections}
        activeId={activeId}
        onSelect={navigate}
        onAction={onAction}
        onDashboardAction={onDashboardAction}
        pageKey={pageKey}
        onSearch={() => {}}
        collapsed={collapsed}
        onToggleCollapsed={() => setCollapsed((value) => !value)}
        showSpaceLogos={showSpaceLogos}
        tools={tools}
        nav={{
          canBack,
          canForward,
          onBack: back,
          onForward: forward,
          backLabel: backTarget ? destinationFor(sections, backTarget) : undefined,
          forwardLabel: forwardTarget ? destinationFor(sections, forwardTarget) : undefined,
        }}
      >
        {activeReady && !ticketKey && !activeId.startsWith("space:") ? (
          <PageHeader>
            {activeDashboard ? (
              <DashboardHeader
                name={shownDashboard?.name ?? activeDashboard.name}
                icon={shownDashboard?.icon ?? activeDashboard.icon}
                editing={dashboardEditing}
                dirty={dashboardDirty}
                saving={savingId === activeDashboard.id}
                onNameChange={(name) =>
                  changeDraft(activeDashboard.id, {
                    ...(shownDashboard ?? activeDashboard),
                    name,
                  })
                }
                onIconChange={(icon) =>
                  changeDraft(activeDashboard.id, {
                    ...(shownDashboard ?? activeDashboard),
                    icon,
                  })
                }
                autoFocusName={focusDashboardName === activeDashboard.id}
                onNameFocusHandled={() => setFocusDashboardName(null)}
                onEdit={() => startEdit(activeDashboard)}
                onAdd={addPanelFromHeader}
                onCancel={() => cancelEdit(activeDashboard.id)}
                onDone={() => void doneEditing(activeDashboard.id)}
              />
            ) : (
              <h1>{titleFor(sections, activeId)}</h1>
            )}
          </PageHeader>
        ) : null}
        <PageTransition pageKey={pageKey}>{content}</PageTransition>
        {(() => {
          if (!activeDashboard || !newFilterPanel) return null;
          if (newFilterPanel.dashboardId !== activeDashboard.id) return null;
          const draft = drafts[newFilterPanel.dashboardId];
          const panel = draft?.panels.find((item) => item.id === newFilterPanel.panelId);
          if (!draft || !panel || panel.kind.type !== "tickets") return null;
          return (
            <FilterEditor
              key={panel.id}
              panel={panel}
              onClose={() => setNewFilterPanel(null)}
              onSave={(updated) => {
                setDrafts((previous) => {
                  const current = previous[newFilterPanel.dashboardId];
                  if (!current) return previous;
                  return {
                    ...previous,
                    [newFilterPanel.dashboardId]: {
                      ...current,
                      panels: current.panels.map((item) =>
                        item.id === updated.id ? updated : item,
                      ),
                    },
                  };
                });
                setNewFilterPanel(null);
              }}
            />
          );
        })()}
      </AppShell>
    </PotsHost>
  );
}

function Root() {
  const connection = useConnection();

  if (connection.loading && connection.data === undefined) {
    return <div className="app" />;
  }

  if (connection.data == null) {
    return <ConnectScreen onConnected={connection.reload} />;
  }

  const onDisconnected = () => connection.reload();
  const onReconnect = () => {
    void commands
      .disconnectJira()
      .catch(() => {})
      .then(onDisconnected);
  };

  return <Shell connection={connection.data} onReconnect={onReconnect} onDisconnected={onDisconnected} />;
}

/** Applies the Linux combined title bar to the main window. */
function TitleBarHost() {
  useAppliedTitleBar();
  return null;
}

export function App() {
  useAppliedTheme();
  useAppliedAccent();
  useAppliedSidebarTint();
  // With dragDropEnabled: false WebKit delivers Finder drops as HTML5 drag
  // events. Prevent a file dropped outside the composer from navigating the
  // webview to the file; the composer and editor prevent the default action
  // of their own handled drops.
  useEffect(() => {
    const preventFileNavigation = (event: DragEvent) => {
      if (hasFileTransfer(event.dataTransfer)) event.preventDefault();
    };
    window.addEventListener("dragover", preventFileNavigation);
    window.addEventListener("drop", preventFileNavigation);
    return () => {
      window.removeEventListener("dragover", preventFileNavigation);
      window.removeEventListener("drop", preventFileNavigation);
    };
  }, []);
  const trayView = new URLSearchParams(window.location.search).get("view") === "tray";
  return (
    <ToastHost>
      {trayView ? (
        <TrayPopover />
      ) : (
        <>
          <QuitShortcut />
          <TitleBarHost />
          <Root />
        </>
      )}
    </ToastHost>
  );
}
