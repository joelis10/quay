import { Avatar } from "../ui/Avatar";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  defaultSpaceListFilters,
  defaultSortDirection,
  SPACE_LIST_COLUMNS,
  SPACE_SEARCH_DEBOUNCE_MS,
  SPACE_SORT_FIELDS,
  SPACE_LIST_PAGE_SIZE,
  useSpaceIssueTypes,
  useSpaceListPrefs,
  useSpaceStatuses,
  useSpaceTickets,
  type SpaceListColumn,
} from "./useSpaceTickets";
import { useStuckHeader } from "./useStuckHeader";
import type {
  AssigneeFilter,
  SpaceSortField,
  SpaceSummary,
  SpaceTicketRow,
  Status,
  UserRef,
} from "../bindings";
import { statusColour } from "../dashboard/TicketPanel";
import { usePotDrag } from "../actions/PotsHost";
import { PageHeader } from "../shell/AppShell";
import { formatFullTime, formatInitials, formatRelativeTime } from "../ticket/format";
import { Icon, Spinner } from "../ui/Icon";
import { SpaceLogo } from "../ui/SpaceLogo";
import { spaceStyle } from "../ui/colour";
import "../styles/spaceList.css";
import { swapClass, useSwapFade } from "../ui/useSwapFade";
import { SkeletonBar, SKELETON_WIDTHS, skeletonWidth } from "../ui/Skeleton";

const FALLBACK_COLOUR = "#6b7480";

const COLUMN_LABELS: Record<SpaceListColumn, string> = {
  key: "Key",
  summary: "Summary",
  status: "Status",
  assignee: "Assignee",
  priority: "Priority",
  type: "Type",
  reporter: "Reporter",
  updated: "Updated",
  created: "Created",
};

const COLUMN_SORT: Partial<Record<SpaceListColumn, SpaceSortField>> = {
  key: "key",
  summary: "summary",
  status: "status",
  assignee: "assignee",
  priority: "priority",
  type: "type",
  updated: "updated",
  created: "created",
};

const ASSIGNEE_OPTIONS: { value: AssigneeFilter; label: string }[] = [
  { value: "anyone", label: "Anyone" },
  { value: "me", label: "Me" },
  { value: "unassigned", label: "Unassigned" },
];

function formatNumber(value: number): string {
  return value.toLocaleString("en-GB");
}

function isoTime(at: number): string | undefined {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function namesSummary(names: string[]): string {
  if (names.length === 0) return "Any";
  if (names.length === 1) return names[0] ?? "Any";
  return `${names.length} selected`;
}

/** Names for a filter menu: deduped ignoring case, "Task" and "task" are one. */
function sameName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function optionLabel(name: string, count: number | null): string | undefined {
  return count === null ? undefined : `${name}, ${count} ${count === 1 ? "ticket" : "tickets"}`;
}

const STATUS_GROUPS: { category: Status["category"]; label: string }[] = [
  { category: "toDo", label: "To do" },
  { category: "inProgress", label: "In progress" },
  { category: "done", label: "Done" },
];

function StatusPill({ status }: { status: Status }) {
  return (
    <span
      className="sl-pill"
      style={{ "--sc": statusColour(status) } as CSSProperties}
      title={status.name}
    >
      {status.name}
    </span>
  );
}

function AssigneeCell({ assignee, me }: { assignee: UserRef | null | undefined; me: string }) {
  if (!assignee) {
    return (
      <span className="sl-assignee">
        <span className="av empty" aria-hidden="true" />
        <span className="sl-muted">Unassigned</span>
      </span>
    );
  }
  const isMe = assignee.accountId === me;
  return (
    <span className="sl-assignee" title={assignee.displayName}>
      <Avatar
        className={isMe ? "av me" : "av"}
        label={isMe ? "ME" : formatInitials(assignee.displayName)}
        url={assignee.avatarUrl}
      />
      <span className="sl-assignee-name">{assignee.displayName}</span>
    </span>
  );
}

function TimeCell({ at, now }: { at: number; now: number }) {
  return (
    <time className="sl-time" dateTime={isoTime(at)} title={formatFullTime(at)}>
      {formatRelativeTime(at, now)}
    </time>
  );
}

type TicketRowProps = {
  row: SpaceTicketRow;
  columns: Set<SpaceListColumn>;
  spaceKey: string;
  spaceName: string;
  colour: string;
  me: string;
  now: number;
  onOpen: (key: string) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLTableRowElement>, key: string) => void;
  /** Position in the list; the first rows rise in one after another when they appear. */
  index: number;
};


