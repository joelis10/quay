import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import type { Platform } from "../bindings";
import { isSettingsLocation } from "../settings/sections";
import { Icon, Spinner } from "../ui/Icon";
import { SpaceLogo } from "../ui/SpaceLogo";
import { spaceStyle } from "../ui/colour";
import { capCount } from "../ui/format";
import { FloatingPanel } from "../actions/FloatingPanel";
import { JumpSearch } from "./JumpSearch";
import { DashboardIconDialog } from "../dashboard/DashboardIconDialog";
import type {
  DashboardSidebarAction,
  SidebarAction,
  SidebarItem,
  SidebarSection,
} from "./sidebarModel";

type SidebarProps = {
  sections: SidebarSection[];
  activeId: string;
  platform: Platform;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  showSpaceLogos?: boolean;
  onSelect: (id: string) => void;
  onAction: (action: SidebarAction) => void;
  onDashboardAction?: (action: DashboardSidebarAction) => void;
  onSearch: () => void;
};

type CtxState = { id: string; x: number; y: number };
type DropState = { id: string; after: boolean };
type IconDialogState = { itemId: string; dashboardId: string; name: string; current: string };

const MENU_W = 220;
const MENU_H = 280;

function findItem(sections: SidebarSection[], id: string): SidebarItem | undefined {
  for (const section of sections) {
    const item = section.items.find((i) => i.id === id);
    if (item) return item;
  }
  return undefined;
}

function sectionOf(sections: SidebarSection[], id: string): SidebarSection | undefined {
  return sections.find((s) => s.items.some((i) => i.id === id));
}

function itemClass(item: SidebarItem, active: boolean, extra: string): string {
  return (
    "side-item" +
    (item.colour ? " spc" : "") +
    (active ? " active" : "") +
    (item.hidden ? " off" : "") +
    (extra ? ` ${extra}` : "")
  );
}

function colourStyle(colour?: string): CSSProperties | undefined {
  return colour ? spaceStyle(colour) : undefined;
}

function metaText(meta: SidebarItem["meta"]): string | null {
  if (meta === undefined || meta === "loading") return null;
  return typeof meta === "number" ? capCount(meta) : meta;
}

function metaNode(meta: SidebarItem["meta"]) {
  if (meta === undefined) return null;
  if (meta === "loading") {
    return (
      <span className="meta">
        <Spinner />
      </span>
    );
  }
  return <span className="meta">{metaText(meta)}</span>;
}

