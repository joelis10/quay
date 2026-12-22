import {
  useEffect,
  useId,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  commands,
  type CustomFieldKind,
  type CustomFieldValue,
  type Ticket,
  type TicketField,
  type UserRef,
} from "../bindings";
import { useUiState } from "../data/hooks";
import { Avatar } from "../ui/Avatar";
import { Icon, Spinner } from "../ui/Icon";
import { commandErrorMessage, runCommand } from "./actions/errors";
import { adfPlainText } from "./editor/convert";
import { showUndo, useAliveRef, usePeopleSearch, useRowLock, type Toast } from "./fieldHelpers";
import { formatDueDate, formatFullTime, formatInitials } from "./format";
import { SidebarPopover } from "./SidebarPopover";
import { publishTicketUpdate } from "./ticketUpdates";
import "../styles/ticketFields.css";

export type CustomFieldEntry = {
  id: string;
  name: string;
  kind: CustomFieldKind;
  value: CustomFieldValue | undefined;
  metaField: TicketField | undefined;
  editable: boolean;
};

export function parseCustomValue(raw: string | undefined): unknown {
  if (raw === undefined) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export function customValueHasContent(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "string") return value.trim() !== "";
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type PersonValue = { accountId: string; displayName: string; avatarUrl: string | null };

function personFromValue(value: unknown): PersonValue | null {
  if (!isRecord(value)) return null;
  const accountId = typeof value.accountId === "string" ? value.accountId : "";
  if (accountId === "") return null;
  const displayName =
    typeof value.displayName === "string" && value.displayName.trim() !== ""
      ? value.displayName
      : accountId;
  let avatarUrl = typeof value.avatarUrl === "string" ? value.avatarUrl : null;
  if (!avatarUrl && isRecord(value.avatarUrls)) {
    const urls = value.avatarUrls;
    avatarUrl = typeof urls["48x48"] === "string" ? urls["48x48"] : null;
  }
  return { accountId, displayName, avatarUrl };
}

function optionLabel(value: unknown, field: TicketField | undefined): string | null {
  if (!isRecord(value)) return null;
  const id = typeof value.id === "string" ? value.id : "";
  const raw =
    typeof value.value === "string"
      ? value.value
      : typeof value.name === "string"
        ? value.name
        : "";
  if (field && id !== "") {
    const match = field.allowedValues.find((choice) => choice.id === id);
    if (match) return match.name;
  }
  return raw !== "" ? raw : id !== "" ? id : null;
}

function selectLabel(value: unknown, field: TicketField | undefined): string | null {
  return optionLabel(value, field);
}

function multiOptionLabels(value: unknown, field: TicketField | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => optionLabel(item, field))
    .filter((label): label is string => label !== null && label !== "");
}

function objectNames(value: unknown): string[] {
  const items = Array.isArray(value) ? value : value === null ? [] : [value];
  const out: string[] = [];
  for (const item of items) {
    if (typeof item === "string" && item.trim() !== "") out.push(item);
    else if (isRecord(item)) {
      const label =
        typeof item.name === "string"
          ? item.name
          : typeof item.value === "string"
            ? item.value
            : typeof item.id === "string"
              ? item.id
              : "";
      if (label !== "") out.push(label);
    }
  }
  return out;
}

function paragraphText(value: unknown): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const text = adfPlainText(parsed);
        if (text !== "") return text;
      } catch {
        // Plain string that happens to start with a brace.
      }
    }
    return value;
  }
  if (value !== null && typeof value === "object") {
    const text = adfPlainText(value);
    if (text !== "") return text;
  }
  return typeof value === "string" ? value : "";
}

