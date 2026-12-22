import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import type { Dashboard, Panel, PanelWidth, SpaceSummary } from "../bindings";
import {
  framedClassName,
  panelHeadingId,
  panelStyle,
  type PanelFrame,
} from "./layout";
import { TicketPanel } from "./TicketPanel";
import { TempoTodayPanel, TempoWeekPanel } from "../tempo/TempoPanels";
import { TasksPanel } from "./TasksPanel";
import { NotesPanel } from "./NotesPanel";
import { FilterEditor } from "./FilterEditor";
import { PanelEditBar } from "./PanelEditBar";
import { PanelResizeHandles, type PanelResizeMode } from "./PanelResizeHandles";
import {
  snapHeight,
  snapWidthFromPx,
  spanWidthPx,
  stepHeight,
  stepWidth,
  widthColumns,
  widthLabel,
} from "./resize";
import { AddPanelMenu } from "./AddPanelMenu";
import { createPanel, type NewPanelType } from "./panelTemplates";
import { useMasonry } from "./useMasonry";
import { useOptionalToast } from "../shell/Toast";
import { Icon } from "../ui/Icon";
import { usePageLayer } from "../ui/PageTransition";
import "../styles/dashboard.css";

export { noteParagraphs } from "./NotesPanel";

export type DashboardViewProps = {
  dashboard: Dashboard;
  me: string;
  editing?: boolean;
  spaces?: SpaceSummary[];
  onOpenItem?: (id: string) => void;
  onSave: (dashboard: Dashboard) => void;
  /** Draft changes while editing; Done is what saves them. */
  onChange?: (dashboard: Dashboard) => void;
  saveError?: string | null;
};

const DROP_END = "__end__";

/** The live dashboard view currently allowed to set body.editing. */
let editingOwner: symbol | null = null;

type ResizePreview = {
  panelId: string;
  left: number;
  top: number;
  width: number;
  height: number;
  label: string;
};

type ResizeDrag = {
  panelId: string;
  panel: Panel;
  mode: PanelResizeMode;
  pointerId: number;
  handle: HTMLButtonElement;
  startX: number;
  startY: number;
  moved: boolean;
  panelRect: DOMRect;
  gridRect: DOMRect;
  startHeight: number;
  preview: {
    width: PanelWidth;
    height: number | null;
    widthChanged: boolean;
    heightChanged: boolean;
  } | null;
};

function PlaceholderPanel({ panel, frame }: { panel: Panel; frame?: PanelFrame }) {
  const headingId = panelHeadingId(panel);
  return (
    <section
      className={framedClassName(panel, frame)}
      style={panelStyle(panel)}
      aria-labelledby={headingId}
      data-panel-id={frame?.panelId}
      onDragOver={frame?.onDragOver}
      onDrop={frame?.onDrop}
    >
      {frame?.editBar}
      <div className="panel-h">
        <h2 id={headingId}>{panel.title}</h2>
      </div>
      <div className="panel-empty">
        <span>Not connected</span>
      </div>
      {frame?.resizeHandles}
    </section>
  );
}

function titleOf(panel: Panel): string {
  return panel.title.trim() || "panel";
}