export function Sidebar({
  sections,
  activeId,
  platform,
  collapsed = false,
  onToggleCollapsed,
  showSpaceLogos = true,
  onSelect,
  onAction,
  onDashboardAction,
  onSearch,
}: SidebarProps) {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [ctx, setCtx] = useState<CtxState | null>(null);
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [dragId, setDragId] = useState<string | null>(null);
  const [drop, setDrop] = useState<DropState | null>(null);
  const [newMenuAnchor, setNewMenuAnchor] = useState<HTMLElement | null>(null);
  const [iconDialog, setIconDialog] = useState<IconDialogState | null>(null);
  const [announcement, setAnnouncement] = useState("");

  const clickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const ctxRef = useRef<HTMLDivElement>(null);
  const renameDone = useRef(false);
  const dashboardRefs = useRef(new Map<string, HTMLButtonElement>());
  const focusAfterDashboardMove = useRef<string | null>(null);

  const dashItems = sections.find((section) => section.id === "dashboards")?.items ?? [];
  const dashKey = dashItems.map((item) => item.id).join(",");
  const isDashboardItem = (id: string) => dashItems.some((item) => item.id === id);
  const dashboardIdOf = (id: string) =>
    id.startsWith("dash:") || id.startsWith("dash-") ? id.slice(5) : id;

  useEffect(() => {
    const id = focusAfterDashboardMove.current;
    if (!id) return;
    focusAfterDashboardMove.current = null;
    dashboardRefs.current.get(id)?.focus();
  }, [dashKey]);

  useEffect(() => {
    return () => {
      if (clickTimer.current !== null) clearTimeout(clickTimer.current);
    };
  }, []);

  useEffect(() => {
    if (renamingId === null) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [renamingId]);

  // Reposition the open menu so it stays inside the window.
  useLayoutEffect(() => {
    const el = ctxRef.current;
    if (!ctx) return;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    const x = Math.max(8, Math.min(ctx.x, window.innerWidth - rect.width - 8));
    const y = Math.max(8, Math.min(ctx.y, window.innerHeight - rect.height - 8));
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
  }, [ctx]);

  useEffect(() => {
    if (!ctx) return;
    const onDocClick = (e: MouseEvent) => {
      if (ctxRef.current && !ctxRef.current.contains(e.target as Node)) setCtx(null);
    };
    const onDocKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setCtx(null);
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const items = Array.from(
        ctxRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)') ?? [],
      );
      if (items.length === 0) return;
      e.preventDefault();
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      let next: number;
      if (current < 0) next = e.key === "ArrowDown" ? 0 : items.length - 1;
      else next = (current + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onDocKey);
    return () => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onDocKey);
    };
  }, [ctx]);

  const cancelClick = () => {
    if (clickTimer.current !== null) {
      clearTimeout(clickTimer.current);
      clickTimer.current = null;
    }
  };

  // Opens at once on the first click. The second click of a double-click
  // (which renames) is ignored, so it doesn't navigate twice.
  const select = (id: string, clicks = 1) => {
    if (renamingId !== null || clicks > 1) return;
    onSelect(id);
  };

  const startRename = (item: SidebarItem) => {
    cancelClick();
    if (collapsed) onToggleCollapsed?.();
    renameDone.current = false;
    setDraft(item.label);
    setCtx(null);
    setRenamingId(item.id);
  };

  const endRename = (commit: boolean) => {
    if (renamingId === null || renameDone.current) return;
    renameDone.current = true;
    const id = renamingId;
    const label = draft.trim();
    setRenamingId(null);
    if (!commit || !label) return;
    if (onDashboardAction && isDashboardItem(id)) {
      onDashboardAction({ type: "rename", dashboardId: dashboardIdOf(id), name: label });
    } else {
      onAction({ type: "rename", id, label });
    }
  };

  const openCtxAtElement = (element: HTMLElement, id: string) => {
    const rect = element.getBoundingClientRect();
    const x = Math.max(8, Math.min(rect.left, window.innerWidth - MENU_W));
    const y = Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - MENU_H));
    setCtx({ id, x, y });
  };

  const moveDashboardBy = (item: SidebarItem, delta: number) => {
    if (!onDashboardAction) return;
    const ids = dashItems.map((entry) => entry.id);
    const from = ids.indexOf(item.id);
    if (from < 0) return;
    const to = from + delta;
    if (to < 0 || to >= ids.length) {
      setAnnouncement(delta < 0 ? `${item.label} is already first` : `${item.label} is already last`);
      return;
    }
    const next = [...ids];
    const moved = next.splice(from, 1)[0];
    if (!moved) return;
    next.splice(to, 0, moved);
    const nextIndex = next.indexOf(item.id);
    const before = next[nextIndex + 1];
    onDashboardAction({
      type: "move",
      dashboardId: dashboardIdOf(item.id),
      beforeId: before ? dashboardIdOf(before) : null,
    });
    focusAfterDashboardMove.current = item.id;
    setAnnouncement(`Moved ${item.label} to position ${to + 1} of ${ids.length}`);
  };

  const openCtx = (e: ReactMouseEvent, id: string) => {
    e.preventDefault();
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - MENU_W));
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - MENU_H));
    setCtx({ id, x, y });
  };

  const onDragStart = (e: DragEvent<HTMLElement>, id: string) => {
    setDragId(id);
    setDrop(null);
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", id);
    }
  };

  const onDragOver = (e: DragEvent<HTMLLIElement>, section: SidebarSection, targetId: string) => {
    if (!dragId) return;
    const source = sectionOf(sections, dragId);
    if (!source || source.id !== section.id || targetId === dragId) {
      if (drop) setDrop(null);
      return;
    }
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    const box = e.currentTarget.getBoundingClientRect();
    const after = e.clientY > box.top + box.height / 2;
    if (!drop || drop.id !== targetId || drop.after !== after) setDrop({ id: targetId, after });
  };

  const onDrop = (e: DragEvent<HTMLLIElement>, section: SidebarSection, targetId: string) => {
    if (!dragId) return;
    const source = sectionOf(sections, dragId);
    if (!source || source.id !== section.id) return;
    e.preventDefault();
    const id = dragId;
    const after = drop?.id === targetId ? drop.after : false;
    setDragId(null);
    setDrop(null);
    if (targetId === id) return;
    let beforeId: string | null = targetId;
    if (after) {
      const index = section.items.findIndex((i) => i.id === targetId);
      beforeId = section.items[index + 1]?.id ?? null;
    }
    if (section.id === "dashboards" && onDashboardAction) {
      onDashboardAction({
        type: "move",
        dashboardId: dashboardIdOf(id),
        beforeId: beforeId ? dashboardIdOf(beforeId) : null,
      });
      return;
    }
    onAction({ type: "move", id, beforeId });
  };

  const onDragEnd = () => {
    setDragId(null);
    setDrop(null);
  };

  const ctxItem = ctx ? findItem(sections, ctx.id) : undefined;
  const settingsActive = isSettingsLocation(activeId);
  const shownDashboards = dashItems.filter((item) => !item.hidden).length;
  return (
    <aside className={"sidebar" + (collapsed ? " collapsed" : "")}>
      <JumpSearch
        activeId={activeId}
        platform={platform}
        collapsed={collapsed}
        onSelect={onSelect}
        onSearch={onSearch}
      />

      <nav id="sidebar-nav" className="side-scroll" aria-label="Sidebar">
        {sections.map((section) => {
          const hiddenCount = section.items.filter((item) => item.hidden).length;
          const showHidden = Boolean(revealed[section.id]);
          // Hidden items, when shown, come after the others in alphabetical order.
          const hiddenItems = showHidden
            ? section.items
                .filter((item) => item.hidden)
                .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base", numeric: true }))
            : [];
          const items = [...section.items.filter((item) => !item.hidden), ...hiddenItems];
          return (
            <section key={section.id} className="side-sec" data-sec={section.id}>
              <h2>
                <span className="side-title">{section.title}</span>
                <button
                  type="button"
                  className="side-add"
                  title={
                    section.id === "dashboards" && onDashboardAction
                      ? "New dashboard"
                      : `Add to ${section.title}`
                  }
                  aria-label={
                    section.id === "dashboards" && onDashboardAction ? "New dashboard" : undefined
                  }
                  aria-haspopup={section.id === "dashboards" && onDashboardAction ? "menu" : undefined}
                  aria-expanded={
                    section.id === "dashboards" && onDashboardAction
                      ? newMenuAnchor !== null
                      : undefined
                  }
                  onClick={
                    section.id === "dashboards" && onDashboardAction
                      ? (event) => {
                          const anchor = event.currentTarget;
                          setNewMenuAnchor((current) => (current === anchor ? null : anchor));
                        }
                      : undefined
                  }
                >
                  <Icon name="plus" />
                </button>
              </h2>
              <ul className="side-list">
                {items.map((item) => {
                  const active = item.id === activeId;
                  const style = colourStyle(item.colour);
                  const meta = metaNode(item.meta);
                  const letter = item.label.trim().slice(0, 1).toUpperCase() || "?";
                  const lead = item.colour ? (
                    <span className="side-lead">
                      {showSpaceLogos && item.spaceKey ? (
                        <SpaceLogo className="side-logo" spaceKey={item.spaceKey} fallback={letter} />
                      ) : (
                        <span className="swatch" style={style} />
                      )}
                    </span>
                  ) : item.icon ? (
                    <span className="side-lead">
                      <Icon name={item.icon} />
                    </span>
                  ) : null;
                  const dropClass =
                    drop && drop.id === item.id && dragId && sectionOf(sections, dragId)?.id === section.id
                      ? drop.after
                        ? " drop-after"
                        : " drop-before"
                      : "";
                  return (
                    <li
                      key={item.id}
                      className={dropClass.trim()}
                      onDragOver={(e) => onDragOver(e, section, item.id)}
                      onDrop={(e) => onDrop(e, section, item.id)}
                    >
                      {renamingId === item.id ? (
                        <div className={itemClass(item, active, "")} data-id={item.id} style={style}>
                          {lead}
                          <input
                            ref={inputRef}
                            className="rename"
                            aria-label="Rename item"
                            value={draft}
                            onChange={(e) => setDraft(e.target.value)}
                            onBlur={() => endRename(true)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                endRename(true);
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                endRename(false);
                              }
                            }}
                          />
                          {meta}
                        </div>
                      ) : (
                        <button
                          ref={
                            section.id === "dashboards" && onDashboardAction
                              ? (node) => {
                                  if (node) dashboardRefs.current.set(item.id, node);
                                  else dashboardRefs.current.delete(item.id);
                                }
                              : undefined
                          }
                          type="button"
                          className={itemClass(item, active, dragId === item.id ? "dragging" : "")}
                          style={style}
                          draggable
                          data-id={item.id}
                          title={collapsed ? item.label : undefined}
                          aria-label={collapsed ? item.label : undefined}
                          aria-haspopup={
                            section.id === "dashboards" && onDashboardAction ? "menu" : undefined
                          }
                          onClick={(e) => select(item.id, e.detail)}
                          onDoubleClick={(e) => {
                            e.preventDefault();
                            startRename(item);
                          }}
                          onContextMenu={(e) => openCtx(e, item.id)}
                          onKeyDown={(e) => {
                            if (
                              section.id === "dashboards" &&
                              onDashboardAction &&
                              e.altKey &&
                              !e.ctrlKey &&
                              !e.metaKey &&
                              (e.key === "ArrowUp" || e.key === "ArrowDown")
                            ) {
                              e.preventDefault();
                              moveDashboardBy(item, e.key === "ArrowUp" ? -1 : 1);
                              return;
                            }
                            if (
                              section.id === "dashboards" &&
                              onDashboardAction &&
                              (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))
                            ) {
                              e.preventDefault();
                              openCtxAtElement(e.currentTarget, item.id);
                              return;
                            }
                            if (e.key === "F2" || (e.key === "Enter" && !e.altKey)) {
                              e.preventDefault();
                              startRename(item);
                            }
                          }}
                          onDragStart={(e) => onDragStart(e, item.id)}
                          onDragEnd={onDragEnd}
                        >
                          {lead}
                          <span className="label">{item.label}</span>
                          {meta}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
              {hiddenCount > 0 && (
                <button
                  type="button"
                  className="side-hidden"
                  data-hidden={hiddenCount}
                  aria-expanded={showHidden}
                  onClick={() => setRevealed((r) => ({ ...r, [section.id]: !r[section.id] }))}
                >
                  {showHidden ? "Hide" : "Show"} {hiddenCount} hidden
                </button>
              )}
            </section>
          );
        })}
      </nav>

      <div className="side-foot">
        <button
          type="button"
          className={"side-item" + (settingsActive ? " active" : "")}
          title={collapsed ? "Settings" : undefined}
          aria-label={collapsed ? "Settings" : undefined}
          onClick={(e) => select(settingsActive ? activeId : "settings", e.detail)}
        >
          <span className="side-lead">
            <Icon name="sliders" />
          </span>
          <span className="label">Settings</span>
        </button>
      </div>

      {ctx && ctxItem && (
        <div
          ref={ctxRef}
          className="ctx on"
          role="menu"
          style={{ left: ctx.x, top: ctx.y }}
        >
          {isDashboardItem(ctxItem.id) && onDashboardAction ? (
            <>
              <button
                type="button"
                role="menuitem"
                data-act="rename"
                onClick={() => {
                  startRename(ctxItem);
                }}
              >
                Rename <kbd>Enter</kbd>
              </button>
              <button
                type="button"
                role="menuitem"
                data-act="icon"
                onClick={() => {
                  setIconDialog({
                    itemId: ctxItem.id,
                    dashboardId: dashboardIdOf(ctxItem.id),
                    name: ctxItem.label,
                    current: ctxItem.dashboardIcon ?? "grid",
                  });
                  setCtx(null);
                }}
              >
                Change icon…
              </button>
              <button
                type="button"
                role="menuitem"
                data-act="duplicate"
                onClick={() => {
                  setCtx(null);
                  onDashboardAction({
                    type: "duplicate",
                    dashboardId: dashboardIdOf(ctxItem.id),
                  });
                }}
              >
                Duplicate
              </button>
              <button
                type="button"
                role="menuitem"
                data-act="export"
                onClick={() => {
                  setCtx(null);
                  onDashboardAction({
                    type: "export",
                    dashboardId: dashboardIdOf(ctxItem.id),
                  });
                }}
              >
                Export
              </button>
              <hr />
              {ctxItem.hidden ? (
                <button
                  type="button"
                  role="menuitem"
                  data-act="show"
                  onClick={() => {
                    setCtx(null);
                    onAction({ type: "show", id: ctxItem.id });
                  }}
                >
                  Show in sidebar
                </button>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  data-act="hide"
                  className="danger"
                  disabled={shownDashboards <= 1}
                  title={
                    shownDashboards <= 1 ? "Keep at least one dashboard shown" : undefined
                  }
                  onClick={() => {
                    setCtx(null);
                    onAction({ type: "hide", id: ctxItem.id });
                  }}
                >
                  Hide from sidebar
                </button>
              )}
              <hr />
              <button
                type="button"
                role="menuitem"
                data-act="delete"
                className="danger"
                disabled={dashItems.length <= 1}
                title={dashItems.length <= 1 ? "Keep at least one dashboard" : undefined}
                onClick={() => {
                  setCtx(null);
                  onDashboardAction({
                    type: "delete",
                    dashboardId: dashboardIdOf(ctxItem.id),
                  });
                }}
              >
                Delete
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                role="menuitem"
                data-act="rename"
                onClick={() => {
                  startRename(ctxItem);
                }}
              >
                Rename <kbd>Enter</kbd>
              </button>
              {ctxItem.colour && (
                <button type="button" role="menuitem" data-act="colour" disabled>
                  Change colour…
                </button>
              )}
              <button type="button" role="menuitem" data-act="move" disabled>
                Move to section…
              </button>
              <hr />
              {ctxItem.hidden ? (
                <button
                  type="button"
                  role="menuitem"
                  data-act="show"
                  onClick={() => {
                    setCtx(null);
                    onAction({ type: "show", id: ctxItem.id });
                  }}
                >
                  Show in sidebar
                </button>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  data-act="hide"
                  className="danger"
                  onClick={() => {
                    setCtx(null);
                    onAction({ type: "hide", id: ctxItem.id });
                  }}
                >
                  Hide from sidebar
                </button>
              )}
            </>
          )}
        </div>
      )}
      {newMenuAnchor && onDashboardAction ? (
        <FloatingPanel
          anchor={newMenuAnchor}
          label="New dashboard"
          onClose={() => setNewMenuAnchor(null)}
          className="menu dash-menu on"
        >
          <div role="menu" aria-label="Dashboards">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setNewMenuAnchor(null);
                onDashboardAction({ type: "new" });
              }}
            >
              New dashboard
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setNewMenuAnchor(null);
                onDashboardAction({ type: "import" });
              }}
            >
              Import dashboard…
            </button>
          </div>
        </FloatingPanel>
      ) : null}
      {iconDialog && onDashboardAction ? (
        <DashboardIconDialog
          current={iconDialog.current}
          name={iconDialog.name}
          onPick={(icon) => {
            const dialog = iconDialog;
            setIconDialog(null);
            onDashboardAction({ type: "icon", dashboardId: dialog.dashboardId, icon });
          }}
          onClose={() => setIconDialog(null)}
          returnFocusTo={() =>
            document.querySelector<HTMLElement>(
              `aside button[data-id="${CSS.escape(iconDialog.itemId)}"]`,
            )
          }
        />
      ) : null}
      <span className="sr" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </span>
    </aside>
  );
}