function cascadingText(value: unknown): string {
  if (!isRecord(value)) return "";
  const parent =
    typeof value.value === "string"
      ? value.value
      : typeof value.name === "string"
        ? value.name
        : "";
  const childValue = isRecord(value.child) ? value.child : null;
  const child =
    childValue && typeof childValue.value === "string"
      ? childValue.value
      : childValue && typeof childValue.name === "string"
        ? childValue.name
        : "";
  if (parent !== "" && child !== "") return `${parent} / ${child}`;
  return parent || child;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function pad3(value: number): string {
  return String(value).padStart(3, "0");
}

/**
 * Parses a Jira date-time explicitly. Jira returns
 * `yyyy-MM-dd'T'HH:mm:ss.SSS+0000` (no colon in the offset), which WebKit's
 * `new Date()` doesn't reliably parse, so parse the parts by hand.
 */
export function parseJiraDateTimeMs(raw: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?([+-])(\d{2}):?(\d{2})$/.exec(
    raw.trim(),
  );
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const millis = Number((match[7] ?? "0").padEnd(3, "0"));
  const sign = match[8] === "-" ? -1 : 1;
  const offsetHours = Number(match[9]);
  const offsetMinutes = Number(match[10]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHours > 23 ||
    offsetMinutes > 59
  ) {
    return null;
  }
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  const check = new Date(utc);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return utc - sign * (offsetHours * 60 + offsetMinutes) * 60_000;
}

function isoToLocalInput(raw: string): string {
  const at = parseJiraDateTimeMs(raw);
  if (at === null) return "";
  const date = new Date(at);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/**
 * Emits Atlassian REST v3's documented form:
 * `yyyy-MM-dd'T'HH:mm:ss.SSS±HHMM` (for example `2027-03-04T10:15:00.000+0000`).
 * <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-fields/>
 */
function localInputToJiraDateTime(raw: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(raw);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? "0");
  const date = new Date(year, month, day, hour, minute, second);
  if (Number.isNaN(date.getTime())) return null;
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute
  ) {
    return null;
  }
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absolute = Math.abs(offsetMinutes);
  const offset = `${sign}${pad2(Math.floor(absolute / 60))}${pad2(absolute % 60)}`;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}.${pad3(date.getMilliseconds())}${offset}`;
}

function formatDateTime(raw: string): string {
  const at = parseJiraDateTimeMs(raw);
  if (at === null) return raw;
  return formatFullTime(at);
}

function safeHttpHref(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function ExternalValueLink({ raw }: { raw: string }) {
  const href = safeHttpHref(raw);
  if (href === null) return <>{raw}</>;
  return (
    <a
      className="mf-link"
      href={href}
      onClick={(event) => {
        event.preventDefault();
        void commands.openExternal(href).catch(() => {});
      }}
    >
      {raw}
    </a>
  );
}

function personAvatar(person: PersonValue, className = "av sm"): ReactNode {
  return (
    <Avatar
      className={className}
      label={formatInitials(person.displayName)}
      url={person.avatarUrl}
    />
  );
}

function ValueDisplay({
  kind,
  value,
  field,
}: {
  kind: CustomFieldKind;
  value: unknown;
  field: TicketField | undefined;
}) {
  if (kind === "user") {
    const person = personFromValue(value);
    if (!person) return <span className="muted">None</span>;
    return (
      <span className="dl-person">
        {personAvatar(person)}
        <span>{person.displayName}</span>
      </span>
    );
  }
  if (kind === "multiUser") {
    const people = Array.isArray(value)
      ? value.map(personFromValue).filter((person): person is PersonValue => person !== null)
      : [];
    if (people.length === 0) return <span className="muted">None</span>;
    return (
      <>
        {people.map((person) => (
          <span className="dl-person" key={person.accountId}>
            {personAvatar(person)}
            <span>{person.displayName}</span>
          </span>
        ))}
      </>
    );
  }
  if (kind === "select") {
    const label = selectLabel(value, field);
    return label ? label : <span className="muted">None</span>;
  }
  if (kind === "multiSelect") {
    const labels = multiOptionLabels(value, field);
    if (labels.length === 0) return <span className="muted">None</span>;
    return (
      <>
        {labels.map((label) => (
          <span className="chip dl-chip" key={label}>
            {label}
          </span>
        ))}
      </>
    );
  }
  if (kind === "labels") {
    const labels = Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : [];
    if (labels.length === 0) return <span className="muted">None</span>;
    return (
      <>
        {labels.map((label) => (
          <span className="chip dl-chip" key={label}>
            {label}
          </span>
        ))}
      </>
    );
  }
  if (kind === "paragraph") {
    const text = paragraphText(value);
    if (text.trim() === "") return <span className="muted">None</span>;
    return <span className="mf-paragraph">{text}</span>;
  }
  if (kind === "cascading") {
    const text = cascadingText(value);
    return text !== "" ? text : <span className="muted">None</span>;
  }
  if (kind === "versions" || kind === "groups") {
    const names = objectNames(value);
    if (names.length === 0) return <span className="muted">None</span>;
    return (
      <>
        {names.map((name) => (
          <span className="chip dl-chip" key={name}>
            {name}
          </span>
        ))}
      </>
    );
  }
  if (value === null || value === undefined || value === "") return <span className="muted">None</span>;
  if (kind === "date" && typeof value === "string") return <>{formatDueDate(value)}</>;
  if (kind === "dateTime" && typeof value === "string") return <>{formatDateTime(value)}</>;
  if (kind === "number" && typeof value === "number") return <>{String(value)}</>;
  if (kind === "url" && typeof value === "string") return <ExternalValueLink raw={value} />;
  if (typeof value === "string") return <>{value}</>;
  if (typeof value === "number") return <>{String(value)}</>;
  return <span className="muted">None</span>;
}

// ---- Collapsible section --------------------------------------------------

export function MoreFieldsSection({ children }: { children: ReactNode }) {
  const [storedOpen, setStoredOpen, ready] = useUiState<boolean>("ticketMoreFieldsOpen", false);
  const [animate, setAnimate] = useState(false);
  const bodyId = useId();
  useEffect(() => {
    if (!ready) return;
    const frame = window.requestAnimationFrame(() => setAnimate(true));
    return () => window.cancelAnimationFrame(frame);
  }, [ready]);
  if (!ready) return null;
  const open = storedOpen === true;
  return (
    <div className={"mf" + (animate ? " mf-anim" : "")}>
      <button
        type="button"
        className="mf-toggle"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setStoredOpen((previous) => !(previous === true))}
      >
        <span className={"mf-chev" + (open ? " open" : "")} aria-hidden="true">
          <Icon name="right" />
        </span>
        <span>More fields</span>
      </button>
      <div
        className="mf-body"
        id={bodyId}
        data-open={open ? "true" : "false"}
        aria-hidden={!open}
        inert={!open}
      >
        <div className="mf-inner">{children}</div>
      </div>
    </div>
  );
}

// ---- Shared write hook ----------------------------------------------------

function normaliseForWrite(kind: CustomFieldKind, value: unknown): unknown {
  if (!customValueHasContent(value)) return null;
  if (kind === "user") {
    const person = personFromValue(value);
    return person ? { accountId: person.accountId } : null;
  }
  if (kind === "multiUser") {
    if (!Array.isArray(value)) return null;
    return value
      .map(personFromValue)
      .filter((person): person is PersonValue => person !== null)
      .map((person) => ({ accountId: person.accountId }));
  }
  return value;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Maps Jira's 400 field-keyed errors (`customfield_10072: ...`) to the field's name. */
export function customFieldErrorMessage(
  error: unknown,
  fieldId: string,
  fieldName: string,
): string {
  return commandErrorMessage(error).replace(
    new RegExp(`(^|; )${escapeRegExp(fieldId)}: `, "gi"),
    (_match, prefix: string) => `${prefix}${fieldName}: `,
  );
}

function useCustomFieldWrite(
  ticket: Ticket,
  entry: CustomFieldEntry,
  onTicket: (ticket: Ticket) => void,
  toast: Toast,
) {
  const key = ticket.issue.key;
  const alive = useAliveRef();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const previous = entry.value ? parseCustomValue(entry.value.valueJson) : null;

  const writeSet = async (next: unknown): Promise<boolean> => {
    if (saving) return false;
    setError(null);
    setSaving(true);
    const writtenJson = JSON.stringify(next ?? null);
    const result = await runCommand(() =>
      commands.setTicketCustomField(key, entry.id, {
        valueJson: writtenJson,
        add: [],
        remove: [],
      }),
    );
    if (alive.current) {
      setSaving(false);
      if (result.status === "error") {
        setError(customFieldErrorMessage(result.error, entry.id, entry.name));
      }
    }
    if (result.status === "ok") {
      publishTicketUpdate(result.data);
      if (alive.current) onTicket(result.data);
      const previousWrite = normaliseForWrite(entry.kind, previous);
      const cleared = !customValueHasContent(next);
      const message = `${key} ${entry.name} ${cleared ? "cleared" : "updated"}`;
      showUndo(
        toast,
        key,
        message,
        () =>
          commands.setTicketCustomField(key, entry.id, {
            valueJson: JSON.stringify(previousWrite),
            add: [],
            remove: [],
            expectedJson: writtenJson,
          }),
        alive,
        onTicket,
        (error) => customFieldErrorMessage(error, entry.id, entry.name),
      );
      return true;
    }
    if (!alive.current) {
      toast?.show(
        `Couldn't save ${key} ${entry.name}: ${customFieldErrorMessage(result.error, entry.id, entry.name)}`,
      );
    }
    return false;
  };

  const writePeople = async (
    add: UserRef[],
    remove: UserRef[],
  ): Promise<boolean> => {
    if (saving) return false;
    const addIds = add.map((person) => person.accountId);
    const removeIds = remove.map((person) => person.accountId);
    setError(null);
    setSaving(true);
    const result = await runCommand(() =>
      commands.setTicketCustomField(key, entry.id, {
        valueJson: null,
        add: addIds,
        remove: removeIds,
      }),
    );
    if (alive.current) {
      setSaving(false);
      if (result.status === "error") {
        setError(customFieldErrorMessage(result.error, entry.id, entry.name));
      }
    }
    if (result.status === "ok") {
      publishTicketUpdate(result.data);
      if (alive.current) onTicket(result.data);
      showUndo(
        toast,
        key,
        `${key} ${entry.name} updated`,
        () =>
          commands.setTicketCustomField(key, entry.id, {
            valueJson: null,
            add: removeIds,
            remove: addIds,
          }),
        alive,
        onTicket,
        (error) => customFieldErrorMessage(error, entry.id, entry.name),
      );
      return true;
    }
    if (!alive.current) {
      toast?.show(
        `Couldn't save ${key} ${entry.name}: ${customFieldErrorMessage(result.error, entry.id, entry.name)}`,
      );
    }
    return false;
  };

  return { saving, error, setError, writeSet, writePeople, alive };
}

