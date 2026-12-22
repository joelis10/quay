import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  commands,
  type CommandError,
  type GoogleConnection,
  type GoogleTask,
  type GoogleTaskList,
  type Panel,
} from "../bindings";
import { useCacheChanged } from "../data/hooks";
import { framedClassName, panelHeadingId, panelStyle, type PanelFrame } from "./layout";
import { settingsId } from "../settings/sections";
import { useToast } from "../shell/Toast";
import { Icon, Spinner } from "../ui/Icon";
import { localDate } from "../tempo/format";
import "../styles/integrations.css";
import { sortByName } from "../ui/format";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export type DueInfo = { label: string; overdue: boolean };

/**
 * Google Tasks due dates are date-only values stored at UTC midnight, so read
 * them with UTC getters and compare them with the machine's local today.
 */
export function dueInfo(due: number, now: Date = new Date()): DueInfo {
  const date = new Date(due);
  if (Number.isNaN(date.getTime())) return { label: "", overdue: false };
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const key = `${year}-${pad2(month)}-${pad2(day)}`;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const todayKey = localDate(today);
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  if (key === todayKey) return { label: "Today", overdue: false };
  if (key === localDate(tomorrow)) return { label: "Tomorrow", overdue: false };
  const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()] ?? "";
  const monthName = MONTHS[month - 1] ?? "";
  const sameYear = year === today.getFullYear();
  return {
    label: sameYear ? `${weekday} ${day} ${monthName}` : `${weekday} ${day} ${monthName} ${year}`,
    overdue: key < todayKey,
  };
}

function asCommandError(e: unknown): CommandError {
  if (e && typeof e === "object" && "kind" in e) return e as CommandError;
  return { kind: "network", message: e instanceof Error ? e.message : "" };
}

function errorText(error: CommandError): string {
  if ("message" in error && typeof error.message === "string" && error.message !== "") {
    return error.message;
  }
  return "Something went wrong";
}

type ListsState = {
  tick: number;
  lists: GoogleTaskList[] | null;
  error: string | null;
};

type TaskState = {
  listId: string | null;
  tick: number;
  tasks: GoogleTask[] | null;
  error: string | null;
};

