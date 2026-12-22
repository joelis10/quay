import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import { errorText, useSpaces, useUiState } from "../data/hooks";
import {
  buildSections,
  emptyOverlay,
  reorderSection,
  setHidden,
  type SidebarOverlay,
} from "../shell/liveSidebar";
import { Icon, Spinner } from "../ui/Icon";
import "../styles/settingsSpaces.css";

function colourStyle(colour?: string): CSSProperties | undefined {
  return colour ? ({ "--c": colour } as CSSProperties) : undefined;
}

function moveIds(ids: string[], id: string, targetId: string, after: boolean): string[] | null {
  if (id === targetId) return null;
  const rest = ids.filter((item) => item !== id);
  const target = rest.indexOf(targetId);
  if (target < 0) return null;
  const at = after ? target + 1 : target;
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

export function SpacesSettings() {
  const spaces = useSpaces();
  const [overlay, setOverlay, overlayReady] = useUiState<SidebarOverlay>("sidebar", emptyOverlay);
  const [spaceLogos, setSpaceLogos, spaceLogosReady] = useUiState<boolean>(
    "sidebarSpaceLogos",
    true,
  );
  const [query, setQuery] = useState("");
  const [dragId, setDragId] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const focusAfterMove = useRef<string | null>(null);

  const spaceData = spaces.data ?? [];
  const items = buildSections([], spaceData, overlay).find((section) => section.id === "spaces")?.items ?? [];
  const summaries = new Map(spaceData.map((summary) => [`space:${summary.space.key}`, summary]));
  const orderedIds = items.map((item) => item.id);
  const needle = query.trim().toLowerCase();
  const filterActive = needle !== "";
  const visibleRows = items.flatMap((item) => {
    const summary = summaries.get(item.id);
    if (!summary) return [];
    const original = summary.space.name;
    const label = item.label;
    const matches =
      !filterActive ||
      label.toLowerCase().includes(needle) ||
      original.toLowerCase().includes(needle) ||
      summary.space.key.toLowerCase().includes(needle);
    return matches ? [{ item, summary, label, original }] : [];
  });
  const filteredIds = visibleRows.map((row) => row.item.id);
  const total = items.length;
  const shownCount = items.filter((item) => !item.hidden).length;
  const pending = !overlayReady || (spaces.data === undefined && spaces.loading);
  const loadError =
    spaces.data === undefined && !pending && spaces.error ? errorText(spaces.error) : null;

  useEffect(() => {
    const id = focusAfterMove.current;
    if (!id) return;
    focusAfterMove.current = null;
    rowRefs.current.get(id)?.focus();
  }, [overlay]);

  const labelFor = (id: string) => items.find((item) => item.id === id)?.label ?? id;

  const toggle = (id: string, nextShown: boolean) => {
    setOverlay((previous) => setHidden(previous, [id], !nextShown));
  };

  const setFilteredHidden = (hidden: boolean) => {
    if (filteredIds.length === 0) return;
    setOverlay((previous) => setHidden(previous, filteredIds, hidden));
  };

  const moveBy = (id: string, delta: number) => {
    if (filterActive) return;
    const from = orderedIds.indexOf(id);
    if (from < 0) return;
    const to = from + delta;
    if (to < 0 || to >= orderedIds.length) {
      const label = labelFor(id);
      setAnnouncement(delta < 0 ? `${label} is already first` : `${label} is already last`);
      return;
    }
    const next = [...orderedIds];
    const moved = next.splice(from, 1)[0];
    if (!moved) return;
    next.splice(to, 0, moved);
    focusAfterMove.current = id;
    setAnnouncement(`Moved ${labelFor(id)} to position ${to + 1} of ${orderedIds.length}`);
    setOverlay((previous) => reorderSection(previous, "spaces", next));
  };

  const onRowKeyDown = (event: KeyboardEvent<HTMLLIElement>, id: string) => {
    if (filterActive) return;
    if (!event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    moveBy(id, event.key === "ArrowUp" ? -1 : 1);
  };

  const onDragStart = (event: DragEvent<HTMLLIElement>, id: string) => {
    if (filterActive) {
      event.preventDefault();
      return;
    }
    setDragId(id);
    setDrop(null);
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", id);
    }
  };

  const onDragOver = (event: DragEvent<HTMLLIElement>, targetId: string) => {
    if (filterActive || !dragId || dragId === targetId) {
      if (drop) setDrop(null);
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    const box = event.currentTarget.getBoundingClientRect();
    const after = event.clientY > box.top + box.height / 2;
    if (!drop || drop.id !== targetId || drop.after !== after) setDrop({ id: targetId, after });
  };

  const onDrop = (event: DragEvent<HTMLLIElement>, targetId: string) => {
    if (filterActive || !dragId) return;
    event.preventDefault();
    const id = dragId;
    const after = drop?.id === targetId ? drop.after : false;
    setDragId(null);
    setDrop(null);
    if (id === targetId) return;
    const next = moveIds(orderedIds, id, targetId, after);
    if (!next) return;
    const index = next.indexOf(id);
    if (index >= 0) {
      setAnnouncement(`Moved ${labelFor(id)} to position ${index + 1} of ${next.length}`);
    }
    setOverlay((previous) => reorderSection(previous, "spaces", next));
  };

  const onDragEnd = () => {
    setDragId(null);
    setDrop(null);
  };

  return (
    <section className="sb-section" aria-labelledby="sidebar-spaces-title">
      <header className="sb-heading">
        <h3 id="sidebar-spaces-title">Spaces</h3>
        <p>Choose which Spaces show, and in what order.</p>
      </header>
      <div className="box sp-box">
        <div className="opt sp-logo-opt">
          <div className="txt">
            <b>Space logos</b>
            <span>Show logos instead of colour dots</span>
          </div>
          <label className="sw">
            <input
              type="checkbox"
              checked={spaceLogos}
              disabled={!spaceLogosReady}
              aria-label="Space logos"
              onChange={(event) => setSpaceLogos(event.target.checked)}
            />
            <span />
          </label>
        </div>
        <div className="sp-tools">
          <input
            className="inp sp-filter"
            type="search"
            placeholder="Filter Spaces"
            aria-label="Filter Spaces"
            value={query}
            disabled={pending}
            onChange={(event) => {
              setQuery(event.target.value);
              setDragId(null);
              setDrop(null);
            }}
          />
          <button
            type="button"
            className="btn sm"
            disabled={pending || visibleRows.length === 0}
            title={
              filterActive
                ? `Show all ${visibleRows.length} filtered Spaces`
                : "Show all Spaces in the sidebar"
            }
            onClick={() => setFilteredHidden(false)}
          >
            {filterActive ? `Select ${visibleRows.length}` : "Select all"}
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={pending || visibleRows.length === 0}
            title={
              filterActive
                ? `Hide all ${visibleRows.length} filtered Spaces`
                : "Hide all Spaces from the sidebar"
            }
            onClick={() => setFilteredHidden(true)}
          >
            {filterActive ? `Deselect ${visibleRows.length}` : "Deselect all"}
          </button>
          <span className="sp-count">
            {pending || loadError ? null : `${shownCount} of ${total} shown`}
          </span>
        </div>

        {pending ? (
          <div className="sp-loading" role="status" aria-busy="true">
            <Spinner />
            <span>Loading Spaces</span>
          </div>
        ) : loadError ? (
          <div className="empty-state" role="alert">
            {loadError}
          </div>
        ) : total === 0 ? (
          <div className="empty-state">
            <b>No Spaces</b>
            There are no Spaces in this account.
          </div>
        ) : visibleRows.length === 0 ? (
          <div className="empty-state">No Spaces match this filter.</div>
        ) : (
          <ul className="sp-list" aria-label="Spaces in the sidebar">
            {visibleRows.map(({ item, summary, label, original }) => {
              const hidden = Boolean(item.hidden);
              const renamed = label !== original;
              const checkboxId = `sp-show-${summary.space.key}`;
              const dropClass =
                drop && drop.id === item.id && dragId && drop.id !== dragId
                  ? drop.after
                    ? " drop-after"
                    : " drop-before"
                  : "";
              const rowClass =
                "sp-row" +
                (dragId === item.id ? " dragging" : "") +
                (filterActive ? " reorder-off" : "") +
                dropClass;
              return (
                <li
                  key={item.id}
                  data-id={item.id}
                  ref={(node) => {
                    if (node) rowRefs.current.set(item.id, node);
                    else rowRefs.current.delete(item.id);
                  }}
                  className={rowClass}
                  draggable={!filterActive}
                  tabIndex={0}
                  onKeyDown={(event) => onRowKeyDown(event, item.id)}
                  onDragStart={(event) => onDragStart(event, item.id)}
                  onDragOver={(event) => onDragOver(event, item.id)}
                  onDrop={(event) => onDrop(event, item.id)}
                  onDragEnd={onDragEnd}
                >
                  <span className="sp-grip" aria-hidden="true">
                    <Icon name="grip" />
                  </span>
                  <input
                    id={checkboxId}
                    className="cb sp-check"
                    type="checkbox"
                    checked={!hidden}
                    onChange={(event) => toggle(item.id, event.target.checked)}
                  />
                  <label className="sp-label" htmlFor={checkboxId}>
                    <span
                      className="swatch"
                      style={colourStyle(item.colour ?? summary.colour)}
                    />
                    <span className="sp-names">
                      <span className="sp-name">{label}</span>
                      {renamed ? <span className="sp-orig muted">{original}</span> : null}
                    </span>
                  </label>
                  <span className="mono sp-key">{summary.space.key}</span>
                </li>
              );
            })}
          </ul>
        )}

        <p className="sp-hint">
          {filterActive
            ? "Reordering is off while the filter is active. Clear the filter to change the order."
            : "Drag a row to reorder, or focus a row and press Alt+Up or Alt+Down."}
        </p>
      </div>
      <span className="sr" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </span>
    </section>
  );
}