// ---- Inline inputs: text, number, url, date, date-time --------------------

type FieldProps = {
  ticket: Ticket;
  entry: CustomFieldEntry;
  field: TicketField | undefined;
  onTicket: (ticket: Ticket) => void;
  toast: Toast;
};

function InlineField({ ticket, entry, field, onTicket, toast }: FieldProps) {
  const kind = entry.kind;
  const current = parseCustomValue(entry.value?.valueJson);
  const { saving, error, setError, writeSet, alive } = useCustomFieldWrite(
    ticket,
    entry,
    onTicket,
    toast,
  );
  const [editing, setEditing] = useState(false);
  const [rowRef, rowStyle, lockRow, clearRow] = useRowLock(editing);
  const [optimistic, setOptimistic] = useState<{ value: unknown } | null>(null);
  const [draft, setDraft] = useState("");
  const initialDraft = useRef("");
  const skipBlur = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const editable = entry.editable && supports(entry.metaField, "set");

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  const displayValue = optimistic ? optimistic.value : current;
  const urlLink =
    kind === "url" && typeof displayValue === "string" && safeHttpHref(displayValue) !== null;

  const initialDraftFor = (value: unknown): string => {
    if (value === null || value === undefined) return "";
    if (kind === "dateTime" && typeof value === "string") return isoToLocalInput(value);
    if (typeof value === "number") return String(value);
    if (typeof value === "string") return value;
    return "";
  };

  const openEditor = () => {
    if (!editable || saving) return;
    lockRow();
    const initial = initialDraftFor(displayValue);
    initialDraft.current = initial;
    skipBlur.current = false;
    setDraft(initial);
    setError(null);
    setEditing(true);
  };

  const closeEditor = () => {
    clearRow();
    setEditing(false);
    setError(null);
  };

  const parseDraft = (): { ok: true; value: unknown } | { ok: false; message: string } => {
    if (kind === "number") {
      if (draft === "") return { ok: true, value: null };
      const strictNumber = /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
      if (!strictNumber.test(draft)) {
        return { ok: false, message: `Enter a number for ${entry.name}.` };
      }
      const parsed = Number(draft);
      if (!Number.isFinite(parsed)) {
        return { ok: false, message: `Enter a number for ${entry.name}.` };
      }
      return { ok: true, value: parsed };
    }
    const trimmed = draft.trim();
    if (trimmed === "") return { ok: true, value: null };
    if (kind === "url") {
      try {
        const url = new URL(trimmed);
        if (
          (url.protocol !== "http:" && url.protocol !== "https:") ||
          url.hostname === "" ||
          /\s/.test(trimmed)
        ) {
          return { ok: false, message: `Use a full http or https link for ${entry.name}.` };
        }
      } catch {
        return { ok: false, message: `Use a full http or https link for ${entry.name}.` };
      }
      return { ok: true, value: trimmed };
    }
    if (kind === "dateTime") {
      const iso = localInputToJiraDateTime(trimmed);
      if (!iso) return { ok: false, message: `Enter a date and time for ${entry.name}.` };
      return { ok: true, value: iso };
    }
    return { ok: true, value: trimmed };
  };

  const commitIfChanged = () => {
    if (saving || skipBlur.current) {
      skipBlur.current = false;
      return;
    }
    if (draft === initialDraft.current) {
      closeEditor();
      return;
    }
    const parsed = parseDraft();
    if (!parsed.ok) {
      clearRow();
      setEditing(false);
      setError(parsed.message);
      return;
    }
    const next = parsed.value;
    clearRow();
    setEditing(false);
    skipBlur.current = true;
    setOptimistic({ value: next });
    void writeSet(next).then(() => {
      if (alive.current) setOptimistic(null);
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      skipBlur.current = true;
      closeEditor();
    } else if (event.key === "Enter") {
      event.preventDefault();
      commitIfChanged();
    }
  };

  const inputType =
    kind === "url"
      ? "url"
      : kind === "date"
        ? "date"
        : kind === "dateTime"
          ? "datetime-local"
          : "text";

  return (
    <>
      <dt>{entry.name}</dt>
      <dd ref={rowRef} style={rowStyle} className={"dl-dd" + (editable ? " editable" : "")}>
        {editing ? (
          <input
            ref={inputRef}
            className="inp dl-date mf-input"
            type={inputType}
            inputMode={kind === "number" ? "decimal" : undefined}
            aria-label={entry.name}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            onBlur={() => {
              if (skipBlur.current) {
                skipBlur.current = false;
                return;
              }
              commitIfChanged();
            }}
          />
        ) : urlLink ? (
          <span className={editable ? "dl-ro mf-url-value" : "dl-ro"}>
            <ValueDisplay kind={kind} value={displayValue} field={field} />
          </span>
        ) : editable ? (
          <button
            type="button"
            className="dl-val"
            aria-label={`Edit ${entry.name}`}
            aria-busy={saving || undefined}
            aria-disabled={saving || undefined}
            onClick={openEditor}
          >
            <ValueDisplay kind={kind} value={displayValue} field={field} />
          </button>
        ) : (
          <span className="dl-ro">
            <ValueDisplay kind={kind} value={displayValue} field={field} />
          </span>
        )}
        {editable ? (
          urlLink && !editing ? (
            <span className="dl-ico mf-ico-action">
              {saving ? (
                <Spinner />
              ) : (
                <button
                  type="button"
                  className="mf-edit-icon"
                  aria-label={`Edit ${entry.name}`}
                  aria-busy={saving || undefined}
                  aria-disabled={saving || undefined}
                  onClick={openEditor}
                >
                  <Icon name="pen" />
                </button>
              )}
            </span>
          ) : (
            <span className="dl-ico" aria-hidden="true">
              {saving ? <Spinner /> : !editing ? <Icon name="pen" /> : null}
            </span>
          )
        ) : null}
        {error !== null ? (
          <span className="dl-err" role="alert">
            {error}
          </span>
        ) : null}
      </dd>
    </>
  );
}

// ---- Single select --------------------------------------------------------

function SelectField({ ticket, entry, field, onTicket, toast }: FieldProps) {
  const current = parseCustomValue(entry.value?.valueJson);
  const { saving, error, writeSet, alive } = useCustomFieldWrite(ticket, entry, onTicket, toast);
  const [editing, setEditing] = useState(false);
  const [rowRef, rowStyle, lockRow, clearRow] = useRowLock(editing);
  const [optimistic, setOptimistic] = useState<{ value: unknown } | null>(null);
  const [active, setActive] = useState(-1);
  const listId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const choices = field?.allowedValues ?? [];
  const currentId =
    isRecord(current) && typeof current.id === "string" && current.id !== "" ? current.id : null;
  const archivedChoice =
    currentId !== null && !choices.some((choice) => choice.id === currentId)
      ? { id: currentId, name: optionLabel(current, field) ?? currentId, archived: true }
      : null;
  const editable =
    entry.editable &&
    supports(entry.metaField, "set") &&
    (choices.length > 0 || archivedChoice !== null);
  const displayValue = optimistic ? optimistic.value : current;
  const options: Array<{ id: string | null; name: string; archived?: boolean }> = [
    { id: null, name: "None" },
    ...choices.map((choice) => ({ id: choice.id, name: choice.name })),
    ...(archivedChoice ? [archivedChoice] : []),
  ];

  useEffect(() => {
    if (editing) triggerRef.current?.focus();
  }, [editing]);

  const closeEditor = () => {
    clearRow();
    setEditing(false);
    setActive(-1);
  };

  const openEditor = () => {
    if (!editable || saving) return;
    lockRow();
    setActive(-1);
    setEditing(true);
  };

  const pick = (index: number) => {
    const option = options[index];
    if (!option || saving) return;
    const next = option.id === null ? null : { id: option.id };
    closeEditor();
    if ((option.id ?? null) === currentId) return;
    setOptimistic({ value: option.id === null ? null : { id: option.id, value: option.name } });
    void writeSet(next).then(() => {
      if (alive.current) setOptimistic(null);
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeEditor();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setActive((index) => {
        if (index < 0) return delta > 0 ? 0 : options.length - 1;
        return (index + delta + options.length) % options.length;
      });
      return;
    }
    if (event.key === "Enter" && active >= 0) {
      event.preventDefault();
      pick(active);
    }
  };

  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    const related = event.relatedTarget as Node | null;
    if (related && (event.currentTarget.contains(related) || panelRef.current?.contains(related))) {
      return;
    }
    closeEditor();
  };

  return (
    <>
      <dt>{entry.name}</dt>
      <dd ref={rowRef} style={rowStyle} className={"dl-dd" + (editable ? " editable" : "")}>
        {editing ? (
          <div
            className="dl-editor"
            role="group"
            aria-label={`Edit ${entry.name}`}
            onKeyDown={onKeyDown}
            onBlur={onBlur}
          >
            <div className="rp-search" ref={anchorRef}>
              <button
                ref={triggerRef}
                type="button"
                className="inp mf-select-trigger"
                aria-haspopup="listbox"
                aria-expanded="true"
                aria-controls={listId}
                aria-label={entry.name}
              >
                <span>
                  <ValueDisplay kind="select" value={displayValue} field={field} />
                </span>
                <Icon name="down" />
              </button>
            </div>
            <SidebarPopover anchorRef={anchorRef} onClose={closeEditor} panelRef={panelRef}>
              <ul className="rp-list" id={listId} role="listbox" aria-label={entry.name}>
                {options.map((option, index) => (
                  <li key={option.id ?? "__none"} role="presentation">
                    <button
                      id={`${listId}-opt-${index}`}
                      type="button"
                      role="option"
                      aria-selected={index === active}
                      title={option.archived ? "Archived" : undefined}
                      className={"rp-opt" + (index === active ? " on" : "")}
                      tabIndex={-1}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseEnter={() => setActive(index)}
                      onClick={() => pick(index)}
                    >
                      <span className="rp-name">{option.name}</span>
                      {option.archived ? <span className="dl-note">Archived</span> : null}
                    </button>
                  </li>
                ))}
              </ul>
            </SidebarPopover>
          </div>
        ) : editable ? (
          <button
            type="button"
            className="dl-val"
            aria-label={`Edit ${entry.name}`}
            aria-busy={saving || undefined}
            aria-disabled={saving || undefined}
            onClick={openEditor}
          >
            <ValueDisplay kind="select" value={displayValue} field={field} />
          </button>
        ) : (
          <span className="dl-ro">
            <ValueDisplay kind="select" value={displayValue} field={field} />
          </span>
        )}
        {editable ? (
          <span className="dl-ico" aria-hidden="true">
            {saving ? <Spinner /> : !editing ? <Icon name="pen" /> : null}
          </span>
        ) : null}
        {error !== null ? (
          <span className="dl-err" role="alert">
            {error}
          </span>
        ) : null}
      </dd>
    </>
  );
}

// ---- Multi select ---------------------------------------------------------

function MultiSelectField({ ticket, entry, field, onTicket, toast }: FieldProps) {
  const current = parseCustomValue(entry.value?.valueJson);
  const { saving, error, setError, writeSet, alive } = useCustomFieldWrite(
    ticket,
    entry,
    onTicket,
    toast,
  );
  const [editing, setEditing] = useState(false);
  const [rowRef, rowStyle, lockRow, clearRow] = useRowLock(editing);
  const [optimistic, setOptimistic] = useState<{ value: unknown } | null>(null);
  const [draft, setDraft] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const initialDraft = useRef<Set<string>>(new Set());
  const inputRef = useRef<HTMLInputElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const choices = field?.allowedValues ?? [];
  const currentItems = Array.isArray(current) ? current : [];
  const archivedOptions = currentItems
    .filter((item) => {
      const id = isRecord(item) && typeof item.id === "string" ? item.id : "";
      return id !== "" && !choices.some((choice) => choice.id === id);
    })
    .map((item) => ({
      id: isRecord(item) && typeof item.id === "string" ? item.id : "",
      name: optionLabel(item, field) ?? "",
      archived: true,
    }))
    .filter((option) => option.id !== "" && option.name !== "");
  const options: Array<{ id: string; name: string; archived?: boolean }> = [
    ...choices.map((choice) => ({ id: choice.id, name: choice.name })),
    ...archivedOptions,
  ];
  const editable = entry.editable && supports(entry.metaField, "set") && options.length > 0;
  const displayValue = optimistic ? optimistic.value : current;
  const currentIds = currentItems
    .map((item) => (isRecord(item) && typeof item.id === "string" ? item.id : ""))
    .filter((id) => id !== "");
  const needle = filter.trim().toLowerCase();
  const visibleOptions =
    needle === "" ? options : options.filter((choice) => choice.name.toLowerCase().includes(needle));

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  const closeEditor = () => {
    clearRow();
    setEditing(false);
    setFilter("");
    setError(null);
  };

  const openEditor = () => {
    if (!editable || saving) return;
    lockRow();
    const next = new Set(currentIds);
    initialDraft.current = next;
    setDraft(new Set(next));
    setFilter("");
    setError(null);
    setEditing(true);
  };

  const commit = () => {
    if (saving) return;
    const same =
      draft.size === initialDraft.current.size &&
      Array.from(draft).every((id) => initialDraft.current.has(id));
    if (same) {
      closeEditor();
      return;
    }
    const chosen = options
      .filter((choice) => draft.has(choice.id))
      .map((choice) => ({ id: choice.id, value: choice.name }));
    const next = chosen.length === 0 ? null : chosen.map((choice) => ({ id: choice.id }));
    clearRow();
    setEditing(false);
    setFilter("");
    setOptimistic({ value: chosen.length === 0 ? null : chosen });
    void writeSet(next).then(() => {
      if (alive.current) setOptimistic(null);
    });
  };

  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    const related = event.relatedTarget as Node | null;
    if (related && (event.currentTarget.contains(related) || panelRef.current?.contains(related))) {
      return;
    }
    commit();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeEditor();
    }
  };

  return (
    <>
      <dt>{entry.name}</dt>
      <dd ref={rowRef} style={rowStyle} className={"dl-dd" + (editable ? " editable" : "")}>
        {editing ? (
          <div
            className="dl-editor cl-editor"
            role="group"
            aria-label={`Edit ${entry.name}`}
            onBlur={onBlur}
            onKeyDown={onKeyDown}
          >
            <div className="rp-search cl-search" ref={anchorRef}>
              <Icon name="search" />
              <input
                ref={inputRef}
                className="inp rp-input cl-filter"
                type="text"
                aria-label={`Filter ${entry.name}`}
                placeholder={`Filter ${entry.name.toLowerCase()}`}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            </div>
            <SidebarPopover anchorRef={anchorRef} onClose={commit} panelRef={panelRef}>
              <div className="cl-options">
                {visibleOptions.map((choice) => {
                  const checked = draft.has(choice.id);
                  return (
                    <button
                      key={choice.id}
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      aria-disabled={choice.archived || undefined}
                      title={choice.archived ? "Archived" : undefined}
                      className={"cl-opt" + (checked ? " on" : "")}
                      onClick={() => {
                        if (choice.archived) return;
                        setDraft((previous) => {
                          const next = new Set(previous);
                          if (next.has(choice.id)) next.delete(choice.id);
                          else next.add(choice.id);
                          return next;
                        });
                      }}
                    >
                      <span className="cl-tick" aria-hidden="true">
                        {checked ? <Icon name="check" /> : null}
                      </span>
                      <span className="cl-name">{choice.name}</span>
                    </button>
                  );
                })}
                {visibleOptions.length === 0 ? <div className="rp-empty">No matches</div> : null}
              </div>
              <button type="button" className="btn sm cl-done" disabled={saving} onClick={commit}>
                Done
              </button>
            </SidebarPopover>
          </div>
        ) : editable ? (
          <button
            type="button"
            className="dl-val"
            aria-label={`Edit ${entry.name}`}
            aria-busy={saving || undefined}
            aria-disabled={saving || undefined}
            onClick={openEditor}
          >
            <ValueDisplay kind="multiSelect" value={displayValue} field={field} />
          </button>
        ) : (
          <span className="dl-ro">
            <ValueDisplay kind="multiSelect" value={displayValue} field={field} />
          </span>
        )}
        {editable ? (
          <span className="dl-ico" aria-hidden="true">
            {saving ? <Spinner /> : !editing ? <Icon name="pen" /> : null}
          </span>
        ) : null}
        {error !== null ? (
          <span className="dl-err" role="alert">
            {error}
          </span>
        ) : null}
      </dd>
    </>
  );
}