export function DashboardView({
  dashboard,
  me,
  editing = false,
  spaces = [],
  onOpenItem,
  onSave,
  onChange,
  saveError = null,
}: DashboardViewProps) {
  const gridRef = useRef<HTMLDivElement>(null);
  const toast = useOptionalToast();
  const latest = useRef({ dashboard, editing });
  const [dragId, setDragId] = useState<string | null>(null);
  const dragIdRef = useRef<string | null>(null);
  const dragTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null);
  const [moveModeId, setMoveModeId] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [addAnchor, setAddAnchor] = useState<HTMLElement | null>(null);
  const [newFilterId, setNewFilterId] = useState<string | null>(null);
  const [lastEditing, setLastEditing] = useState(editing);
  const [resizePreview, setResizePreview] = useState<ResizePreview | null>(null);
  const [firstColumn, setFirstColumn] = useState<Set<string> | null>(null);
  const resizeRef = useRef<ResizeDrag | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const gripRefs = useRef(new Map<string, HTMLButtonElement>());
  const focusAfterMove = useRef<string | null>(null);

  useEffect(() => {
    latest.current = { dashboard, editing };
  }, [dashboard, editing]);

  if (lastEditing !== editing) {
    setLastEditing(editing);
    if (!editing) {
      setDragId(null);
      setDrop(null);
      setMoveModeId(null);
      setAddAnchor(null);
      setNewFilterId(null);
      setResizePreview(null);
      setFirstColumn(null);
    }
  }

  // A dashboard fading out after navigation no longer owns the page's edit state.
  const live = usePageLayer() === "live";
  useLayoutEffect(() => {
    if (!live) return;
    const owner = Symbol("dashboard-editing");
    editingOwner = owner;
    document.body.classList.toggle("editing", editing);
    return () => {
      if (editingOwner !== owner) return;
      editingOwner = null;
      document.body.classList.remove("editing");
    };
  }, [editing, live]);

  const orderKey = dashboard.panels.map((panel) => panel.id).join(",");
  const measureKey = `${orderKey}|${editing ? "edit" : "view"}|${dashboard.panels
    .map((panel) => `${panel.width}:${panel.tall ? 1 : 0}:${panel.height ?? ""}`)
    .join(",")}`;
  // Panels are re-measured when the set, order, widths or edit mode change.
  useMasonry(gridRef, measureKey);

  useEffect(() => {
    return () => {
      if (dragTimer.current !== null) {
        clearTimeout(dragTimer.current);
        dragTimer.current = null;
      }
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
      resizeRef.current = null;
      document.body.classList.remove("resizing-panel");
    };
  }, []);

  useEffect(() => {
    if (editing) return;
    if (dragTimer.current !== null) {
      clearTimeout(dragTimer.current);
      dragTimer.current = null;
    }
    dragIdRef.current = null;
    resizeCleanupRef.current?.();
    resizeCleanupRef.current = null;
    resizeRef.current = null;
    document.body.classList.remove("resizing-panel");
  }, [editing]);

  useEffect(() => {
    if (!editing || !live) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const measure = () => {
      const grid = gridRef.current;
      if (!grid) return;
      const gridLeft = grid.getBoundingClientRect().left;
      const next = new Set<string>();
      for (const child of Array.from(grid.children)) {
        if (!(child instanceof HTMLElement) || !child.dataset.panelId) continue;
        if (child.getBoundingClientRect().left - gridLeft < 4) next.add(child.dataset.panelId);
      }
      setFirstColumn((previous) =>
        previous !== null &&
        previous.size === next.size &&
        Array.from(next).every((id) => previous.has(id))
          ? previous
          : next,
      );
    };
    const schedule = () => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        measure();
      }, 0);
    };
    schedule();
    const grid = gridRef.current;
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    if (grid && observer) {
      observer.observe(grid);
      for (const child of Array.from(grid.children)) {
        if (child instanceof HTMLElement) observer.observe(child);
      }
    }
    window.addEventListener("resize", schedule);
    return () => {
      if (timer !== null) clearTimeout(timer);
      observer?.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [editing, live, measureKey]);

  useEffect(() => {
    const id = focusAfterMove.current;
    if (!id) return;
    focusAfterMove.current = null;
    gripRefs.current.get(id)?.focus();
  }, [orderKey]);

  function updatePanel(updated: Panel) {
    const current = latest.current.dashboard;
    const next = {
      ...current,
      panels: current.panels.map((panel) => (panel.id === updated.id ? updated : panel)),
    };
    if (latest.current.editing) onChange?.(next);
    else onSave(next);
  }

  function savePanelText(panelId: string, text: string) {
    const current = latest.current.dashboard;
    const panel = current.panels.find((item) => item.id === panelId);
    if (!panel || panel.kind.type !== "notes" || panel.kind.text === text) return;
    const updated: Panel = { ...panel, kind: { type: "notes", text } };
    const next = {
      ...current,
      panels: current.panels.map((item) => (item.id === panelId ? updated : item)),
    };
    if (latest.current.editing) onChange?.(next);
    else onSave(next);
  }

  function removePanel(panel: Panel, index: number) {
    if (!latest.current.editing) return;
    const current = latest.current.dashboard;
    onChange?.({
      ...current,
      panels: current.panels.filter((item) => item.id !== panel.id),
    });
    if (moveModeId === panel.id) setMoveModeId(null);
    const title = titleOf(panel);
    toast?.show(`Removed \u201c${title}\u201d`, () => {
      if (!latest.current.editing) return;
      const now = latest.current.dashboard;
      if (now.panels.some((item) => item.id === panel.id)) return;
      const at = Math.min(Math.max(0, index), now.panels.length);
      const panels = [...now.panels];
      panels.splice(at, 0, panel);
      onChange?.({ ...now, panels });
    });
  }

  function panelElement(id: string): HTMLElement | null {
    const grid = gridRef.current;
    if (!grid) return null;
    for (const child of Array.from(grid.children)) {
      if (child instanceof HTMLElement && child.dataset.panelId === id) return child;
    }
    return null;
  }

  function fitPanel(panel: Panel) {
    if (panel.height == null) return;
    setAnnouncement(`Resized ${titleOf(panel)} to fit content`);
    updatePanel({ ...panel, height: null });
  }

  function stopResize(commit: boolean) {
    const drag = resizeRef.current;
    if (!drag) return;
    resizeCleanupRef.current?.();
    resizeCleanupRef.current = null;
    try {
      if (drag.handle.hasPointerCapture?.(drag.pointerId)) {
        drag.handle.releasePointerCapture(drag.pointerId);
      }
    } catch {
      // The handle may have already lost capture.
    }
    resizeRef.current = null;
    document.body.classList.remove("resizing-panel");
    setResizePreview(null);
    if (!commit || !drag.preview) return;
    const current = latest.current.dashboard;
    const panel = current.panels.find((item) => item.id === drag.panelId);
    if (!panel) return;
    if (!drag.preview.widthChanged && !drag.preview.heightChanged) return;
    const { width, height } = drag.preview;
    const updated: Panel = {
      ...panel,
      width,
      height,
      tall: false,
    };
    const parts: string[] = [];
    if (width !== panel.width) parts.push(`width ${widthLabel(width)}`);
    if (height !== panel.height) {
      parts.push(height == null ? "fit content" : `height ${height} px`);
    }
    if (parts.length > 0) setAnnouncement(`Resized ${titleOf(panel)} to ${parts.join(", ")}`);
    updatePanel(updated);
  }

  function moveResize(event: PointerEvent) {
    const drag = resizeRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
    drag.moved = true;
    const hasWidth = drag.mode === "e" || drag.mode === "w" || drag.mode === "se";
    const hasHeight = drag.mode === "s" || drag.mode === "se";
    let nextWidth = drag.panel.width;
    let nextHeight = drag.panel.height ?? null;
    if (hasWidth) {
      const base = spanWidthPx(widthColumns(drag.panel.width), drag.gridRect.width);
      const target = drag.mode === "w" ? base - dx : base + dx;
      nextWidth = snapWidthFromPx(target, drag.gridRect.width);
    }
    if (hasHeight) {
      nextHeight = snapHeight(drag.startHeight + dy);
    }
    const widthChanged = hasWidth && nextWidth !== drag.panel.width;
    const heightChanged = hasHeight && nextHeight !== drag.panel.height;
    drag.preview = {
      width: nextWidth,
      height: hasHeight ? nextHeight : (drag.panel.height ?? null),
      widthChanged,
      heightChanged,
    };
    const previewWidth = hasWidth
      ? spanWidthPx(widthColumns(nextWidth), drag.gridRect.width)
      : drag.panelRect.width;
    const previewHeight = hasHeight && nextHeight != null ? nextHeight : drag.panelRect.height;
    const left =
      drag.mode === "w"
        ? Math.max(drag.gridRect.left, drag.panelRect.right - previewWidth)
        : drag.panelRect.left;
    const labels: string[] = [];
    if (hasWidth) labels.push(widthLabel(nextWidth));
    if (hasHeight && nextHeight != null) labels.push(`${nextHeight} px`);
    setResizePreview({
      panelId: drag.panelId,
      left,
      top: drag.panelRect.top,
      width: previewWidth,
      height: previewHeight,
      label: labels.join(" · "),
    });
  }

  function startResize(
    panel: Panel,
    mode: PanelResizeMode,
    event: ReactPointerEvent<HTMLButtonElement>,
  ) {
    if (!latest.current.editing || event.button !== 0) return;
    const current = latest.current.dashboard.panels.find((item) => item.id === panel.id) ?? panel;
    const panelEl = panelElement(current.id);
    const gridEl = gridRef.current;
    if (!panelEl || !gridEl) return;
    const panelRect = panelEl.getBoundingClientRect();
    const gridRect = gridEl.getBoundingClientRect();
    if (panelRect.width <= 0 || gridRect.width <= 0) return;
    event.preventDefault();
    event.stopPropagation();
    const handle = event.currentTarget;
    try {
      handle.setPointerCapture?.(event.pointerId);
    } catch {
      // Pointer capture isn't available everywhere (such as tests).
    }
    resizeCleanupRef.current?.();
    resizeRef.current = {
      panelId: current.id,
      panel: current,
      mode,
      pointerId: event.pointerId,
      handle,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      panelRect,
      gridRect,
      startHeight: current.height ?? panelRect.height,
      preview: null,
    };
    document.body.classList.add("resizing-panel");
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey, true);
    };
    const onMove = (moveEvent: PointerEvent) => moveResize(moveEvent);
    const onUp = (upEvent: PointerEvent) => {
      if (resizeRef.current?.pointerId === upEvent.pointerId) stopResize(true);
    };
    const onCancel = (cancelEvent: PointerEvent) => {
      if (resizeRef.current?.pointerId === cancelEvent.pointerId) stopResize(false);
    };
    const onKey = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== "Escape" || !resizeRef.current) return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      keyEvent.stopImmediatePropagation();
      stopResize(false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey, true);
    resizeCleanupRef.current = cleanup;
  }

  function onResizeKeyDown(
    panel: Panel,
    mode: PanelResizeMode,
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ) {
    const hasWidth = mode === "e" || mode === "w" || mode === "se";
    const hasHeight = mode === "s" || mode === "se";
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (hasHeight && (event.key === "Delete" || event.key === "Backspace")) {
      event.preventDefault();
      fitPanel(panel);
      return;
    }
    if (hasWidth && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      const delta = event.key === "ArrowLeft" ? -1 : 1;
      const next = stepWidth(panel.width, delta);
      if (!next) {
        setAnnouncement(
          delta < 0
            ? `${titleOf(panel)} is already at the narrowest width`
            : `${titleOf(panel)} is already full width`,
        );
        return;
      }
      setAnnouncement(`Resized ${titleOf(panel)} to width ${widthLabel(next)}`);
      updatePanel({ ...panel, width: next, tall: false });
      return;
    }
    if (hasHeight && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      const element = panelElement(panel.id);
      const measured = element?.getBoundingClientRect().height ?? panel.height ?? 400;
      const base = panel.height ?? snapHeight(measured);
      const next = stepHeight(base, event.key === "ArrowDown" ? 1 : -1);
      if (panel.height === next) {
        setAnnouncement(`${titleOf(panel)} is already at ${next} px`);
        return;
      }
      setAnnouncement(`Resized ${titleOf(panel)} to height ${next} px`);
      updatePanel({ ...panel, height: next, tall: false });
    }
  }

  function endDrag() {
    if (dragTimer.current !== null) {
      clearTimeout(dragTimer.current);
      dragTimer.current = null;
    }
    dragIdRef.current = null;
    setDragId(null);
    setDrop(null);
  }

  function onGripDragStart(event: ReactDragEvent<HTMLButtonElement>, panel: Panel) {
    if (!latest.current.editing) {
      event.preventDefault();
      return;
    }
    event.stopPropagation();
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", panel.id);
      const section = event.currentTarget.closest(".panel");
      if (section instanceof HTMLElement && typeof event.dataTransfer.setDragImage === "function") {
        event.dataTransfer.setDragImage(section, 24, 20);
      }
    }
    dragIdRef.current = panel.id;
    setDrop(null);
    if (dragTimer.current !== null) clearTimeout(dragTimer.current);
    // WebKit cancels a drag when the page changes during dragstart, so the
    // visual state waits a tick while dragover/drop read the ref.
    dragTimer.current = setTimeout(() => {
      dragTimer.current = null;
      if (dragIdRef.current === panel.id) setDragId(panel.id);
    }, 0);
  }

  function onGripDragEnd() {
    endDrag();
  }

  function onPanelDragOver(event: ReactDragEvent<HTMLElement>, targetId: string) {
    const id = dragIdRef.current;
    if (!id || id === targetId) {
      if (drop) setDrop(null);
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    const box = event.currentTarget.getBoundingClientRect();
    const grid = gridRef.current?.getBoundingClientRect();
    const horizontal = grid ? box.width < grid.width * 0.8 : true;
    const after = horizontal
      ? event.clientX > box.left + box.width / 2
      : event.clientY > box.top + box.height / 2;
    if (!drop || drop.id !== targetId || drop.after !== after) {
      setDrop({ id: targetId, after });
    }
  }

  function onPanelDrop(event: ReactDragEvent<HTMLElement>, targetId: string) {
    const id = dragIdRef.current;
    if (!id) return;
    event.preventDefault();
    const after = drop && drop.id === targetId ? drop.after : false;
    endDrag();
    if (id === targetId) return;
    const current = latest.current.dashboard;
    const moved = current.panels.find((panel) => panel.id === id);
    if (!moved) return;
    const rest = current.panels.filter((panel) => panel.id !== id);
    const target = rest.findIndex((panel) => panel.id === targetId);
    if (target < 0) return;
    const at = after ? target + 1 : target;
    const panels = [...rest.slice(0, at), moved, ...rest.slice(at)];
    if (panels.every((panel, index) => panel.id === current.panels[index]?.id)) return;
    setAnnouncement(`Moved ${titleOf(moved)} to position ${at + 1} of ${panels.length}`);
    onChange?.({ ...current, panels });
  }

  function onTileDragOver(event: ReactDragEvent<HTMLButtonElement>) {
    if (!dragIdRef.current) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    if (!drop || drop.id !== DROP_END) setDrop({ id: DROP_END, after: true });
  }

  function onTileDrop(event: ReactDragEvent<HTMLButtonElement>) {
    const id = dragIdRef.current;
    if (!id) return;
    event.preventDefault();
    endDrag();
    const current = latest.current.dashboard;
    const from = current.panels.findIndex((panel) => panel.id === id);
    if (from < 0 || from === current.panels.length - 1) return;
    const moved = current.panels[from];
    if (!moved) return;
    const rest = current.panels.filter((panel) => panel.id !== id);
    const panels = [...rest, moved];
    setAnnouncement(`Moved ${titleOf(moved)} to position ${panels.length} of ${panels.length}`);
    onChange?.({ ...current, panels });
  }

  function moveByKeyboard(id: string, delta: number) {
    const current = latest.current.dashboard;
    const panels = current.panels;
    const from = panels.findIndex((panel) => panel.id === id);
    if (from < 0) return;
    const panel = panels[from];
    if (!panel) return;
    const to = from + delta;
    if (to < 0 || to >= panels.length) {
      setAnnouncement(delta < 0 ? `${titleOf(panel)} is already first` : `${titleOf(panel)} is already last`);
      return;
    }
    const next = [...panels];
    const moved = next.splice(from, 1)[0];
    if (!moved) return;
    next.splice(to, 0, moved);
    focusAfterMove.current = id;
    setAnnouncement(`Moved ${titleOf(panel)} to position ${to + 1} of ${panels.length}`);
    onChange?.({ ...current, panels: next });
  }

  function onGripKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, id: string) {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setMoveModeId((current) => (current === id ? null : id));
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setMoveModeId((current) => (current === id ? null : current));
      return;
    }
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    if (event.ctrlKey || event.metaKey) return;
    if (!event.altKey && moveModeId !== id) return;
    event.preventDefault();
    moveByKeyboard(id, event.key === "ArrowUp" ? -1 : 1);
  }

  function addPanel(type: NewPanelType) {
    const current = latest.current.dashboard;
    const panel = createPanel(type, current.panels);
    onChange?.({ ...current, panels: [...current.panels, panel] });
    setAddAnchor(null);
    if (type === "tickets") setNewFilterId(panel.id);
  }

  const newFilterPanel = newFilterId
    ? dashboard.panels.find((panel) => panel.id === newFilterId)
    : undefined;

  return (
    <div className="content">
      {saveError ? (
        <div className="tag danger dash-save-error" role="alert">
          {saveError}
        </div>
      ) : null}
      <div className="dash masonry" ref={gridRef}>
        {dashboard.panels.map((panel, index) => {
          const isMoving = editing && dragId === panel.id;
          const dropHere =
            editing && drop && drop.id === panel.id && dragId && drop.id !== dragId ? drop : null;
          const extraClass = [
            isMoving ? "moving" : "",
            dropHere ? `drop-target ${dropHere.after ? "drop-after" : "drop-before"}` : "",
          ]
            .filter(Boolean)
            .join(" ");
          const frame: PanelFrame = {
            panelId: panel.id,
            extraClass: extraClass || undefined,
            onDragOver: editing ? (event) => onPanelDragOver(event, panel.id) : undefined,
            onDrop: editing ? (event) => onPanelDrop(event, panel.id) : undefined,
            editBar: editing ? (
              <PanelEditBar
                panel={panel}
                moveMode={moveModeId === panel.id}
                gripRef={(node) => {
                  if (node) gripRefs.current.set(panel.id, node);
                  else gripRefs.current.delete(panel.id);
                }}
                onTitleChange={(title) => updatePanel({ ...panel, title })}
                onAccentChange={(accent) => updatePanel({ ...panel, accent })}
                onFit={() => fitPanel(panel)}
                onRemove={() => removePanel(panel, index)}
                onGripDragStart={(event) => onGripDragStart(event, panel)}
                onGripDragEnd={onGripDragEnd}
                onGripKeyDown={(event) => onGripKeyDown(event, panel.id)}
              />
            ) : undefined,
            resizeHandles: editing ? (
              <PanelResizeHandles
                title={titleOf(panel)}
                showLeft={firstColumn !== null && !firstColumn.has(panel.id)}
                onPointerDown={(mode, event) => startResize(panel, mode, event)}
                onKeyDown={(mode, event) => onResizeKeyDown(panel, mode, event)}
                onFit={() => fitPanel(panel)}
              />
            ) : undefined,
          };
          switch (panel.kind.type) {
            case "tickets":
              return (
                <TicketPanel
                  key={panel.id}
                  panel={panel}
                  me={me}
                  editing={editing}
                  frame={frame}
                  onOpenItem={onOpenItem}
                  onSave={(updated) => updatePanel(updated)}
                />
              );
            case "notes":
              return (
                <NotesPanel
                  key={panel.id}
                  panel={panel}
                  editing={editing}
                  frame={frame}
                  onDraftChange={editing ? updatePanel : undefined}
                  onSaveText={(text) => savePanelText(panel.id, text)}
                />
              );
            case "tempoToday":
              return (
                <TempoTodayPanel
                  key={panel.id}
                  panel={panel}
                  spaces={spaces}
                  frame={frame}
                  onOpenItem={onOpenItem}
                />
              );
            case "tempoWeek":
              return (
                <TempoWeekPanel
                  key={panel.id}
                  panel={panel}
                  frame={frame}
                  onOpenItem={onOpenItem}
                />
              );
            case "calendar":
              return <PlaceholderPanel key={panel.id} panel={panel} frame={frame} />;
            case "tasks":
              return (
                <TasksPanel
                  key={panel.id}
                  panel={panel}
                  frame={frame}
                  onOpenItem={onOpenItem}
                  onSavePanel={(updated) => updatePanel(updated)}
                />
              );
          }
        })}
        {editing ? (
          <button
            type="button"
            className={"add-tile" + (drop?.id === DROP_END ? " drop-target" : "")}
            onClick={(event) => {
              const anchor = event.currentTarget;
              setAddAnchor((current) => (current === anchor ? null : anchor));
            }}
            onDragOver={onTileDragOver}
            onDrop={onTileDrop}
          >
            <Icon name="plus" />
            Add panel
          </button>
        ) : null}
      </div>
      {editing && addAnchor ? (
        <AddPanelMenu anchor={addAnchor} onPick={addPanel} onClose={() => setAddAnchor(null)} />
      ) : null}
      {editing && newFilterPanel && newFilterPanel.kind.type === "tickets" ? (
        <FilterEditor
          key={newFilterPanel.id}
          panel={newFilterPanel}
          onClose={() => setNewFilterId(null)}
          onSave={(updated) => {
            updatePanel(updated);
            setNewFilterId(null);
          }}
        />
      ) : null}
      <span className="sr" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </span>
      {resizePreview
        ? createPortal(
            <div
              className="panel-resize-preview"
              aria-hidden="true"
              data-panel-id={resizePreview.panelId}
              style={{
                left: resizePreview.left,
                top: resizePreview.top,
                width: resizePreview.width,
                height: resizePreview.height,
              }}
            >
              <span className="panel-resize-label">{resizePreview.label}</span>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