/**
 * Placeholder rows, the same height as real ones, while the first page loads.
 * A soft wave runs diagonally through the bars (`--r` row, `--col` column).
 */
function SkeletonRows({ columns }: { columns: readonly string[] }) {
  return (
    <>
      {SKELETON_WIDTHS.map((_, index) => {
        const width = skeletonWidth(index);
        return (
          <tr
            key={index}
            className="sl-skel-row skel-show"
            aria-hidden="true"
            style={{ "--r": index } as CSSProperties}
          >
            {columns.map((column, at) => (
              <td key={column} className={`col-${column}`}>
                <SkeletonBar
                  className="sl-skel"
                  col={at}
                  width={column === "summary" ? `${width}%` : `${40 + (width % 45)}%`}
                />
              </td>
            ))}
          </tr>
        );
      })}
    </>
  );
}

function TicketRow({
  row,
  columns,
  spaceKey,
  spaceName,
  colour,
  me,
  now,
  onOpen,
  onKeyDown,
  index,
}: TicketRowProps) {
  // Decided when the row appears, so a row that later moves up doesn't replay it.
  // The whole first page rises in, so every row on screen does, however tall the
  // window; rows from Load more appear at once.
  const [reveal] = useState(() => (index < SPACE_LIST_PAGE_SIZE ? index : null));
  // After a quick action or a status change, changed cells fade from old to new.
  const summary = useSwapFade(row.summary, row.summary);
  const status = useSwapFade(row.status, `${row.status.id}:${row.status.name}`);
  const assignee = useSwapFade(row.assignee, row.assignee?.accountId ?? "");
  const priority = useSwapFade(row.priority, row.priority ? `${row.priority.id}:${row.priority.name}` : "");
  const reporter = useSwapFade(row.reporter, row.reporter?.accountId ?? "");
  const updated = useSwapFade(row.updated, String(row.updated));
  const { rowProps, isDragging } = usePotDrag({
    key: row.key,
    summary: row.summary,
    spaceKey,
    spaceName,
    colour,
  });
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTableRowElement>) => {
    rowProps.onKeyDown(event);
    if (event.defaultPrevented) return;
    onKeyDown(event, row.key);
  };

  return (
    <tr
      className={
        "sl-row" + (reveal !== null ? " sl-in" : "") + (isDragging ? " dragging" : "")
      }
      style={reveal !== null ? ({ "--i": reveal } as CSSProperties) : undefined}
      data-key={row.key}
      tabIndex={0}
      {...rowProps}
      onClick={() => onOpen(row.key)}
      onKeyDown={handleKeyDown}
    >
      {columns.has("key") ? (
        <td className="col-key">
          <span className="key" style={spaceStyle(colour)}>
            {row.key}
          </span>
        </td>
      ) : null}
      {columns.has("summary") ? (
        <td className={"col-summary" + swapClass(summary.phase)}>
          <span className="sl-summary" title={summary.shown}>
            {summary.shown}
          </span>
        </td>
      ) : null}
      {columns.has("status") ? (
        <td className={"col-status" + swapClass(status.phase)}>
          <StatusPill status={status.shown} />
        </td>
      ) : null}
      {columns.has("assignee") ? (
        <td className={"col-assignee" + swapClass(assignee.phase)}>
          <AssigneeCell assignee={assignee.shown} me={me} />
        </td>
      ) : null}
      {columns.has("priority") ? (
        <td className={"col-priority" + swapClass(priority.phase)}>
          {priority.shown ? (
            <span className="sl-priority">{priority.shown.name}</span>
          ) : (
            <span className="sl-muted">None</span>
          )}
        </td>
      ) : null}
      {columns.has("type") ? (
        <td className="col-type">
          {row.issueType ? (
            <span className="sl-type" title={row.issueType}>
              {row.issueType}
            </span>
          ) : (
            <span className="sl-muted">None</span>
          )}
        </td>
      ) : null}
      {columns.has("reporter") ? (
        <td className={"col-reporter" + swapClass(reporter.phase)}>
          {reporter.shown ? (
            <span className="sl-person" title={reporter.shown.displayName}>
              {reporter.shown.displayName}
            </span>
          ) : (
            <span className="sl-muted">None</span>
          )}
        </td>
      ) : null}
      {columns.has("updated") ? (
        <td className={"col-updated" + swapClass(updated.phase)}>
          <TimeCell at={updated.shown} now={now} />
        </td>
      ) : null}
      {columns.has("created") ? (
        <td className="col-created">
          <TimeCell at={row.created} now={now} />
        </td>
      ) : null}
    </tr>
  );
}