// ---- Labels ---------------------------------------------------------------

function LabelsCustomField({ ticket, entry, field, onTicket, toast }: FieldProps) {
  const current = parseCustomValue(entry.value?.valueJson);
  const { saving, error, setError, writeSet, alive } = useCustomFieldWrite(
    ticket,
    entry,
    onTicket,
    toast,
  );
  const [editing, setEditing] = useState(false);
  const [rowRef, rowStyle, lockRow, clearRow] = useRowLock(editing);
  const [optimistic, setOptimistic] = useState<{ value: unknown } | null>(null);
  const [draftLabels, setDraftLabels] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const editable = entry.editable && supports(entry.metaField, "set");
  const displayValue = optimistic ? optimistic.value : current;
  const currentLabels = Array.isArray(current)
    ? current.filter((item): item is string => typeof item === "string")
    : [];

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  const closeEditor = () => {
    clearRow();
    setEditing(false);
    setDraft("");
    setError(null);
  };

  const openEditor = () => {
    if (!editable || saving) return;
    lockRow();
    setDraftLabels([...currentLabels]);
    setDraft("");
    setError(null);
    setEditing(true);
  };

  const addDraft = () => {
    const label = draft.trim();
    if (label === "") return;
    if (/\s/.test(label)) {
      setError("Labels can't contain spaces.");
      return;
    }
    if (!draftLabels.some((existing) => existing.toLowerCase() === label.toLowerCase())) {
      setDraftLabels((previous) => [...previous, label]);
    }
    setDraft("");
    inputRef.current?.focus();
  };

  const commit = () => {
    if (saving) return;
    const next = draftLabels.length === 0 ? null : draftLabels;
    const same =
      (next === null && currentLabels.length === 0) ||
      (Array.isArray(next) &&
        next.length === currentLabels.length &&
        next.every((label, index) => label === currentLabels[index]));
    if (same) {
      closeEditor();
      return;
    }
    clearRow();
    setEditing(false);
    setDraft("");
    setOptimistic({ value: next });
    void writeSet(next).then(() => {
      if (alive.current) setOptimistic(null);
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeEditor();
      return;
    }
    if (event.target === inputRef.current && event.key === "Enter") {
      event.preventDefault();
      if (draft.trim() !== "") addDraft();
      else commit();
    }
  };

  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    const related = event.relatedTarget as Node | null;
    if (related && (event.currentTarget.contains(related) || panelRef.current?.contains(related))) {
      return;
    }
    commit();
  };

  return (
    <>
      <dt>{entry.name}</dt>
      <dd ref={rowRef} style={rowStyle} className={"dl-dd" + (editable ? " editable" : "")}>
        {editing ? (
          <div
            className="dl-editor lb-editor"
            role="group"
            aria-label={`Edit ${entry.name}`}
            onBlur={onBlur}
            onKeyDown={onKeyDown}
          >
            <div className="lb-input-row" ref={anchorRef}>
              <Icon name="tag" />
              <input
                ref={inputRef}
                className="inp lb-input"
                type="text"
                aria-label={`Add ${entry.name} label`}
                placeholder="Add label"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value);
                  setError(null);
                }}
              />
            </div>
            <SidebarPopover anchorRef={anchorRef} onClose={commit} panelRef={panelRef}>
              <div className="lb-chips">
                {draftLabels.map((label) => (
                  <span className="chip dl-chip" key={label}>
                    {label}
                    <button
                      type="button"
                      className="dl-chip-x"
                      aria-label={`Remove ${label}`}
                      aria-disabled={saving || undefined}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        setDraftLabels((previous) => previous.filter((existing) => existing !== label));
                        inputRef.current?.focus();
                      }}
                    >
                      <Icon name="x" />
                    </button>
                  </span>
                ))}
              </div>
              {draftLabels.length === 0 ? <span className="dl-note">No labels</span> : null}
              <button type="button" className="btn sm cl-done" disabled={saving} onClick={commit}>
                Done
              </button>
            </SidebarPopover>
          </div>
        ) : editable ? (
          <button
            type="button"
            className="dl-val"
            aria-label={`Edit ${entry.name}`}
            aria-busy={saving || undefined}
            aria-disabled={saving || undefined}
            onClick={openEditor}
          >
            <ValueDisplay kind="labels" value={displayValue} field={field} />
          </button>
        ) : (
          <span className="dl-ro">
            <ValueDisplay kind="labels" value={displayValue} field={field} />
          </span>
        )}
        {editable ? (
          <span className="dl-ico" aria-hidden="true">
            {saving ? <Spinner /> : !editing ? <Icon name="pen" /> : null}
          </span>
        ) : null}
        {error !== null ? (
          <span className="dl-err" role="alert">
            {error}
          </span>
        ) : null}
      </dd>
    </>
  );
}

