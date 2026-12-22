import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  commands,
  type DndDuration,
  type NotificationPermission,
  type NotificationRule,
  type NotificationSettings,
  type Platform,
  type QuietHours,
  type SpaceSummary,
} from "../bindings";
import { useSpaces } from "../data/hooks";
import {
  useNotificationCounts,
  useNotificationPermission,
  useNotificationSettings,
} from "../notifications/hooks";
import {
  MATRIX_EVENTS,
  MATRIX_GROUPS,
  PRIORITIES,
  RULE_ACTIONS,
  SLA_ROW_REASON,
  WEEKDAYS,
  actionLabel,
  cleanRule,
  conditionsEmpty,
  dndActive,
  dndUntil,
  describeQuietHours,
  formatMinute,
  matrixApplicable,
  matrixCell,
  parseTimeInput,
  setMatrixCell,
} from "../notifications/model";
import { spaceStyle } from "../ui/colour";
import { Icon, Spinner } from "../ui/Icon";
import "../styles/notifications.css";

let ruleCounter = 1;
const EMPTY_RULES: NotificationRule[] = [];

function newRule(): NotificationRule {
  ruleCounter += 1;
  return {
    id: `rule-new-${Date.now().toString(36)}-${ruleCounter}`,
    enabled: true,
    conditions: { titleContains: [], client: null, reporterDomain: null, priority: null },
    action: "notify",
    ignoreDnd: false,
  };
}

