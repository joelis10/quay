import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  commands,
  events,
  type AssigneeFilter,
  type CommandError,
  type SortDirection,
  type SpaceFilters,
  type SpaceSort,
  type SpaceIssueType,
  type SpaceStatus,
  type SpaceSortField,
  type SpaceTicketRow,
  type StatusCategory,
} from "../bindings";
import { errorText, useUiState } from "../data/hooks";

export const SPACE_LIST_COLUMNS = [
  "key",
  "summary",
  "status",
  "assignee",
  "priority",
  "type",
  "reporter",
  "updated",
  "created",
] as const;

export type SpaceListColumn = (typeof SPACE_LIST_COLUMNS)[number];

export const DEFAULT_SPACE_LIST_COLUMNS: SpaceListColumn[] = [
  "key",
  "summary",
  "status",
  "assignee",
  "priority",
  "updated",
];

export const SPACE_SORT_FIELDS: { value: SpaceSortField; label: string }[] = [
  { value: "key", label: "Key" },
  { value: "summary", label: "Summary" },
  { value: "status", label: "Status" },
  { value: "assignee", label: "Assignee" },
  { value: "priority", label: "Priority" },
  { value: "type", label: "Type" },
  { value: "created", label: "Created" },
  { value: "updated", label: "Updated" },
];

export const STATUS_CATEGORY_OPTIONS: { value: StatusCategory; label: string }[] = [
  { value: "toDo", label: "To do" },
  { value: "inProgress", label: "In progress" },
  { value: "done", label: "Done" },
];

export const SPACE_LIST_PAGE_SIZE = 50;
export const SPACE_SEARCH_DEBOUNCE_MS = 250;

const SORT_FIELD_VALUES = new Set<string>(SPACE_SORT_FIELDS.map((field) => field.value));

export type SpaceListFilters = {
  /** Status names; empty means any status. */
  statuses: string[];
  assignee: AssigneeFilter;
  issueTypes: string[];
  text: string;
};

export type SpaceListSort = {
  field: SpaceSortField;
  direction: SortDirection;
};

export type SpaceListPrefs = {
  columns: SpaceListColumn[];
  sort: SpaceListSort;
  filters: SpaceListFilters;
};

export function defaultSpaceListFilters(): SpaceListFilters {
  return { statuses: [], assignee: "anyone", issueTypes: [], text: "" };
}

export function defaultSortDirection(field: SpaceSortField): SortDirection {
  return field === "updated" || field === "created" ? "desc" : "asc";
}