// ---- Single user ----------------------------------------------------------

function UserCustomField({ ticket, entry, field, onTicket, toast }: FieldProps) {
  const current = parseCustomValue(entry.value?.valueJson);
  const { saving, error, writeSet, alive } = useCustomFieldWrite(ticket, entry, onTicket, toast);
  const [editing, setEditing] = useState(false);
  const [rowRef, rowStyle, lockRow, clearRow] = useRowLock(editing);
  const [optimistic, setOptimistic] = useState<{ value: unknown } | null>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  const search = usePeopleSearch(editing, query, alive);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const editable = entry.editable && supports(entry.metaField, "set");
  const displayValue = optimistic ? optimistic.value : current;
  const person = personFromValue(displayValue);
  const options: Array<{ kind: "clear" } | { kind: "user"; user: UserRef }> = [
    ...(person ? [{ kind: "clear" as const }] : []),
    ...(search.users ?? []).map((user) => ({ kind: "user" as const, user })),
  ];
  const activeOption = active >= 0 ? options[active] : undefined;
  const listboxShown = editing && (search.users !== null || person !== null);

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  const closeEditor = () => {
    search.reset();
    clearRow();
    setEditing(false);
    setQuery("");
    setActive(-1);
  };

  const openEditor = () => {
    if (!editable || saving) return;
    lockRow();
    search.reset();
    setQuery("");
    setActive(-1);
    setEditing(true);
  };

  const pick = (index: number) => {
    const option = options[index];
    if (!option || saving) return;
    closeEditor();
    if (option.kind === "clear") {
      if (!person) return;
      setOptimistic({ value: null });
      void writeSet(null).then(() => {
        if (alive.current) setOptimistic(null);
      });
      return;
    }
    const user = option.user;
    if (person?.accountId === user.accountId) return;
    setOptimistic({ value: user });
    void writeSet({ accountId: user.accountId }).then(() => {
      if (alive.current) setOptimistic(null);
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeEditor();
      return;
    }
    if (event.target !== inputRef.current) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (options.length === 0) return;
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setActive((index) => {
        if (index < 0) return delta > 0 ? 0 : options.length - 1;
        return (index + delta + options.length) % options.length;
      });
      return;
    }
    if (event.key === "Enter" && active >= 0) {
      event.preventDefault();
      pick(active);
    }
  };

  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    const related = event.relatedTarget as Node | null;
    if (related && (event.currentTarget.contains(related) || panelRef.current?.contains(related))) {
      return;
    }
    closeEditor();
  };

  return (
    <>
      <dt>{entry.name}</dt>
      <dd ref={rowRef} style={rowStyle} className={"dl-dd" + (editable ? " editable" : "")}>
        {editing ? (
          <div
            className="dl-editor rp-editor"
            role="group"
            aria-label={`Edit ${entry.name}`}
            onBlur={onBlur}
            onKeyDown={onKeyDown}
          >
            <div className="rp-search" ref={anchorRef}>
              {search.loading ? <Spinner /> : <Icon name="search" />}
              <input
                ref={inputRef}
                className="inp rp-input"
                type="text"
                aria-label="Search people"
                placeholder="Search people"
                role="combobox"
                aria-expanded={listboxShown}
                aria-controls={listboxShown ? listId : undefined}
                aria-activedescendant={
                  listboxShown && activeOption ? `${listId}-opt-${active}` : undefined
                }
                aria-autocomplete="list"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                value={query}
                onChange={(event) => {
                  const value = event.target.value;
                  setQuery(value);
                  setActive(-1);
                  if (value.trim() === "") search.reset();
                  else search.start();
                }}
              />
            </div>
            {listboxShown ? (
              <SidebarPopover anchorRef={anchorRef} onClose={closeEditor} panelRef={panelRef}>
                {search.error !== null ? (
                  <span className="dl-err" role="alert">
                    {search.error}
                  </span>
                ) : null}
                <ul className="rp-list" id={listId} role="listbox" aria-label="People">
                  {options.map((option, index) => (
                    <li key={option.kind === "clear" ? "__clear" : option.user.accountId} role="presentation">
                      <button
                        id={`${listId}-opt-${index}`}
                        type="button"
                        role="option"
                        aria-selected={index === active}
                        className={"rp-opt" + (index === active ? " on" : "")}
                        tabIndex={-1}
                        onMouseDown={(event) => event.preventDefault()}
                        onMouseEnter={() => setActive(index)}
                        onClick={() => pick(index)}
                      >
                        {option.kind === "clear" ? (
                          <span className="rp-name">Clear</span>
                        ) : (
                          <>
                            <Avatar
                              className="av sm"
                              label={formatInitials(option.user.displayName)}
                              url={option.user.avatarUrl}
                            />
                            <span className="rp-name">{option.user.displayName}</span>
                          </>
                        )}
                      </button>
                    </li>
                  ))}
                  {options.length === 0 && !search.loading && query.trim().length >= 2 ? (
                    <li className="rp-empty" role="presentation">
                      No people found
                    </li>
                  ) : null}
                </ul>
              </SidebarPopover>
            ) : null}
          </div>
        ) : editable ? (
          <button
            type="button"
            className="dl-val dl-people"
            aria-label={`Edit ${entry.name}`}
            aria-busy={saving || undefined}
            aria-disabled={saving || undefined}
            onClick={openEditor}
          >
            <ValueDisplay kind="user" value={displayValue} field={field} />
          </button>
        ) : (
          <span className="dl-ro dl-people">
            <ValueDisplay kind="user" value={displayValue} field={field} />
          </span>
        )}
        {editable ? (
          <span className="dl-ico" aria-hidden="true">
            {saving ? <Spinner /> : !editing ? <Icon name="pen" /> : null}
          </span>
        ) : null}
        {error !== null ? (
          <span className="dl-err" role="alert">
            {error}
          </span>
        ) : null}
      </dd>
    </>
  );
}