export type SpaceViewProps = {
  spaceKey: string;
  space?: SpaceSummary;
  me: string;
  onOpenItem: (id: string) => void;
};

type OpenMenu = "status" | "type" | "columns" | null;

export function SpaceView({ spaceKey, space, me, onOpenItem }: SpaceViewProps) {
  const { prefs, updatePrefs, ready } = useSpaceListPrefs();
  const tickets = useSpaceTickets(spaceKey, prefs.filters, prefs.sort, ready);
  // Fresh counts each time the Status or Type menu opens.
  const [menuOpens, setMenuOpens] = useState(0);
  const spaceTypes = useSpaceIssueTypes(spaceKey, prefs.filters, ready, menuOpens);
  const spaceStatuses = useSpaceStatuses(spaceKey, prefs.filters, ready, menuOpens);
  const [menu, setMenu] = useState<OpenMenu>(null);
  const [searchDraft, setSearchDraft] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [stuckMarkerRef, headerStuck] = useStuckHeader<HTMLDivElement>();
  const tbodyRef = useRef<HTMLTableSectionElement>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hydratedRef = useRef(false);
  const statusMenuId = useId();
  const typeMenuId = useId();
  const columnsMenuId = useId();

  useEffect(() => {
    if (!ready || hydratedRef.current) return;
    hydratedRef.current = true;
    setSearchDraft(prefs.filters.text);
  }, [ready, prefs.filters.text]);

  useEffect(() => {
    return () => {
      if (searchTimer.current !== null) {
        clearTimeout(searchTimer.current);
        searchTimer.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (menu === null) return;
    // Anywhere outside the open menu and its button closes it, including the
    // rest of the toolbar. Capture phase: the window's drag region stops
    // mousedown from bubbling on the title bar.
    const onPointerDown = (event: MouseEvent) => {
      const wrap = toolbarRef.current
        ?.querySelector('.sl-tool[aria-expanded="true"]')
        ?.closest(".sl-menu-wrap");
      if (!wrap || !wrap.contains(event.target as Node)) setMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenu(null);
    };
    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menu]);

  const columns = useMemo(() => new Set(prefs.columns), [prefs.columns]);

  // The Space's statuses under their categories, with counts. Statuses with
  // no matching tickets are left out unless ticked. Before the Space's
  // statuses load (or if they can't be), the loaded rows' statuses.
  const statusGroups = useMemo(() => {
    const ticked = prefs.filters.statuses;
    const isTicked = (name: string) => ticked.some((value) => sameName(value, name));
    const options: { name: string; status: Status | null; count: number | null }[] = [];
    const add = (name: string, status: Status | null, count: number | null) => {
      if (name.trim() && !options.some((option) => sameName(option.name, name))) options.push({ name, status, count });
    };
    for (const { status, count } of spaceStatuses) {
      if (count > 0 || isTicked(status.name)) add(status.name, status, count);
    }
    if (spaceStatuses.length === 0) tickets.rows.forEach((row) => add(row.status.name, row.status, null));
    ticked.forEach((name) => add(name, null, null));
    const groups = STATUS_GROUPS.map(({ category, label }) => ({
      label,
      options: options.filter((option) => option.status?.category === category),
    }));
    groups.push({ label: "Other", options: options.filter((option) => !option.status) });
    return groups.filter((group) => group.options.length > 0);
  }, [spaceStatuses, tickets.rows, prefs.filters.statuses]);

  const typeOptions = useMemo(() => {
    // Keyed by lower case, so "Task" from the Space and "task" in a saved
    // filter are one option. Types with no matching tickets are left out,
    // unless ticked, so they can be unticked.
    const options = new Map<string, { name: string; count: number | null }>();
    const add = (type: string | null | undefined, count: number | null) => {
      const name = type?.trim();
      if (name && !options.has(name.toLowerCase())) options.set(name.toLowerCase(), { name, count });
    };
    const ticked = new Set(prefs.filters.issueTypes.map((type) => type.trim().toLowerCase()));
    for (const type of spaceTypes) {
      if (type.count > 0 || ticked.has(type.name.trim().toLowerCase())) add(type.name, type.count);
    }
    // Before the Space's types load (or if they can't be), the loaded rows' types.
    if (spaceTypes.length === 0) tickets.rows.forEach((row) => add(row.issueType, null));
    prefs.filters.issueTypes.forEach((type) => add(type, null));
    return [...options.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [spaceTypes, tickets.rows, prefs.filters.issueTypes]);

  const onSearchChange = (value: string) => {
    setSearchDraft(value);
    if (searchTimer.current !== null) clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => {
      searchTimer.current = null;
      updatePrefs((current) => ({
        ...current,
        filters: { ...current.filters, text: value },
      }));
    }, SPACE_SEARCH_DEBOUNCE_MS);
  };

  const clearFilters = () => {
    if (searchTimer.current !== null) {
      clearTimeout(searchTimer.current);
      searchTimer.current = null;
    }
    hydratedRef.current = true;
    setSearchDraft("");
    updatePrefs((current) => ({ ...current, filters: defaultSpaceListFilters() }));
  };

  const toggleStatus = (name: string) => {
    updatePrefs((current) => {
      const selected = current.filters.statuses;
      const next = selected.some((value) => sameName(value, name))
        ? selected.filter((value) => !sameName(value, name))
        : [...selected, name];
      return { ...current, filters: { ...current.filters, statuses: next } };
    });
  };

  const toggleType = (type: string) => {
    updatePrefs((current) => {
      const selected = current.filters.issueTypes;
      const exists = selected.some((value) => value.toLowerCase() === type.toLowerCase());
      const next = exists
        ? selected.filter((value) => value.toLowerCase() !== type.toLowerCase())
        : [...selected, type];
      return { ...current, filters: { ...current.filters, issueTypes: next } };
    });
  };

  const setAssignee = (value: string) => {
    const assignee: AssigneeFilter =
      value === "me" || value === "unassigned" ? value : "anyone";
    updatePrefs((current) => ({
      ...current,
      filters: { ...current.filters, assignee },
    }));
  };

  const changeSortField = (value: string) => {
    const field = SPACE_SORT_FIELDS.find((option) => option.value === value)?.value;
    if (!field) return;
    updatePrefs((current) => ({
      ...current,
      sort: {
        field,
        direction:
          current.sort.field === field ? current.sort.direction : defaultSortDirection(field),
      },
    }));
  };

  const toggleDirection = () => {
    updatePrefs((current) => ({
      ...current,
      sort: {
        field: current.sort.field,
        direction: current.sort.direction === "asc" ? "desc" : "asc",
      },
    }));
  };

  const toggleColumnSort = (field: SpaceSortField) => {
    updatePrefs((current) => {
      if (current.sort.field === field) {
        return {
          ...current,
          sort: {
            field,
            direction: current.sort.direction === "asc" ? "desc" : "asc",
          },
        };
      }
      return { ...current, sort: { field, direction: defaultSortDirection(field) } };
    });
  };

  const toggleColumn = (column: SpaceListColumn) => {
    if (column === "key" || column === "summary") return;
    updatePrefs((current) => {
      const has = current.columns.includes(column);
      const next = has
        ? current.columns.filter((value) => value !== column)
        : [...current.columns, column];
      return { ...current, columns: next };
    });
  };

  const openRow = useCallback(
    (key: string) => {
      onOpenItem(`ticket:${key}`);
    },
    [onOpenItem],
  );

  const onRowKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTableRowElement>, key: string) => {
      if (event.key === "Enter") {
        event.preventDefault();
        openRow(key);
        return;
      }
      if (
        event.key !== "ArrowDown" &&
        event.key !== "ArrowUp" &&
        event.key !== "Home" &&
        event.key !== "End"
      ) {
        return;
      }
      const body = tbodyRef.current;
      if (!body) return;
      const rows = Array.from(body.querySelectorAll<HTMLTableRowElement>("tr.sl-row"));
      const index = rows.indexOf(event.currentTarget);
      if (index < 0 || rows.length === 0) return;
      let nextIndex = index;
      if (event.key === "ArrowDown") nextIndex = Math.min(rows.length - 1, index + 1);
      else if (event.key === "ArrowUp") nextIndex = Math.max(0, index - 1);
      else if (event.key === "Home") nextIndex = 0;
      else if (event.key === "End") nextIndex = rows.length - 1;
      if (nextIndex === index) return;
      event.preventDefault();
      rows[nextIndex]?.focus();
    },
    [openRow],
  );

  const colour = space?.colour ?? FALLBACK_COLOUR;
  const spaceName = space?.space.name ?? spaceKey;
  const visibleColumns = SPACE_LIST_COLUMNS.filter((column) => columns.has(column));
  const statusLabel = namesSummary(prefs.filters.statuses);
  const typeLabel = namesSummary(prefs.filters.issueTypes);
  const countLabel =
    tickets.rows.length === 0
      ? !tickets.loading && !tickets.error && !tickets.hasMore
        ? "0 loaded"
        : ""
      : tickets.hasMore
        ? `${formatNumber(tickets.rows.length)} loaded`
        : `All ${formatNumber(tickets.rows.length)} loaded`;

  const rootStyle = spaceStyle(colour);
  const logoLetter = (space?.space.name ?? spaceKey).trim().slice(0, 1).toUpperCase() || "?";

  const header = (
    <PageHeader tint={colour}>
      <div className="sl-head">
        <div className="sl-r1">
          <SpaceLogo
            className="sl-logo"
            spaceKey={space?.space.key ?? spaceKey}
            fallback={logoLetter}
          />
          <h1 className="sl-space" title={spaceName}>
            {spaceName}
          </h1>
          <span className="spacer" />
          <span className="sl-count" aria-live="polite">
            {countLabel}
          </span>
          <button
            type="button"
            className="btn ghost icon sm sl-refresh"
            aria-label="Refresh"
            title="Refresh"
            aria-busy={tickets.loading || undefined}
            disabled={!ready || tickets.loading}
            data-tauri-drag-region="false"
            onClick={tickets.reload}
          >
            {tickets.loading ? <Spinner /> : <Icon name="refresh" />}
          </button>
        </div>
        <div
          className="sl-r2"
          role="toolbar"
          aria-label="Ticket list controls"
          ref={toolbarRef}
          data-tauri-drag-region="false"
        >
          <div className="sl-menu-wrap">
            <button
              type="button"
              className={"sl-tool" + (prefs.filters.statuses.length > 0 ? " active" : "")}
              aria-haspopup="true"
              aria-expanded={menu === "status"}
              aria-controls={statusMenuId}
              title={`Status: ${prefs.filters.statuses.join(", ") || "Any status"}`}
              data-tauri-drag-region="false"
              onClick={() => {
                if (menu !== "status") setMenuOpens((count) => count + 1);
                setMenu(menu === "status" ? null : "status");
              }}
            >
              <span>Status</span>
              <b>{statusLabel}</b>
              <Icon name="down" />
            </button>
            {menu === "status" ? (
              <div className="sl-menu" id={statusMenuId} role="group" aria-label="Status" data-tauri-drag-region="false">
                {statusGroups.length === 0 ? (
                  <div className="sl-menu-empty">No statuses loaded yet</div>
                ) : (
                  statusGroups.map((group) => (
                    <div key={group.label} className="sl-menu-group" role="group" aria-label={group.label}>
                      <div className="sl-menu-title">{group.label}</div>
                      {group.options.map(({ name, status, count }) => (
                        <label key={name} className="sl-check">
                          <input
                            className="cb"
                            type="checkbox"
                            checked={prefs.filters.statuses.some((value) => sameName(value, name))}
                            aria-label={optionLabel(name, count)}
                            data-tauri-drag-region="false"
                            onChange={() => toggleStatus(name)}
                          />
                          {status ? <StatusPill status={status} /> : <span>{name}</span>}
                          {count !== null ? (
                            <span className="sl-check-count" aria-hidden="true">
                              {count}
                            </span>
                          ) : null}
                        </label>
                      ))}
                    </div>
                  ))
                )}
              </div>
            ) : null}
          </div>

          <label className="sl-select-wrap">
            <span className="sr">Assignee</span>
            <select
              className="sel sl-sel"
              aria-label="Assignee"
              value={prefs.filters.assignee}
              data-tauri-drag-region="false"
              onChange={(event) => setAssignee(event.target.value)}
            >
              {ASSIGNEE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>

          <div className="sl-menu-wrap">
            <button
              type="button"
              className={"sl-tool" + (prefs.filters.issueTypes.length > 0 ? " active" : "")}
              aria-haspopup="true"
              aria-expanded={menu === "type"}
              aria-controls={typeMenuId}
              title={`Type: ${prefs.filters.issueTypes.join(", ") || "Any issue type"}`}
              data-tauri-drag-region="false"
              onClick={() => {
                if (menu !== "type") setMenuOpens((count) => count + 1);
                setMenu(menu === "type" ? null : "type");
              }}
            >
              <span>Type</span>
              <b>{typeLabel}</b>
              <Icon name="down" />
            </button>
            {menu === "type" ? (
              <div className="sl-menu" id={typeMenuId} role="group" aria-label="Issue type" data-tauri-drag-region="false">
                <div className="sl-menu-title">Type</div>
                {typeOptions.length === 0 ? (
                  <div className="sl-menu-empty">No types loaded yet</div>
                ) : (
                  typeOptions.map(({ name, count }) => (
                    <label key={name} className="sl-check">
                      <input
                        className="cb"
                        type="checkbox"
                        checked={prefs.filters.issueTypes.some(
                          (value) => value.toLowerCase() === name.toLowerCase(),
                        )}
                        aria-label={optionLabel(name, count)}
                        data-tauri-drag-region="false"
                        onChange={() => toggleType(name)}
                      />
                      <span>{name}</span>
                      {count !== null ? (
                        <span className="sl-check-count" aria-hidden="true">
                          {count}
                        </span>
                      ) : null}
                    </label>
                  ))
                )}
              </div>
            ) : null}
          </div>

          <div className="sl-sort">
            <Icon name="sort" />
            <select
              className="sel sl-sel"
              aria-label="Sort by"
              value={prefs.sort.field}
              data-tauri-drag-region="false"
              onChange={(event) => changeSortField(event.target.value)}
            >
              {SPACE_SORT_FIELDS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className={
                "btn ghost icon sm sl-dir" + (prefs.sort.direction === "asc" ? " asc" : "")
              }
              aria-label={prefs.sort.direction === "asc" ? "Sort ascending" : "Sort descending"}
              title={prefs.sort.direction === "asc" ? "Sort ascending" : "Sort descending"}
              data-tauri-drag-region="false"
              onClick={toggleDirection}
            >
              <Icon name="down" />
            </button>
          </div>

          <div className="sl-menu-wrap">
            <button
              type="button"
              className="sl-tool"
              aria-haspopup="true"
              aria-expanded={menu === "columns"}
              aria-controls={columnsMenuId}
              data-tauri-drag-region="false"
              onClick={() => setMenu(menu === "columns" ? null : "columns")}
            >
              <Icon name="layout" />
              <span>Columns</span>
            </button>
            {menu === "columns" ? (
              <div
                className="sl-menu sl-menu-right"
                id={columnsMenuId}
                role="group"
                aria-label="Columns"
                data-tauri-drag-region="false"
              >
                <div className="sl-menu-title">Columns</div>
                {SPACE_LIST_COLUMNS.map((column) => {
                  const locked = column === "key" || column === "summary";
                  return (
                    <label key={column} className={locked ? "sl-check locked" : "sl-check"}>
                      <input
                        className="cb"
                        type="checkbox"
                        checked={columns.has(column)}
                        disabled={locked}
                        data-tauri-drag-region="false"
                        onChange={() => toggleColumn(column)}
                      />
                      <span>{COLUMN_LABELS[column]}</span>
                    </label>
                  );
                })}
              </div>
            ) : null}
          </div>

          <div className="sl-search">
            <Icon name="search" />
            <input
              type="search"
              aria-label="Search tickets"
              placeholder="Search tickets"
              value={searchDraft}
              disabled={!ready}
              data-tauri-drag-region="false"
              onChange={(event) => onSearchChange(event.target.value)}
            />
          </div>
        </div>
      </div>
    </PageHeader>
  );

  return (
    <div className="content sl-content" style={rootStyle}>
      {header}
      <div className="space-view">
        {tickets.error ? (
          <div className="sl-error" role="alert">
            <span>{tickets.error}</span>
            <button type="button" className="btn sm" onClick={tickets.retry}>
              Retry
            </button>
          </div>
        ) : null}

        <div ref={stuckMarkerRef} className="sl-stuck-marker" aria-hidden="true" />
        <div
          className={"sl-card" + (headerStuck ? " header-stuck" : "")}
          aria-busy={tickets.loading || tickets.loadingMore || undefined}
        >
          <table
            className="sl-table"
            aria-label={`Tickets in ${spaceName}`}
            // Key column fits SPACE-12345 for this Space, so it never jumps as pages load.
            // The loading wave takes the Space's colour.
            style={{ "--sl-key-chars": spaceKey.length + 6, "--space": colour } as CSSProperties}
          >
            <thead>
              <tr>
                {visibleColumns.map((column) => {
                  const sortField = COLUMN_SORT[column];
                  const active = sortField !== undefined && prefs.sort.field === sortField;
                  const ariaSort =
                    sortField !== undefined
                      ? active
                        ? prefs.sort.direction === "asc"
                          ? "ascending"
                          : "descending"
                        : "none"
                      : undefined;
                  return (
                    <th
                      key={column}
                      scope="col"
                      className={`col-${column}`}
                      aria-sort={ariaSort}
                    >
                      {sortField ? (
                        <button
                          type="button"
                          className={"sl-th-btn" + (active ? " active" : "")}
                          onClick={() => toggleColumnSort(sortField)}
                        >
                          <span>{COLUMN_LABELS[column]}</span>
                          <span
                            className={
                              "sl-th-ico" + (active ? ` ${prefs.sort.direction}` : "")
                            }
                            aria-hidden="true"
                          >
                            <Icon name={active ? "down" : "sort"} />
                          </span>
                        </button>
                      ) : (
                        <span className="sl-th-label">{COLUMN_LABELS[column]}</span>
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody ref={tbodyRef}>
              {tickets.loading && !tickets.error && tickets.rows.length === 0 ? (
                <SkeletonRows columns={visibleColumns} />
              ) : null}
              {tickets.rows.map((row, index) => (
                <TicketRow
                  key={row.key}
                  index={index}
                  row={row}
                  columns={columns}
                  spaceKey={spaceKey}
                  spaceName={spaceName}
                  colour={colour}
                  me={me}
                  now={now}
                  onOpen={openRow}
                  onKeyDown={onRowKeyDown}
                />
              ))}
            </tbody>
          </table>

          {!tickets.loading && !tickets.error && tickets.rows.length === 0 ? (
            <div className="sl-empty">
              <p>No tickets match these filters</p>
              <button type="button" className="btn sm" onClick={clearFilters}>
                Clear filters
              </button>
            </div>
          ) : null}

          {tickets.hasMore ? (
            <div className="sl-more">
              <button
                type="button"
                className="btn"
                disabled={tickets.loadingMore}
                aria-busy={tickets.loadingMore || undefined}
                onClick={tickets.loadMore}
              >
                {tickets.loadingMore ? (
                  <>
                    <Spinner />
                    Loading
                  </>
                ) : (
                  "Load more"
                )}
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
