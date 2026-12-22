import { useEffect, useRef, useState } from "react";
import { commands, type Dashboard } from "../bindings";
import { notifyDashboardsChanged, useDashboards, useUiState } from "../data/hooks";
import { commandErrorText } from "../dashboard/errors";
import { duplicateDashboard } from "../dashboard/dashboardList";
import { DashboardIconDialog } from "../dashboard/DashboardIconDialog";
import {
  dashboardIconName,
  normaliseDashboardIcon,
  type DashboardIconId,
} from "../dashboard/icons";
import { emptyOverlay, setHidden, type SidebarOverlay } from "../shell/liveSidebar";
import { useOptionalToast } from "../shell/Toast";
import { Icon, Spinner } from "../ui/Icon";

type IconDialogState = { dashboardId: string; name: string; current: string | undefined };

export function DashboardsSettings() {
  const dashboards = useDashboards();
  const toast = useOptionalToast();
  const [overlay, setOverlay, overlayReady] = useUiState<SidebarOverlay>("sidebar", emptyOverlay);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [iconDialog, setIconDialog] = useState<IconDialogState | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const renameDone = useRef(false);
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

  useEffect(() => {
    if (renamingId === null) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [renamingId]);

  const list = dashboards.data ?? [];
  const hidden = overlay.hidden ?? [];
  const isHidden = (id: string) => hidden.includes(`dash:${id}`);
  const shownCount = list.filter((dashboard) => !isHidden(dashboard.id)).length;
  const pending = !overlayReady || (dashboards.data === undefined && dashboards.loading);
  const loadError =
    dashboards.data === undefined && !pending && dashboards.error
      ? commandErrorText(dashboards.error)
      : null;

  const saveList = async (next: Dashboard[]): Promise<boolean> => {
    let result: { status: "ok"; data: null } | { status: "error"; error: unknown };
    try {
      result = await commands.saveDashboards(next);
    } catch (reason) {
      result = { status: "error", error: reason };
    }
    if (!aliveRef.current) return false;
    if (result.status === "ok") {
      dashboards.reload();
      notifyDashboardsChanged();
      return true;
    }
    toast?.show(`Couldn't save dashboard: ${commandErrorText(result.error)}`);
    return false;
  };

  const startRename = (dashboard: Dashboard) => {
    renameDone.current = false;
    setDraft(dashboard.name);
    setRenamingId(dashboard.id);
  };

  const endRename = (commit: boolean) => {
    if (renamingId === null || renameDone.current) return;
    renameDone.current = true;
    const id = renamingId;
    const name = draft.trim();
    setRenamingId(null);
    if (!commit || !name) return;
    const current = dashboards.data ?? [];
    const existing = current.find((dashboard) => dashboard.id === id);
    if (!existing || existing.name === name) return;
    const next = current.map((dashboard) =>
      dashboard.id === id ? { ...dashboard, name } : dashboard,
    );
    void saveList(next);
  };

  const toggleShown = (dashboard: Dashboard, nextShown: boolean) => {
    const hiddenNow = isHidden(dashboard.id);
    if (!nextShown && !hiddenNow && shownCount <= 1) {
      toast?.show("Keep at least one dashboard shown");
      return;
    }
    setOverlay((previous) =>
      setHidden(previous, [`dash:${dashboard.id}`], !nextShown),
    );
  };

  const changeIcon = async (dashboardId: string, rawIcon: DashboardIconId) => {
    const icon = normaliseDashboardIcon(rawIcon);
    const current = dashboards.data ?? [];
    const existing = current.find((dashboard) => dashboard.id === dashboardId);
    if (!existing) return;
    if (normaliseDashboardIcon(existing.icon) === icon) return;
    const next = current.map((dashboard) =>
      dashboard.id === dashboardId ? { ...dashboard, icon } : dashboard,
    );
    await saveList(next);
  };

  const duplicate = async (dashboard: Dashboard) => {
    const current = dashboards.data ?? [];
    const index = current.findIndex((item) => item.id === dashboard.id);
    if (index < 0) return;
    const source = current[index];
    if (!source) return;
    const copy = duplicateDashboard(source, current);
    const next = [...current.slice(0, index + 1), copy, ...current.slice(index + 1)];
    if (!(await saveList(next))) return;
    toast?.show(`Duplicated \u201c${source.name}\u201d`);
  };

  const exportOne = async (dashboard: Dashboard) => {
    try {
      const result = await commands.exportDashboard(dashboard);
      if (!aliveRef.current) return;
      if (result.status === "error") {
        toast?.show(`Couldn't export dashboard: ${commandErrorText(result.error)}`);
      } else if (result.data) {
        toast?.show(`Exported to ${result.data}`);
      }
    } catch (reason) {
      if (aliveRef.current) {
        toast?.show(`Couldn't export dashboard: ${commandErrorText(reason)}`);
      }
    }
  };

  const remove = async (dashboard: Dashboard) => {
    const current = dashboards.data ?? [];
    if (current.length <= 1) {
      toast?.show("Keep at least one dashboard");
      return;
    }
    const index = current.findIndex((item) => item.id === dashboard.id);
    const removed = current[index];
    if (!removed) return;
    const next = current.filter((item) => item.id !== dashboard.id);
    const hiddenIds = new Set(overlay.hidden ?? []);
    const remainingShown = next.some((item) => !hiddenIds.has(`dash:${item.id}`));
    const fallback = remainingShown
      ? null
      : (next[Math.min(index, next.length - 1)] ?? next[0] ?? null);
    if (!(await saveList(next))) return;
    if (fallback) {
      setOverlay((previous) => setHidden(previous, [`dash:${fallback.id}`], false));
    }
    toast?.show(`Deleted \u201c${removed.name}\u201d`, () => {
      const snapshot = dashboardsRef.current;
      const base = snapshot.some((item) => item.id === removed.id) ? next : snapshot;
      if (base.some((item) => item.id === removed.id)) return;
      const at = Math.min(Math.max(0, index), base.length);
      const restored = [...base.slice(0, at), removed, ...base.slice(at)];
      void saveList(restored);
    });
  };

  return (
    <section className="sb-section" aria-labelledby="sidebar-dashboards-title">
      <header className="sb-heading">
        <h3 id="sidebar-dashboards-title">Dashboards</h3>
        <p>Choose which dashboards show.</p>
      </header>
      <div className="box sp-box db-box">
        {pending ? (
          <div className="sp-loading" role="status" aria-busy="true">
            <Spinner />
            <span>Loading dashboards</span>
          </div>
        ) : loadError ? (
          <div className="empty-state" role="alert">
            {loadError}
          </div>
        ) : list.length === 0 ? (
          <div className="empty-state">No dashboards.</div>
        ) : (
          <ul className="db-list" aria-label="Dashboards in the sidebar">
            {list.map((dashboard) => {
              const hiddenNow = isHidden(dashboard.id);
              const lastShown = !hiddenNow && shownCount <= 1;
              const renaming = renamingId === dashboard.id;
              const iconTitle = lastShown ? "Keep at least one dashboard shown" : undefined;
              return (
                <li key={dashboard.id} className="db-row" data-id={dashboard.id}>
                  <label className="sw db-show" title={iconTitle}>
                    <input
                      type="checkbox"
                      checked={!hiddenNow}
                      disabled={!overlayReady || lastShown}
                      aria-label={`Show ${dashboard.name} in sidebar`}
                      onChange={(event) => toggleShown(dashboard, event.target.checked)}
                    />
                    <span />
                  </label>
                  <span className="db-icon" aria-hidden="true">
                    <Icon name={dashboardIconName(dashboard.icon)} />
                  </span>
                  {renaming ? (
                    <input
                      ref={inputRef}
                      className="inp db-name-input"
                      aria-label="Rename dashboard"
                      value={draft}
                      onChange={(event) => setDraft(event.target.value)}
                      onBlur={() => endRename(true)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          endRename(true);
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          endRename(false);
                        }
                      }}
                    />
                  ) : (
                    <span className="db-name" title={dashboard.name}>
                      {dashboard.name}
                    </span>
                  )}
                  <div className="db-actions">
                    <button
                      type="button"
                      className="btn ghost sm"
                      aria-label={`Rename ${dashboard.name}`}
                      disabled={renaming}
                      onClick={() => startRename(dashboard)}
                    >
                      Rename
                    </button>
                    <button
                      type="button"
                      className="btn ghost sm"
                      aria-label={`Change icon for ${dashboard.name}`}
                      onClick={() =>
                        setIconDialog({
                          dashboardId: dashboard.id,
                          name: dashboard.name,
                          current: dashboard.icon,
                        })
                      }
                    >
                      Change icon
                    </button>
                    <button
                      type="button"
                      className="btn ghost sm"
                      aria-label={`Duplicate ${dashboard.name}`}
                      onClick={() => void duplicate(dashboard)}
                    >
                      Duplicate
                    </button>
                    <button
                      type="button"
                      className="btn ghost sm"
                      aria-label={`Export ${dashboard.name}`}
                      onClick={() => void exportOne(dashboard)}
                    >
                      Export
                    </button>
                    <button
                      type="button"
                      className="btn ghost sm db-delete"
                      aria-label={`Delete ${dashboard.name}`}
                      disabled={list.length <= 1}
                      title={list.length <= 1 ? "Keep at least one dashboard" : undefined}
                      onClick={() => void remove(dashboard)}
                    >
                      Delete
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {pending || loadError || list.length === 0 ? null : (
          <p className="sp-hint">Hidden dashboards stay saved.</p>
        )}
      </div>
      {iconDialog ? (
        <DashboardIconDialog
          current={iconDialog.current}
          name={iconDialog.name}
          onPick={(icon) => {
            const dialog = iconDialog;
            setIconDialog(null);
            void changeIcon(dialog.dashboardId, icon);
          }}
          onClose={() => setIconDialog(null)}
        />
      ) : null}
    </section>
  );
}