// ---- Multi user -----------------------------------------------------------

function MultiUserCustomField({ ticket, entry, onTicket, toast }: FieldProps) {
  const current = parseCustomValue(entry.value?.valueJson);
  const { saving, error, writePeople, alive } = useCustomFieldWrite(
    ticket,
    entry,
    onTicket,
    toast,
  );
  const [editing, setEditing] = useState(false);
  const [rowRef, rowStyle, lockRow, clearRow] = useRowLock(editing);
  const [optimistic, setOptimistic] = useState<PersonValue[] | null>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  const search = usePeopleSearch(editing, query, alive);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const canAdd =
    entry.editable &&
    (supports(entry.metaField, "add") || supports(entry.metaField, "set"));
  const canRemove =
    entry.editable &&
    (supports(entry.metaField, "remove") || supports(entry.metaField, "set"));
  const editable = canAdd || canRemove;
  const peopleFrom = (value: unknown): PersonValue[] =>
    Array.isArray(value)
      ? value.map(personFromValue).filter((person): person is PersonValue => person !== null)
      : [];
  const currentPeople = optimistic ?? peopleFrom(current);
  const choices = (search.users ?? []).filter(
    (user) => !currentPeople.some((person) => person.accountId === user.accountId),
  );
  const listboxShown = editing && search.users !== null;
  const activeChoice = active >= 0 ? choices[active] : undefined;

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  const closeEditor = () => {
    search.reset();
    clearRow();
    setEditing(false);
    setQuery("");
    setActive(-1);
  };

  const openEditor = () => {
    if (!editable || saving) return;
    lockRow();
    search.reset();
    setQuery("");
    setActive(-1);
    setEditing(true);
  };

  const asUserRef = (person: PersonValue): UserRef => ({
    accountId: person.accountId,
    displayName: person.displayName,
    kind: "unknown",
    email: null,
    avatarUrl: person.avatarUrl,
  });

  const addPerson = (user: UserRef) => {
    if (saving || !canAdd) return;
    if (currentPeople.some((person) => person.accountId === user.accountId)) return;
    const next: PersonValue[] = [
      ...currentPeople,
      {
        accountId: user.accountId,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl ?? null,
      },
    ];
    setQuery("");
    search.reset();
    setActive(-1);
    inputRef.current?.focus();
    setOptimistic(next);
    void writePeople([user], []).then(() => {
      if (alive.current) setOptimistic(null);
    });
  };

  const removePerson = (person: PersonValue) => {
    if (saving || !canRemove) return;
    const next = currentPeople.filter((existing) => existing.accountId !== person.accountId);
    setOptimistic(next);
    void writePeople([], [asUserRef(person)]).then(() => {
      if (alive.current) setOptimistic(null);
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeEditor();
      return;
    }
    if (event.target !== inputRef.current) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (choices.length === 0) return;
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setActive((index) => {
        if (index < 0) return delta > 0 ? 0 : choices.length - 1;
        return (index + delta + choices.length) % choices.length;
      });
      return;
    }
    if (event.key === "Enter") {
      const user = choices[active];
      if (user) {
        event.preventDefault();
        addPerson(user);
      }
    }
  };

  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    const related = event.relatedTarget as Node | null;
    if (related && (event.currentTarget.contains(related) || panelRef.current?.contains(related))) {
      return;
    }
    closeEditor();
  };

  const display = optimistic !== null ? optimistic : peopleFrom(current);

  return (
    <>
      <dt>{entry.name}</dt>
      <dd ref={rowRef} style={rowStyle} className={"dl-dd" + (editable ? " editable" : "")}>
        {editing ? (
          <div
            className="dl-editor rp-editor"
            role="group"
            aria-label={`Edit ${entry.name}`}
            onBlur={onBlur}
            onKeyDown={onKeyDown}
          >
            <div className="rp-search" ref={anchorRef}>
              {search.loading ? <Spinner /> : <Icon name="search" />}
              <input
                ref={inputRef}
                className="inp rp-input"
                type="text"
                aria-label="Search people"
                placeholder="Search people"
                role="combobox"
                aria-expanded={listboxShown}
                aria-controls={listboxShown ? listId : undefined}
                aria-activedescendant={
                  listboxShown && activeChoice ? `${listId}-opt-${active}` : undefined
                }
                aria-autocomplete="list"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                value={query}
                onChange={(event) => {
                  const value = event.target.value;
                  setQuery(value);
                  setActive(-1);
                  if (value.trim() === "") search.reset();
                  else search.start();
                }}
              />
            </div>
            {editing &&
            (display.length > 0 || search.users !== null || search.error !== null || error !== null) ? (
              <SidebarPopover anchorRef={anchorRef} onClose={closeEditor} panelRef={panelRef}>
                {display.length > 0 ? (
                  <div className="dl-chip-row">
                    {display.map((person) => (
                      <span className="chip dl-chip dl-person-chip" key={person.accountId}>
                        {personAvatar(person)}
                        <span>{person.displayName}</span>
                        {canRemove ? (
                          <button
                            type="button"
                            className="dl-chip-x"
                            aria-label={`Remove ${person.displayName}`}
                            aria-disabled={saving || undefined}
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => {
                              removePerson(person);
                              inputRef.current?.focus();
                            }}
                          >
                            <Icon name="x" />
                          </button>
                        ) : null}
                      </span>
                    ))}
                  </div>
                ) : null}
                {error !== null ? (
                  <span className="dl-err" role="alert">
                    {error}
                  </span>
                ) : null}
                {search.users !== null ? (
                  <ul className="rp-list" id={listId} role="listbox" aria-label="People">
                    {choices.map((user, index) => (
                      <li key={user.accountId} role="presentation">
                        <button
                          id={`${listId}-opt-${index}`}
                          type="button"
                          role="option"
                          aria-selected={index === active}
                          className={"rp-opt" + (index === active ? " on" : "")}
                          tabIndex={-1}
                          onMouseDown={(event) => event.preventDefault()}
                          onMouseEnter={() => setActive(index)}
                          onClick={() => addPerson(user)}
                        >
                          <Avatar
                            className="av sm"
                            label={formatInitials(user.displayName)}
                            url={user.avatarUrl}
                          />
                          <span className="rp-name">{user.displayName}</span>
                        </button>
                      </li>
                    ))}
                    {choices.length === 0 &&
                    !search.loading &&
                    query.trim().length >= 2 ? (
                      <li className="rp-empty" role="presentation">
                        No people found
                      </li>
                    ) : null}
                  </ul>
                ) : null}
              </SidebarPopover>
            ) : null}
          </div>
        ) : editable ? (
          <button
            type="button"
            className="dl-val dl-people"
            aria-label={`Edit ${entry.name}`}
            aria-busy={saving || undefined}
            aria-disabled={saving || undefined}
            onClick={openEditor}
          >
            {display.length === 0 ? (
              <span className="muted">None</span>
            ) : (
              display.map((person) => (
                <span className="dl-person" key={person.accountId}>
                  {personAvatar(person)}
                  <span>{person.displayName}</span>
                </span>
              ))
            )}
          </button>
        ) : (
          <span className="dl-ro dl-people">
            {display.length === 0 ? (
              <span className="muted">None</span>
            ) : (
              display.map((person) => (
                <span className="dl-person" key={person.accountId}>
                  {personAvatar(person)}
                  <span>{person.displayName}</span>
                </span>
              ))
            )}
          </span>
        )}
        {editable ? (
          <span className="dl-ico" aria-hidden="true">
            {saving ? <Spinner /> : !editing ? <Icon name="pen" /> : null}
          </span>
        ) : null}
        {error !== null && !editing ? (
          <span className="dl-err" role="alert">
            {error}
          </span>
        ) : null}
      </dd>
    </>
  );
}