function Modal({
  title,
  onClose,
  children,
  footer,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    try {
      if (!dialog.open && typeof dialog.showModal === "function") dialog.showModal();
    } catch {
      // Falls back to the open attribute below.
    }
    if (!dialog.open) dialog.setAttribute("open", "");
    dialog.querySelector<HTMLElement>("input, select, textarea")?.focus({ preventScroll: true });
    return () => {
      try {
        if (dialog.open && typeof dialog.close === "function") dialog.close();
      } catch {
        // Already closed.
      }
      dialog.removeAttribute("open");
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="notif-dlg"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="dlg-h">
        <h2 id={titleId}>{title}</h2>
      </div>
      <div className="dlg-b notif-dlg-b">{children}</div>
      <div className="dlg-f">{footer}</div>
    </dialog>
  );
}

function QuietHoursDialog({
  quiet,
  onClose,
  onSave,
}: {
  quiet: QuietHours;
  onClose: () => void;
  onSave: (next: QuietHours) => Promise<string | null>;
}) {
  const [days, setDays] = useState<number[]>([...quiet.days]);
  const [start, setStart] = useState(formatMinute(quiet.startMinute));
  const [end, setEnd] = useState(formatMinute(quiet.endMinute));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const toggleDay = (day: number) => {
    setDays((previous) =>
      previous.includes(day)
        ? previous.filter((item) => item !== day)
        : [...previous, day].sort((a, b) => a - b),
    );
  };

  const save = async () => {
    if (busy) return;
    if (days.length === 0) {
      setError("Choose at least one day");
      return;
    }
    const startMinute = parseTimeInput(start);
    const endMinute = parseTimeInput(end);
    if (startMinute === null || endMinute === null) {
      setError("Use 24-hour times such as 18:00");
      return;
    }
    setError(null);
    setBusy(true);
    const message = await onSave({
      ...quiet,
      days: [...days].sort((a, b) => a - b),
      startMinute,
      endMinute,
    });
    if (!alive.current) return;
    setBusy(false);
    if (message) setError(message);
    else onClose();
  };

  return (
    <Modal
      title="Quiet hours"
      onClose={onClose}
      footer={
        <>
          <p />
          <button type="button" className="btn sm" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary sm"
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => void save()}
          >
            Save quiet hours
          </button>
        </>
      }
    >
      <div className="field">
        <span className="group-h">Days</span>
        <div className="seg notif-days" role="group" aria-label="Quiet days">
          {WEEKDAYS.map((day) => {
            const active = days.includes(day.index);
            return (
              <button
                key={day.index}
                type="button"
                aria-pressed={active}
                aria-label={day.label}
                onClick={() => toggleDay(day.index)}
              >
                {day.short}
              </button>
            );
          })}
        </div>
      </div>
      <div className="notif-time-row">
        <div className="field">
          <label htmlFor="quiet-start">From</label>
          <input
            id="quiet-start"
            className="inp mono"
            inputMode="numeric"
            placeholder="18:00"
            value={start}
            onChange={(event) => setStart(event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="quiet-end">To</label>
          <input
            id="quiet-end"
            className="inp mono"
            inputMode="numeric"
            placeholder="09:00"
            value={end}
            onChange={(event) => setEnd(event.target.value)}
          />
        </div>
      </div>
      <p className="muted notif-hint">
        A window that ends earlier than it starts runs overnight. Use the same time on both
        sides for the whole day.
      </p>
      {error ? (
        <span className="tag danger" role="alert">
          {error}
        </span>
      ) : null}
    </Modal>
  );
}

function RuleDialog({
  rule,
  isNew,
  spaces,
  onClose,
  onSave,
}: {
  rule: NotificationRule;
  isNew: boolean;
  spaces: SpaceSummary[];
  onClose: () => void;
  onSave: (rule: NotificationRule) => Promise<string | null>;
}) {
  const [titleWords, setTitleWords] = useState((rule.conditions.titleContains ?? []).join(", "));
  const [client, setClient] = useState(rule.conditions.client ?? "");
  const [domain, setDomain] = useState(rule.conditions.reporterDomain ?? "");
  const [priority, setPriority] = useState(rule.conditions.priority ?? "");
  const [action, setAction] = useState(rule.action);
  const [ignoreDnd, setIgnoreDnd] = useState(Boolean(rule.ignoreDnd) && rule.action !== "mute");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const clientNames = [...new Set(spaces.map((summary) => summary.space.name))].sort((a, b) =>
    a.localeCompare(b),
  );
  if (client && !clientNames.includes(client)) clientNames.unshift(client);

  const save = async () => {
    if (busy) return;
    const next = cleanRule({
      ...rule,
      conditions: {
        titleContains: titleWords.split(",").map((word) => word.trim()).filter(Boolean),
        client: client || null,
        reporterDomain: domain || null,
        priority: priority || null,
      },
      action,
      ignoreDnd: action === "mute" ? false : ignoreDnd,
    });
    if (conditionsEmpty(next)) {
      setError("Add at least one condition");
      return;
    }
    setError(null);
    setBusy(true);
    const message = await onSave(next);
    if (!alive.current) return;
    setBusy(false);
    if (message) setError(message);
    else onClose();
  };

  return (
    <Modal
      title={isNew ? "Add rule" : "Edit rule"}
      onClose={onClose}
      footer={
        <>
          <p>First match wins.</p>
          <button type="button" className="btn sm" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary sm"
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => void save()}
          >
            Save rule
          </button>
        </>
      }
    >
      <div className="notif-rule-form">
        <div className="field">
          <label htmlFor="rule-title-words">Title contains any</label>
          <input
            id="rule-title-words"
            className="inp"
            placeholder="URGENT, P1, outage"
            value={titleWords}
            onChange={(event) => setTitleWords(event.target.value)}
          />
          <span className="muted notif-hint">Separate words with commas. Any one matches.</span>
        </div>
        <div className="notif-form-row">
          <div className="field">
            <label htmlFor="rule-client">Client is</label>
            <select
              id="rule-client"
              className="sel"
              value={client}
              onChange={(event) => setClient(event.target.value)}
            >
              <option value="">Any client</option>
              {clientNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="rule-priority">Priority is</label>
            <select
              id="rule-priority"
              className="sel"
              value={priority}
              onChange={(event) => setPriority(event.target.value)}
            >
              <option value="">Any priority</option>
              {PRIORITIES.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="field">
          <label htmlFor="rule-domain">Reporter's email domain</label>
          <input
            id="rule-domain"
            className="inp mono"
            placeholder="halden.example"
            value={domain}
            onChange={(event) => setDomain(event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="rule-action">Action</label>
          <select
            id="rule-action"
            className="sel"
            value={action}
            onChange={(event) => {
              const next = event.target.value as NotificationRule["action"];
              setAction(next);
              if (next === "mute") setIgnoreDnd(false);
            }}
          >
            {RULE_ACTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <label className="notif-check">
          <input
            type="checkbox"
            checked={ignoreDnd}
            disabled={action === "mute"}
            onChange={(event) => setIgnoreDnd(event.target.checked)}
          />
          Ignores Do not disturb
        </label>
        {error ? (
          <span className="tag danger" role="alert">
            {error}
          </span>
        ) : null}
      </div>
    </Modal>
  );
}

function RuleWhen({ rule, spaces }: { rule: NotificationRule; spaces: SpaceSummary[] }) {
  const parts: ReactNode[] = [];
  const words = rule.conditions.titleContains ?? [];
  if (words.length > 0) {
    parts.push(
      <span key="title">
        Title contains{" "}
        {words.map((word, index) => (
          <span key={`${word}-${index}`}>
            {index > 0 ? (index === words.length - 1 ? " or " : ", ") : null}
            <q>{word}</q>
          </span>
        ))}
      </span>,
    );
  }
  if (rule.conditions.client) {
    const space = spaces.find(
      (summary) =>
        summary.space.name.toLowerCase() === rule.conditions.client?.toLowerCase() ||
        summary.space.key.toLowerCase() === rule.conditions.client?.toLowerCase(),
    );
    parts.push(
      space ? (
        <span key="client">
          Client is{" "}
          <span className="client" style={spaceStyle(space.colour)}>
            {space.space.name}
          </span>
        </span>
      ) : (
        <span key="client">
          Client is <q>{rule.conditions.client}</q>
        </span>
      ),
    );
  }
  if (rule.conditions.reporterDomain) {
    parts.push(
      <span key="domain">
        Reporter is <q>@{rule.conditions.reporterDomain.replace(/^@/, "")}</q>
      </span>,
    );
  }
  if (rule.conditions.priority) {
    parts.push(
      <span key="priority">
        Priority is <q>{rule.conditions.priority}</q>
      </span>,
    );
  }
  return (
    <>
      {parts.map((part, index) => (
        <span key={index}>
          {index > 0 ? " and " : null}
          {part}
        </span>
      ))}
    </>
  );
}

function moveRule(
  rules: NotificationRule[],
  id: string,
  targetId: string,
  after: boolean,
): NotificationRule[] | null {
  if (id === targetId) return null;
  const moving = rules.find((rule) => rule.id === id);
  if (!moving) return null;
  const rest = rules.filter((rule) => rule.id !== id);
  const target = rest.findIndex((rule) => rule.id === targetId);
  if (target < 0) return null;
  const at = after ? target + 1 : target;
  return [...rest.slice(0, at), moving, ...rest.slice(at)];
}

function moveRuleBy(rules: NotificationRule[], id: string, delta: number): NotificationRule[] | null {
  const from = rules.findIndex((rule) => rule.id === id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= rules.length) return null;
  const next = [...rules];
  const [moving] = next.splice(from, 1);
  if (!moving) return null;
  next.splice(to, 0, moving);
  return next;
}

export function NotificationsSettings() {
  const { settings, error, save } = useNotificationSettings();
  const counts = useNotificationCounts();
  const permission = useNotificationPermission();
  const spaces = useSpaces();
  const [platform, setPlatform] = useState<Platform>("macos");
  const [sound, setSound] = useState(true);
  const [sending, setSending] = useState(false);
  const [testState, setTestState] = useState<
    { kind: "idle" } | { kind: "sent" } | { kind: "error"; message: string }
  >({ kind: "idle" });
  const [quietOpen, setQuietOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<{
    rule: NotificationRule;
    isNew: boolean;
  } | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const focusAfterMove = useRef<string | null>(null);
  const alive = useRef(true);
  const sendingRef = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    commands
      .appInfo()
      .then((result) => {
        if (alive.current && result.status === "ok") setPlatform(result.data.platform);
      })
      .catch(() => {});
  }, []);

  const rules = settings?.rules ?? EMPTY_RULES;

  useEffect(() => {
    const id = focusAfterMove.current;
    if (!id) return;
    focusAfterMove.current = null;
    rowRefs.current.get(id)?.focus();
  }, [rules]);

  const sendTest = useCallback(
    async (withSound?: boolean) => {
      if (sendingRef.current) return;
      sendingRef.current = true;
      setSending(true);
      setTestState({ kind: "idle" });
      const result = await commands.sendTestNotification(withSound ?? sound).catch(() => null);
      if (!alive.current) return;
      sendingRef.current = false;
      setSending(false);
      if (!result || result.status !== "ok") {
        setTestState({ kind: "error", message: "Couldn't send the test notification" });
        return;
      }
      const data = result.data;
      permission.setPermission(data.permission);
      if (data.sent) {
        setTestState({ kind: "sent" });
      } else if (data.permission === "denied" || data.permission === "notDetermined") {
        setTestState({ kind: "idle" });
      } else {
        setTestState({
          kind: "error",
          message: data.error ?? "Couldn't send the test notification",
        });
      }
    },
    [permission, sound],
  );

  if (!settings) {
    return (
      <>
        <header>
          <h2 id="notifications-title">Notifications</h2>
        </header>
        <div className="box notif-loading">
          {error ? (
            <div className="empty-state" role="alert">
              {error}
            </div>
          ) : (
            <div className="sp-loading" role="status" aria-busy="true">
              <Spinner />
              <span>Loading notifications</span>
            </div>
          )}
        </div>
      </>
    );
  }

  const update = (next: NotificationSettings) => {
    void save(next);
  };

  const toggleDnd = (enabled: boolean) => {
    setNow(Date.now());
    const next = {
      ...settings,
      dnd: {
        ...settings.dnd,
        enabled,
        until: enabled ? dndUntil(settings.dnd.duration, new Date()) : null,
      },
    };
    update(next);
  };

  const changeDndDuration = (duration: DndDuration) => {
    update({
      ...settings,
      dnd: {
        ...settings.dnd,
        duration,
        until: settings.dnd.enabled ? dndUntil(duration, new Date()) : null,
      },
    });
  };

  const saveQuiet = async (quiet: QuietHours) => {
    const result = await save({ ...settings, quietHours: quiet });
    return result.ok ? null : (result.error ?? "Couldn't save quiet hours");
  };

  const saveRule = async (next: NotificationRule) => {
    const list = editingRule?.isNew
      ? [...rules, next]
      : rules.map((rule) => (rule.id === next.id ? next : rule));
    const result = await save({ ...settings, rules: list });
    return result.ok ? null : (result.error ?? "Couldn't save the rule");
  };

  const setRules = (list: NotificationRule[]) => {
    update({ ...settings, rules: list });
  };

  const onRuleKeyDown = (event: KeyboardEvent<HTMLLIElement>, id: string) => {
    if (!event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const delta = event.key === "ArrowUp" ? -1 : 1;
    const from = rules.findIndex((rule) => rule.id === id);
    const to = from + delta;
    if (from < 0) return;
    if (to < 0 || to >= rules.length) {
      setAnnouncement(delta < 0 ? "Already first" : "Already last");
      return;
    }
    const next = moveRuleBy(rules, id, delta);
    if (!next) return;
    focusAfterMove.current = id;
    setAnnouncement(`Moved rule to position ${to + 1} of ${rules.length}`);
    setRules(next);
  };

  const onDragStart = (event: DragEvent<HTMLLIElement>, id: string) => {
    setDragId(id);
    setDrop(null);
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", id);
    }
  };

  const onDragOver = (event: DragEvent<HTMLLIElement>, targetId: string) => {
    if (!dragId || dragId === targetId) {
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
    if (!dragId) return;
    event.preventDefault();
    const id = dragId;
    const after = drop?.id === targetId ? drop.after : false;
    setDragId(null);
    setDrop(null);
    const next = moveRule(rules, id, targetId, after);
    if (!next) return;
    const index = next.findIndex((rule) => rule.id === id);
    if (index >= 0) setAnnouncement(`Moved rule to position ${index + 1} of ${next.length}`);
    setRules(next);
  };

  const onDragEnd = () => {
    setDragId(null);
    setDrop(null);
  };

  const spaceList = spaces.data ?? [];
  const quiet = settings.quietHours;
  const dndOn = dndActive(settings.dnd, now);
  const permissionState: NotificationPermission | undefined = permission.permission;
  const denied = permissionState === "denied";
  const notAsked = permissionState === "notDetermined";
  const unsupported = permissionState === "unsupported";
  const sentMessage =
    platform === "macos"
      ? "Sent. No banner? A Focus or screen sharing can hold it back; it will be in Notification Centre."
      : platform === "linux"
        ? "Sent. If nothing appeared, check your desktop's notification settings for Quay."
        : "Sent. If nothing appeared, check your notification settings for Quay.";

  const openPermissionSettings = () => {
    commands.openNotificationSettings().catch(() => {
      if (alive.current) {
        setTestState({ kind: "error", message: "Couldn't open notification settings" });
      }
    });
  };

  return (
    <>
      <header>
        <h2 id="notifications-title">Notifications</h2>
      </header>
      {error ? (
        <span className="tag warn" role="alert">
          {error}
        </span>
      ) : null}
      <div className="box">
        <div className="opt master">
          <div className="txt">
            <b>Notifications</b>
          </div>
          <label className="sw">
            <input
              type="checkbox"
              checked={settings.masterEnabled}
              aria-label="Notifications"
              onChange={(event) => update({ ...settings, masterEnabled: event.target.checked })}
            />
            <span />
          </label>
        </div>
        <div className="opt notif-test-row">
          <div className="txt">
            <b>Desktop notifications</b>
            <span>Send one through the same path as real notifications.</span>
            {unsupported ? (
              <span className="notif-perm-note" role="status">
                {platform === "macos"
                  ? "macOS only shows notifications from the Quay app, not from development builds."
                  : "Desktop notifications aren't available on this system yet."}
              </span>
            ) : denied ? (
              <span className="notif-perm-line">
                <span className="tag danger" role="status">
                  {platform === "macos"
                    ? "Notifications are turned off for Quay in System Settings"
                    : "Notifications are turned off for Quay in your notification settings"}
                </span>
                <button type="button" className="btn ghost sm" onClick={openPermissionSettings}>
                  Open Notification Settings
                </button>
              </span>
            ) : notAsked ? (
              <span className="notif-perm-note" role="status">
                {platform === "macos"
                  ? "macOS asks whether Quay may show notifications the first time you send one."
                  : "Your desktop may ask whether Quay may show notifications the first time you send one."}
              </span>
            ) : null}
          </div>
          <div className="notif-test-actions">
            <label className="notif-sound">
              <input
                type="checkbox"
                checked={sound}
                onChange={(event) => setSound(event.target.checked)}
              />
              With sound
            </label>
            <button
              type="button"
              className="btn primary sm notif-test-btn"
              disabled={sending}
              aria-busy={sending || undefined}
              onClick={() => void sendTest(sound)}
            >
              {sending ? <Spinner /> : <Icon name="bell" />}
              <span>Send test notification</span>
            </button>
          </div>
          <div className="notif-test-result" role="status" aria-live="polite">
            {testState.kind === "sent" ? (
              <span className="notif-test-ok">{sentMessage}</span>
            ) : testState.kind === "error" ? (
              <span className="tag danger">{testState.message}</span>
            ) : null}
          </div>
        </div>
        <div className="opt">
          <div className="txt">
            <b>Do not disturb</b>
          </div>
          <select
            className="sel"
            aria-label="Do not disturb duration"
            value={settings.dnd.duration}
            onChange={(event) => changeDndDuration(event.target.value as DndDuration)}
          >
            <option value="oneHour">1 hour</option>
            <option value="untilTomorrow">Until tomorrow</option>
            <option value="untilTurnedOff">Until I turn it off</option>
          </select>
          <label className="sw">
            <input
              type="checkbox"
              checked={dndOn}
              aria-label="Do not disturb"
              onChange={(event) => toggleDnd(event.target.checked)}
            />
            <span />
          </label>
        </div>
        <div className="opt">
          <div className="txt">
            <b>Quiet hours</b>
            <span>{describeQuietHours(quiet)}</span>
          </div>
          <button type="button" className="btn sm" onClick={() => setQuietOpen(true)}>
            Edit
          </button>
          <label className="sw">
            <input
              type="checkbox"
              checked={quiet.enabled}
              aria-label="Quiet hours"
              onChange={(event) =>
                update({ ...settings, quietHours: { ...quiet, enabled: event.target.checked } })
              }
            />
            <span />
          </label>
        </div>
      </div>

      <div className="block">
        <h3>Events</h3>
        <div className="box notif-matrix-box">
          <table className="notif-matrix">
            <thead>
              <tr>
                <th />
                {MATRIX_GROUPS.map((group) => (
                  <th key={group.id} className="c">
                    {group.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {MATRIX_EVENTS.map((event) => {
                const sla = event.id === "slaDueIn30Min";
                return (
                  <tr key={event.id} className={sla ? "notif-sla-row" : undefined}>
                    <th scope="row">{event.label}</th>
                    {MATRIX_GROUPS.map((group) => {
                      if (!matrixApplicable(event.id, group.id)) {
                        return (
                          <td key={group.id} className="c">
                            <span className="na" aria-hidden="true">
                              –
                            </span>
                          </td>
                        );
                      }
                      return (
                        <td key={group.id} className="c">
                          <input
                            type="checkbox"
                            className="cb"
                            checked={matrixCell(settings.matrix, event.id, group.id)}
                            disabled={sla}
                            title={sla ? SLA_ROW_REASON : undefined}
                            aria-label={`${event.label} for ${group.label}${
                              sla ? ` (${SLA_ROW_REASON})` : ""
                            }`}
                            onChange={(input) =>
                              update({
                                ...settings,
                                matrix: setMatrixCell(
                                  settings.matrix,
                                  event.id,
                                  group.id,
                                  input.target.checked,
                                ),
                              })
                            }
                          />
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="notif-matrix-note">
            {SLA_ROW_REASON}, so SLA due notifications are off for now.
          </p>
        </div>
      </div>

      <div className="block">
        <h3>Rules</h3>
        <p>First match wins.</p>
        <div className="box notif-rules-box">
          {rules.length === 0 ? (
            <div className="empty-state">No rules yet. The event matrix above decides.</div>
          ) : (
            <ol className="rules" aria-label="Notification rules">
              {rules.map((rule) => {
                const dropClass =
                  drop && drop.id === rule.id && dragId && drop.id !== dragId
                    ? drop.after
                      ? " drop-after"
                      : " drop-before"
                    : "";
                const rowClass =
                  "rule" + (dragId === rule.id ? " dragging" : "") + dropClass;
                return (
                  <li
                    key={rule.id}
                    data-rule-id={rule.id}
                    ref={(node) => {
                      if (node) rowRefs.current.set(rule.id, node);
                      else rowRefs.current.delete(rule.id);
                    }}
                    className={rowClass}
                    draggable
                    tabIndex={0}
                    onKeyDown={(event) => onRuleKeyDown(event, rule.id)}
                    onDragStart={(event) => onDragStart(event, rule.id)}
                    onDragOver={(event) => onDragOver(event, rule.id)}
                    onDrop={(event) => onDrop(event, rule.id)}
                    onDragEnd={onDragEnd}
                  >
                    <span className="rule-grip" aria-hidden="true">
                      <Icon name="grip" />
                    </span>
                    <div>
                      <div className="when">
                        <RuleWhen rule={rule} spaces={spaceList} />
                      </div>
                      <div className="then">{actionLabel(rule.action)}</div>
                    </div>
                    {rule.ignoreDnd && rule.action !== "mute" ? (
                      <span className="tag danger">Ignores Do not disturb</span>
                    ) : (
                      <span />
                    )}
                    <div className="rule-actions">
                      <button
                        type="button"
                        className="btn ghost sm"
                        aria-label="Edit rule"
                        onClick={() => setEditingRule({ rule, isNew: false })}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn ghost sm"
                        aria-label="Delete rule"
                        onClick={() => setRules(rules.filter((item) => item.id !== rule.id))}
                      >
                        Delete
                      </button>
                    </div>
                    <label className="sw">
                      <input
                        type="checkbox"
                        checked={rule.enabled}
                        aria-label="Enable rule"
                        onChange={(event) =>
                          setRules(
                            rules.map((item) =>
                              item.id === rule.id
                                ? { ...item, enabled: event.target.checked }
                                : item,
                            ),
                          )
                        }
                      />
                      <span />
                    </label>
                  </li>
                );
              })}
            </ol>
          )}
          <div className="box-f">
            <p>{counts.counts.mutedToday} muted today</p>
            <button
              type="button"
              className="btn sm"
              disabled={sending}
              onClick={() => void sendTest(false)}
            >
              Test
            </button>
            <button
              type="button"
              className="btn primary sm"
              onClick={() => setEditingRule({ rule: newRule(), isNew: true })}
            >
              Add rule
            </button>
          </div>
        </div>
      </div>

      <span className="sr" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </span>

      {quietOpen ? (
        <QuietHoursDialog
          quiet={quiet}
          onClose={() => setQuietOpen(false)}
          onSave={saveQuiet}
        />
      ) : null}
      {editingRule ? (
        <RuleDialog
          key={`${editingRule.rule.id}-${editingRule.isNew ? "new" : "edit"}`}
          rule={editingRule.rule}
          isNew={editingRule.isNew}
          spaces={spaceList}
          onClose={() => setEditingRule(null)}
          onSave={saveRule}
        />
      ) : null}
    </>
  );
}