export function TasksPanel({
  panel,
  frame,
  onOpenItem,
  onSavePanel,
}: {
  panel: Panel;
  frame?: PanelFrame;
  onOpenItem?: (id: string) => void;
  onSavePanel?: (panel: Panel) => void;
}) {
  const toast = useToast();
  const headingId = panelHeadingId(panel);
  const storedListId = panel.kind.type === "tasks" ? (panel.kind.listId ?? null) : null;
  const [connection, setConnection] = useState<GoogleConnection | null | undefined>(undefined);
  const [listsState, setListsState] = useState<ListsState>({ tick: -1, lists: null, error: null });
  const [taskState, setTaskState] = useState<TaskState>({
    listId: null,
    tick: -1,
    tasks: null,
    error: null,
  });
  const [selection, setSelection] = useState<{ from: string | null; value: string | null }>({
    from: storedListId,
    value: storedListId,
  });
  const [pendingIds, setPendingIds] = useState<Set<string>>(() => new Set());
  const [tick, setTick] = useState(0);
  const [now] = useState(() => Date.now());
  const liveRef = useRef(true);

  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);

  useCacheChanged((change) => {
    if (change.integrations) setTick((value) => value + 1);
  });

  // Connection state, from the cache metadata.
  useEffect(() => {
    let live = true;
    commands
      .googleConnection()
      .then((result) => {
        if (!live) return;
        setConnection(result.status === "ok" ? result.data : null);
      })
      .catch(() => {
        if (live) setConnection(null);
      });
    return () => {
      live = false;
    };
  }, [tick]);

  const connected = connection != null && !connection.needsSignIn;
  const localListId = selection.from === storedListId ? selection.value : storedListId;
  const activeListId = localListId ?? listsState.lists?.[0]?.id ?? null;

  // Task lists, once connected.
  useEffect(() => {
    if (!connected) return;
    let live = true;
    commands
      .googleTaskLists()
      .then((result) => {
        if (!live) return;
        if (result.status === "ok") {
          setListsState({ tick, lists: result.data, error: null });
        } else {
          setListsState({ tick, lists: null, error: errorText(result.error) });
        }
      })
      .catch((error: unknown) => {
        if (!live) return;
        setListsState({ tick, lists: null, error: errorText(asCommandError(error)) });
      });
    return () => {
      live = false;
    };
  }, [connected, tick]);

  // Tasks for the chosen list.
  useEffect(() => {
    if (!connected || !activeListId) return;
    let live = true;
    const listId = activeListId;
    commands
      .googleTasks(listId)
      .then((result) => {
        if (!live) return;
        if (result.status === "ok") {
          setTaskState({ listId, tick, tasks: result.data, error: null });
        } else {
          setTaskState({ listId, tick, tasks: null, error: errorText(result.error) });
        }
      })
      .catch((error: unknown) => {
        if (!live) return;
        setTaskState({ listId, tick, tasks: null, error: errorText(asCommandError(error)) });
      });
    return () => {
      live = false;
    };
  }, [connected, activeListId, tick]);

  const lists = connected ? listsState.lists : null;
  const listsLoading = connected && listsState.tick !== tick;
  const listsError = connected && listsState.tick === tick ? listsState.error : null;
  const tasks =
    connected && activeListId && taskState.listId === activeListId ? taskState.tasks : null;
  const tasksLoading =
    connected &&
    activeListId != null &&
    (taskState.listId !== activeListId || taskState.tick !== tick);
  const tasksError =
    connected && activeListId && taskState.listId === activeListId && taskState.tick === tick
      ? taskState.error
      : null;

  const chooseList = (listId: string) => {
    setSelection({ from: storedListId, value: listId });
    if (panel.kind.type === "tasks" && onSavePanel) {
      onSavePanel({ ...panel, kind: { type: "tasks", listId } });
    }
  };

  const openSettings = () => {
    onOpenItem?.(settingsId("accounts"));
  };

  const toggleTask = async (task: GoogleTask) => {
    if (pendingIds.has(task.id)) return;
    const nextCompleted = !task.completed;
    const previousCompleted = task.completed;
    const listId = task.listId;
    setPendingIds((current) => new Set(current).add(task.id));
    setTaskState((current) =>
      current.listId === listId && current.tasks
        ? {
            ...current,
            tasks: current.tasks.map((item) =>
              item.id === task.id ? { ...item, completed: nextCompleted } : item,
            ),
          }
        : current,
    );
    const result = await commands
      .setTaskCompleted(task.listId, task.id, nextCompleted)
      .catch((error: unknown) => ({ status: "error" as const, error: asCommandError(error) }));
    if (!liveRef.current) return;
    setPendingIds((current) => {
      const next = new Set(current);
      next.delete(task.id);
      return next;
    });
    if (result.status === "ok") {
      setTaskState((current) =>
        current.listId === listId && current.tasks
          ? {
              ...current,
              tasks: current.tasks.map((item) => (item.id === task.id ? result.data : item)),
            }
          : current,
      );
      return;
    }
    setTaskState((current) =>
      current.listId === listId && current.tasks
        ? {
            ...current,
            tasks: current.tasks.map((item) =>
              item.id === task.id ? { ...item, completed: previousCompleted } : item,
            ),
          }
        : current,
    );
    toast.show(nextCompleted ? "Couldn't mark the task as done" : "Couldn't mark the task as not done");
  };

  const showSpinner = connected && (listsLoading || tasksLoading);
  const panelHeading = {
    className: framedClassName(panel, frame),
    style: panelStyle(panel),
    headingId,
    panelId: frame?.panelId,
    editBar: frame?.editBar,
    onDragOver: frame?.onDragOver,
    onDrop: frame?.onDrop,
    resizeHandles: frame?.resizeHandles,
  };

  let body: ReactNode;
  if (connection === undefined) {
    body = <div className="tasks-body is-loading" aria-busy="true" />;
  } else if (!connected) {
    body = (
      <div className="tasks-empty">
        <span>{connection?.needsSignIn ? "Sign in again" : "Not connected"}</span>
        <button type="button" className="btn sm" disabled={!onOpenItem} onClick={openSettings}>
          {connection?.needsSignIn ? "Open Settings" : "Connect Google Tasks"}
        </button>
      </div>
    );
  } else if (listsError) {
    body = (
      <div className="tasks-empty">
        <span>{listsError}</span>
      </div>
    );
  } else if (lists === null) {
    body = <div className="tasks-body is-loading" aria-busy="true" />;
  } else if (lists.length === 0) {
    body = (
      <div className="tasks-empty">
        <span>No task lists</span>
      </div>
    );
  } else if (tasksError) {
    body = (
      <div className="tasks-empty">
        <span>{tasksError}</span>
      </div>
    );
  } else if (tasks === null) {
    body = <div className="tasks-body is-loading" aria-busy="true" />;
  } else if (tasks.length === 0) {
    body = (
      <div className="tasks-empty">
        <span>Nothing here</span>
      </div>
    );
  } else {
    body = (
      <ul className="tasks-list">
        {tasks.map((task) => {
          const due = task.due != null ? dueInfo(task.due, new Date(now)) : null;
          const pending = pendingIds.has(task.id);
          return (
            <li key={task.id} className={task.completed ? "tasks-row done" : "tasks-row"}>
              <input
                className="cb"
                type="checkbox"
                checked={task.completed}
                disabled={pending}
                aria-label={task.completed ? `Mark ${task.title} as not done` : `Mark ${task.title} as done`}
                onChange={() => void toggleTask(task)}
              />
              <div className="tasks-main">
                <span className="tasks-title" title={task.title}>
                  {task.title}
                </span>
                {task.notes ? (
                  <span className="tasks-notes" title={task.notes}>
                    {task.notes}
                  </span>
                ) : null}
              </div>
              {due ? (
                <span className={due.overdue ? "tasks-due overdue" : "tasks-due"}>{due.label}</span>
              ) : (
                <span className="tasks-due" aria-hidden="true" />
              )}
              {task.webViewLink ? (
                <button
                  type="button"
                  className="btn ghost icon sm tasks-link"
                  aria-label={`Open ${task.title} in Google Tasks`}
                  title="Open in Google Tasks"
                  onClick={() => {
                    void commands.openExternal(task.webViewLink ?? "").catch(() => {});
                  }}
                >
                  <Icon name="out" />
                </button>
              ) : (
                <span className="tasks-link" aria-hidden="true" />
              )}
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <section
      className={panelHeading.className}
      style={panelHeading.style}
      aria-labelledby={panelHeading.headingId}
      data-panel-id={panelHeading.panelId}
      onDragOver={panelHeading.onDragOver}
      onDrop={panelHeading.onDrop}
    >
      {panelHeading.editBar}
      <div className="panel-h">
        <h2 id={panelHeading.headingId}>{panel.title}</h2>
        <div className="panel-tools">
          {connected ? (
            <div className="tasks-picker-wrap">
              <span className="tasks-spin" aria-hidden="true">
                {showSpinner ? <Spinner /> : null}
              </span>
              {lists && lists.length > 0 ? (
                <select
                  className="sel tasks-picker"
                  aria-label="Task list"
                  value={activeListId ?? ""}
                  onChange={(event) => chooseList(event.target.value)}
                >
                  {sortByName(lists, (list) => list.title).map((list) => (
                    <option key={list.id} value={list.id}>
                      {list.title}
                    </option>
                  ))}
                </select>
              ) : (
                <select className="sel tasks-picker" aria-label="Task list" disabled>
                  <option>{lists === null ? "Loading lists" : "No lists"}</option>
                </select>
              )}
            </div>
          ) : null}
        </div>
      </div>
      {body}
      {panelHeading.resizeHandles}
    </section>
  );
}