export const DEFAULT_SPACE_LIST_PREFS: SpaceListPrefs = {
  columns: DEFAULT_SPACE_LIST_COLUMNS,
  sort: { field: "updated", direction: "desc" },
  filters: defaultSpaceListFilters(),
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Trimmed, non-empty names, deduped ignoring case. */
function cleanNames(raw: unknown): string[] {
  const names: string[] = [];
  if (!Array.isArray(raw)) return names;
  for (const value of raw) {
    if (typeof value !== "string") continue;
    const cleaned = value.trim();
    if (cleaned.length > 0 && !names.some((existing) => existing.toLowerCase() === cleaned.toLowerCase())) {
      names.push(cleaned);
    }
  }
  return names;
}

/** Keeps stored preferences usable even if they were saved by an older build. */
export function normaliseSpaceListPrefs(raw: unknown): SpaceListPrefs {
  const record = asRecord(raw);

  let columns: SpaceListColumn[];
  if (Array.isArray(record.columns)) {
    const selected = new Set<SpaceListColumn>(["key", "summary"]);
    for (const value of record.columns) {
      if (typeof value === "string" && (SPACE_LIST_COLUMNS as readonly string[]).includes(value)) {
        selected.add(value as SpaceListColumn);
      }
    }
    columns = SPACE_LIST_COLUMNS.filter((column) => selected.has(column));
  } else {
    columns = [...DEFAULT_SPACE_LIST_COLUMNS];
  }

  const rawSort = asRecord(record.sort);
  const field =
    typeof rawSort.field === "string" && SORT_FIELD_VALUES.has(rawSort.field)
      ? (rawSort.field as SpaceSortField)
      : "updated";
  const direction: SortDirection =
    rawSort.direction === "asc" || rawSort.direction === "desc"
      ? rawSort.direction
      : defaultSortDirection(field);

  const rawFilters = asRecord(record.filters);
  // Older builds filtered by status category; that filter isn't carried over.
  const statuses = cleanNames(rawFilters.statuses);
  const assignee: AssigneeFilter =
    rawFilters.assignee === "me" || rawFilters.assignee === "unassigned"
      ? rawFilters.assignee
      : "anyone";
  const issueTypes = cleanNames(rawFilters.issueTypes);
  const text = typeof rawFilters.text === "string" ? rawFilters.text : "";

  return {
    columns,
    sort: { field, direction },
    filters: { statuses, assignee, issueTypes, text },
  };
}

export function useSpaceListPrefs(): {
  prefs: SpaceListPrefs;
  updatePrefs: (update: (current: SpaceListPrefs) => SpaceListPrefs) => void;
  ready: boolean;
} {
  const [stored, setStored, ready] = useUiState<unknown>("spaceList", DEFAULT_SPACE_LIST_PREFS);
  const prefs = useMemo(() => normaliseSpaceListPrefs(stored), [stored]);
  const updatePrefs = useCallback(
    (update: (current: SpaceListPrefs) => SpaceListPrefs) => {
      setStored((previous: unknown) =>
        normaliseSpaceListPrefs(update(normaliseSpaceListPrefs(previous))),
      );
    },
    [setStored],
  );
  return { prefs, updatePrefs, ready };
}

function asCommandError(error: unknown): CommandError {
  if (error && typeof error === "object" && "kind" in error) return error as CommandError;
  return { kind: "network", message: error instanceof Error ? error.message : "" };
}

function commandFilters(filters: SpaceListFilters): SpaceFilters {
  const text = filters.text.trim();
  return {
    statusCategories: [],
    statuses: filters.statuses,
    assignee: filters.assignee,
    issueTypes: filters.issueTypes,
    text: text.length > 0 ? text : null,
  };
}

function commandSort(sort: SpaceListSort): SpaceSort {
  return { field: sort.field, direction: sort.direction };
}

type LoadState = {
  rows: SpaceTicketRow[];
  nextToken: string | null;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  errorFromMore: boolean;
};

export type SpaceTicketsResult = LoadState & {
  hasMore: boolean;
  reload: () => void;
  retry: () => void;
  loadMore: () => void;
};

const INITIAL_STATE: LoadState = {
  rows: [],
  nextToken: null,
  loading: true,
  loadingMore: false,
  error: null,
  errorFromMore: false,
};

export function useSpaceTickets(
  spaceKey: string,
  filters: SpaceListFilters,
  sort: SpaceListSort,
  enabled = true,
): SpaceTicketsResult {
  const [state, setState] = useState<LoadState>(INITIAL_STATE);
  const [reloadNonce, setReloadNonce] = useState(0);
  const stateRef = useRef(state);

  const queryKey = JSON.stringify([spaceKey, filters, sort]);
  const paramsRef = useRef({ spaceKey, filters, sort });

  useEffect(() => {
    stateRef.current = state;
  });
  useEffect(() => {
    paramsRef.current = { spaceKey, filters, sort };
  });

  const aliveRef = useRef(true);
  const seqRef = useRef(0);
  const queryKeyRef = useRef<string | null>(null);
  const nextTokenRef = useRef<string | null>(null);
  const loadingRef = useRef(true);
  const loadingMoreRef = useRef(false);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      seqRef.current += 1;
    };
  }, []);

  // A ticket on screen changed (a quick action, a status change, a sync):
  // patch its row from the cache instead of searching Jira again.
  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | null = null;
    const subscription = Promise.resolve(
      events.cacheChanged.listen((event) => {
        if (!live) return;
        const onScreen = new Set(stateRef.current.rows.map((row) => row.key));
        const keys = [...new Set(event.payload.keys ?? [])].filter((key) => onScreen.has(key));
        for (const key of keys) {
          commands
            .ticket(key)
            .then((result) => {
              if (!live || !aliveRef.current) return;
              if (result.status !== "ok" || !result.data) return;
              const issue = result.data.issue;
              setState((previous) => ({
                ...previous,
                rows: previous.rows.map((row) =>
                  row.key === issue.key
                    ? {
                        ...row,
                        summary: issue.summary,
                        status: issue.status,
                        assignee: issue.assignee ?? null,
                        priority: issue.priority ?? null,
                        reporter: issue.reporter ?? null,
                        updated: issue.updated,
                      }
                    : row,
                ),
              }));
            })
            .catch(() => {});
        }
      }),
    );
    subscription
      .then((fn) => {
        if (typeof fn !== "function") return;
        if (live) unlisten = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      live = false;
      unlisten?.();
      unlisten = null;
    };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const seq = ++seqRef.current;
    const params = paramsRef.current;
    const queryChanged = queryKeyRef.current !== queryKey;
    queryKeyRef.current = queryKey;
    loadingRef.current = true;
    loadingMoreRef.current = false;
    nextTokenRef.current = null;

    setState((previous) => ({
      rows: queryChanged ? [] : previous.rows,
      nextToken: null,
      loading: true,
      loadingMore: false,
      error: null,
      errorFromMore: false,
    }));

    commands
      .spaceTickets(
        params.spaceKey,
        commandFilters(params.filters),
        commandSort(params.sort),
        null,
        SPACE_LIST_PAGE_SIZE,
      )
      .then((result) => {
        if (!aliveRef.current || seq !== seqRef.current) return;
        loadingRef.current = false;
        if (result.status === "ok") {
          nextTokenRef.current = result.data.nextPageToken ?? null;
          setState({
            rows: result.data.rows,
            nextToken: result.data.nextPageToken ?? null,
            loading: false,
            loadingMore: false,
            error: null,
            errorFromMore: false,
          });
        } else {
          nextTokenRef.current = null;
          setState((previous) => ({
            ...previous,
            nextToken: null,
            loading: false,
            loadingMore: false,
            error: errorText(result.error),
            errorFromMore: false,
          }));
        }
      })
      .catch((reason: unknown) => {
        if (!aliveRef.current || seq !== seqRef.current) return;
        loadingRef.current = false;
        nextTokenRef.current = null;
        setState((previous) => ({
          ...previous,
          nextToken: null,
          loading: false,
          loadingMore: false,
          error: errorText(asCommandError(reason)),
          errorFromMore: false,
        }));
      });
  }, [queryKey, enabled, reloadNonce]);

  const loadMore = useCallback(() => {
    const token = nextTokenRef.current;
    if (token === null || loadingRef.current || loadingMoreRef.current) return;
    const seq = seqRef.current;
    const params = paramsRef.current;
    loadingMoreRef.current = true;
    setState((previous) => ({
      ...previous,
      loadingMore: true,
      error: null,
      errorFromMore: false,
    }));

    const fail = (message: string) => {
      loadingMoreRef.current = false;
      setState((previous) => ({
        ...previous,
        loadingMore: false,
        error: message,
        errorFromMore: true,
      }));
    };

    commands
      .spaceTickets(
        params.spaceKey,
        commandFilters(params.filters),
        commandSort(params.sort),
        token,
        SPACE_LIST_PAGE_SIZE,
      )
      .then((result) => {
        if (!aliveRef.current || seq !== seqRef.current) return;
        loadingMoreRef.current = false;
        if (result.status === "ok") {
          nextTokenRef.current = result.data.nextPageToken ?? null;
          setState((previous) => {
            const seen = new Set(previous.rows.map((row) => row.key));
            const extra = result.data.rows.filter((row) => !seen.has(row.key));
            return {
              ...previous,
              rows: [...previous.rows, ...extra],
              nextToken: result.data.nextPageToken ?? null,
              loadingMore: false,
              error: null,
              errorFromMore: false,
            };
          });
        } else {
          fail(errorText(result.error));
        }
      })
      .catch((reason: unknown) => {
        if (!aliveRef.current || seq !== seqRef.current) return;
        fail(errorText(asCommandError(reason)));
      });
  }, []);

  const reload = useCallback(() => {
    setReloadNonce((value) => value + 1);
  }, []);

  const retry = useCallback(() => {
    if (stateRef.current.errorFromMore && nextTokenRef.current !== null) {
      loadMore();
    } else {
      setReloadNonce((value) => value + 1);
    }
  }, [loadMore]);

  return {
    ...state,
    hasMore: state.nextToken !== null,
    reload,
    retry,
    loadMore,
  };
}