// ---- Read-only renderer ---------------------------------------------------

function ReadOnlyCustomField({ entry, field }: { entry: CustomFieldEntry; field: TicketField | undefined }) {
  const value = parseCustomValue(entry.value?.valueJson);
  return (
    <>
      <dt>{entry.name}</dt>
      <dd className="dl-dd">
        <span className="dl-ro">
          {entry.value?.tooLarge ? (
            "Too large to show"
          ) : (
            <ValueDisplay kind={entry.kind} value={value} field={field} />
          )}
        </span>
      </dd>
    </>
  );
}

function supports(field: TicketField | undefined, operation: string): boolean {
  if (!field) return false;
  return field.operations.length === 0 || field.operations.includes(operation);
}

export function CustomFieldField({
  ticket,
  entry,
  onTicket,
  toast,
}: {
  ticket: Ticket;
  entry: CustomFieldEntry;
  onTicket: (ticket: Ticket) => void;
  toast: Toast;
}) {
  const field = entry.metaField;
  const props = { ticket, entry, field, onTicket, toast };
  if (!entry.editable || entry.value?.tooLarge) {
    return <ReadOnlyCustomField entry={entry} field={field} />;
  }
  switch (entry.kind) {
    case "text":
    case "number":
    case "url":
    case "date":
    case "dateTime":
      return <InlineField {...props} />;
    case "select":
      return <SelectField {...props} />;
    case "multiSelect":
      return <MultiSelectField {...props} />;
    case "labels":
      return <LabelsCustomField {...props} />;
    case "user":
      return <UserCustomField {...props} />;
    case "multiUser":
      return <MultiUserCustomField {...props} />;
    default:
      return <ReadOnlyCustomField entry={entry} field={field} />;
  }
}