type Facet<T> = { key: string; items: T[] };

/**
 * A Space's values for one filter with how many tickets match the list's
 * other filters (`filters` arrives with this one already cleared). Refetched
 * when those change and whenever `refreshKey` changes; the previous counts
 * stay up meanwhile. Empty until first loaded or if the lookup fails.
 */
function useFacet<T>(
  fetch: (spaceKey: string, filters: SpaceFilters) => Promise<{ status: "ok"; data: T[] } | { status: "error" }>,
  spaceKey: string,
  filters: SpaceListFilters,
  ready: boolean,
  refreshKey: number,
): readonly T[] {
  const [loaded, setLoaded] = useState<Facet<T> | null>(null);
  const queryKey = JSON.stringify(commandFilters(filters));
  const fetchRef = useRef(fetch);
  useEffect(() => {
    fetchRef.current = fetch;
  });
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    fetchRef
      .current(spaceKey, JSON.parse(queryKey) as SpaceFilters)
      .then((result) => {
        if (!cancelled && result.status === "ok") setLoaded({ key: spaceKey, items: result.data });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [spaceKey, queryKey, ready, refreshKey]);
  return loaded?.key === spaceKey ? loaded.items : (EMPTY as readonly T[]);
}

const EMPTY: readonly never[] = [];

/**
 * Every issue type in the Space with its count, for the Type menu, so
 * ticking one doesn't hide the others (the loaded rows are already filtered
 * by type).
 */
export function useSpaceIssueTypes(
  spaceKey: string,
  filters: SpaceListFilters,
  ready: boolean,
  refreshKey: number,
): readonly SpaceIssueType[] {
  return useFacet(commands.spaceIssueTypes, spaceKey, { ...filters, issueTypes: [] }, ready, refreshKey);
}

/** Every status in the Space with its count, for the Status menu. */
export function useSpaceStatuses(
  spaceKey: string,
  filters: SpaceListFilters,
  ready: boolean,
  refreshKey: number,
): readonly SpaceStatus[] {
  return useFacet(commands.spaceStatuses, spaceKey, { ...filters, statuses: [] }, ready, refreshKey);
}
