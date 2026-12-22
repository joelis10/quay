import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
} from "react";
import {
  commands,
  type CustomFieldKind,
  type CustomFieldValue,
  type NamedChoice,
  type Ticket,
  type TicketField,
  type TicketFields,
  type UserRef,
} from "../bindings";
import { useUiState } from "../data/hooks";
import { useOptionalToast } from "../shell/Toast";
import { Avatar } from "../ui/Avatar";
import { Icon, Spinner } from "../ui/Icon";
import { commandErrorMessage, runCommand } from "./actions/errors";
import {
  showUndo,
  useAliveRef,
  usePeopleSearch,
  useRowLock,
  type Toast,
} from "./fieldHelpers";
import { formatDueDate, formatFullTime, formatInitials, formatRailDate } from "./format";
import {
  CustomFieldField,
  MoreFieldsSection,
  customValueHasContent,
  parseCustomValue,
  type CustomFieldEntry,
} from "./MoreFields";
import { publishTicketUpdate } from "./ticketUpdates";
import { SidebarPopover } from "./SidebarPopover";
import {
  DEFAULT_DETAILS_FIELDS,
  normaliseDetailsFields,
  type DetailsFields,
} from "./preferences";
import "../styles/ticketFields.css";

type FieldProps = {
  ticket: Ticket;
  field: TicketField | undefined;
  onTicket: (ticket: Ticket) => void;
  toast: Toast;
};

/** editmeta lists only editable fields; an empty operations list behaves like
 * Jira's older payload and means the operation is allowed. */
export function supportsOperation(field: TicketField | undefined, operation: string): boolean {
  if (!field) return false;
  return field.operations.length === 0 || field.operations.includes(operation);
}

/** When an editor closes and focus was lost with it (Escape, or the focused
 * control went away), puts focus back on the field's value button. */
function useFocusBack(editing: boolean) {
  const ref = useRef<HTMLElement>(null);
  const wasEditing = useRef(false);
  useEffect(() => {
    if (wasEditing.current && !editing) {
      const active = document.activeElement;
      if (active === null || active === document.body) {
        ref.current?.querySelector<HTMLElement>("button.dl-val")?.focus();
      }
    }
    wasEditing.current = editing;
  }, [editing]);
  return ref;
}

// ---- Reporter -------------------------------------------------------------

function reporterDisplay(
  reporter: UserRef | null,
  me: string,
): { className: string; initials: string } {
  const customer = reporter?.kind === "customer";
  let className = "av sm";
  if (reporter && reporter.accountId === me) className += " me";
  if (customer) className += " cl";
  return { className, initials: formatInitials(reporter?.displayName ?? "") };
}

function ReporterField({
  ticket,
  field,
  spaceName,
  me,
  onTicket,
  toast,
}: FieldProps & { spaceName: string; me: string }) {
  const key = ticket.issue.key;
  const alive = useAliveRef();
  const [editing, setEditing] = useState(false);
  const [rowRef, rowStyle, lockRow, clearRow] = useRowLock(editing);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [optimistic, setOptimistic] = useState<UserRef | null | undefined>(undefined);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  const search = usePeopleSearch(editing, query, alive);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const editable = supportsOperation(field, "set");
  const reporter = optimistic !== undefined ? optimistic : (ticket.issue.reporter ?? null);
  const users = search.users;
  const listboxShown = editing && users !== null;
  const activeUser = active >= 0 ? users?.[active] : undefined;

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  const closeEditor = () => {
    search.reset();
    clearRow();
    setEditing(false);
    setQuery("");
    setActive(-1);
    setError(null);
  };

  const openEditor = () => {
    if (!editable || saving) return;
    lockRow();
    search.reset();
    setError(null);
    setQuery("");
    setActive(-1);
    setEditing(true);
  };

  /** When Jira couldn't be re-read after the write, the backend only knows
   * the account id; show the person the user picked instead. */
  const withReporter = (next: Ticket, person: UserRef): Ticket => {
    const shown = next.issue.reporter;
    if (shown?.accountId !== person.accountId || shown.displayName !== shown.accountId) return next;
    return { ...next, issue: { ...next.issue, reporter: person } };
  };

  const pick = async (user: UserRef) => {
    if (saving) return;
    const previous = ticket.issue.reporter ?? null;
    closeEditor();
    if (previous?.accountId === user.accountId) return;
    setError(null);
    setSaving(true);
    setOptimistic(user);
    const sent = await runCommand(() => commands.setTicketReporter(key, user.accountId));
    const result = sent.status === "ok" ? { ...sent, data: withReporter(sent.data, user) } : sent;
    if (alive.current) {
      setSaving(false);
      setOptimistic(undefined);
      if (result.status === "error") setError(commandErrorMessage(result.error));
    }
    if (result.status === "ok") {
      publishTicketUpdate(result.data);
      if (alive.current) onTicket(result.data);
      const previousId = previous?.accountId;
      const message = `${key} reporter changed`;
      if (previousId) {
        showUndo(
          toast,
          key,
          message,
          () =>
            commands
              .setTicketReporter(key, previousId)
              .then((undone) =>
                undone.status === "ok" && previous
                  ? { ...undone, data: withReporter(undone.data, previous) }
                  : undone,
              ),
          alive,
          onTicket,
        );
      } else {
        toast?.show(message);
      }
    } else if (!alive.current) {
      toast?.show(`Couldn't save ${key} reporter: ${commandErrorMessage(result.error)}`);
    }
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
      if (!users || users.length === 0) return;
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setActive((index) => {
        if (index < 0) return delta > 0 ? 0 : users.length - 1;
        return (index + delta + users.length) % users.length;
      });
      return;
    }
    if (event.key === "Enter") {
      const user = users?.[active];
      if (user) {
        event.preventDefault();
        void pick(user);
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

  const display = reporter ? (
    <>
      <Avatar
        className={reporterDisplay(reporter, me).className}
        label={reporterDisplay(reporter, me).initials}
        url={reporter.avatarUrl}
      />
      <span>{reporter.displayName}</span>
      {reporter.kind === "customer" && spaceName ? (
        <span className="client" title={spaceName}>
          {spaceName}
        </span>
      ) : null}
    </>
  ) : (
    <span className="muted">None</span>
  );

  return (
    <>
      <dt>Reporter</dt>
      <dd ref={rowRef} style={rowStyle} className={"dl-dd" + (editable ? " editable" : "")}>
        {editing ? (
          <div
            className="dl-editor rp-editor"
            role="group"
            aria-label="Edit Reporter"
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
                  listboxShown && activeUser ? `${listId}-opt-${active}` : undefined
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
            {users !== null || search.error !== null ? (
              <SidebarPopover anchorRef={anchorRef} onClose={closeEditor} panelRef={panelRef}>
                {search.error !== null ? (
                  <span className="dl-err" role="alert">
                    {search.error}
                  </span>
                ) : null}
                {users !== null ? (
                  <ul className="rp-list" id={listId} role="listbox" aria-label="People">
                    {users.map((user, index) => (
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
                          onClick={() => void pick(user)}
                        >
                          <Avatar
                            className={reporterDisplay(user, me).className}
                            label={reporterDisplay(user, me).initials}
                            url={user.avatarUrl}
                          />
                          <span className="rp-name">{user.displayName}</span>
                        </button>
                      </li>
                    ))}
                    {users.length === 0 &&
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
            className="dl-val"
            aria-label="Edit Reporter"
            aria-busy={saving || undefined}
            aria-disabled={saving || undefined}
            onClick={openEditor}
          >
            {display}
          </button>
        ) : (
          <span className="dl-ro">{display}</span>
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

// ---- Labels ---------------------------------------------------------------

function LabelsField({ ticket, field, onTicket, toast }: FieldProps) {
  const key = ticket.issue.key;
  const alive = useAliveRef();
  const [editing, setEditing] = useState(false);
  const [rowRef, rowStyle, lockRow, clearRow] = useRowLock(editing);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [optimistic, setOptimistic] = useState<string[] | null>(null);
  const [draft, setDraft] = useState("");
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [active, setActive] = useState(-1);
  const [suggestLoading, setSuggestLoading] = useState(false);
  const [suggestError, setSuggestError] = useState<string | null>(null);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const suggestSeq = useRef(0);

  const canAdd = supportsOperation(field, "add") || supportsOperation(field, "set");
  const canRemove = supportsOperation(field, "remove") || supportsOperation(field, "set");
  const editable = canAdd || canRemove;
  const labels = optimistic ?? ticket.issue.labels;
  const listboxShown = editing && suggestions.length > 0;
  const activeSuggestion = active >= 0 ? suggestions[active] : undefined;

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  const closeEditor = () => {
    suggestSeq.current += 1;
    clearRow();
    setEditing(false);
    setDraft("");
    setSuggestions([]);
    setActive(-1);
    setSuggestLoading(false);
    setSuggestError(null);
    setError(null);
  };

  useEffect(() => {
    if (!editing) {
      suggestSeq.current += 1;
      return;
    }
    const trimmed = draft.trim();
    if (trimmed === "") {
      suggestSeq.current += 1;
      return;
    }
    const seq = ++suggestSeq.current;
    let live = true;
    const existing = new Set(labels.map((label) => label.toLowerCase()));
    const timer = window.setTimeout(() => {
      commands
        .labelSuggestions(trimmed)
        .then((result) => {
          if (!live || !alive.current || seq !== suggestSeq.current) return;
          setSuggestLoading(false);
          if (result.status === "ok") {
            setSuggestions(
              result.data
                .filter((value) => !existing.has(value.toLowerCase()))
                .slice(0, 8),
            );
            setActive(-1);
            setSuggestError(null);
          } else {
            setSuggestions([]);
            setSuggestError(commandErrorMessage(result.error));
          }
        })
        .catch((reason: unknown) => {
          if (!live || !alive.current || seq !== suggestSeq.current) return;
          setSuggestLoading(false);
          setSuggestions([]);
          setSuggestError(commandErrorMessage(reason));
        });
    }, 200);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [editing, draft, labels, alive]);

  const write = async (
    add: string[],
    remove: string[],
    nextLabels: string[],
    message: string,
    undoAdd: string[],
    undoRemove: string[],
  ) => {
    if (saving) return;
    setError(null);
    setSaving(true);
    setOptimistic(nextLabels);
    const result = await runCommand(() => commands.setTicketLabels(key, add, remove));
    if (alive.current) {
      setSaving(false);
      setOptimistic(null);
    }
    if (result.status === "ok") {
      publishTicketUpdate(result.data);
      if (alive.current) onTicket(result.data);
      showUndo(
        toast,
        key,
        `${key} ${message}`,
        () => commands.setTicketLabels(key, undoAdd, undoRemove),
        alive,
        onTicket,
      );
    } else {
      const reason = commandErrorMessage(result.error);
      if (alive.current) setError(reason);
      else toast?.show(`Couldn't save ${key} labels: ${reason}`);
    }
  };

  const openEditor = () => {
    if (!editable || saving) return;
    lockRow();
    setSuggestions([]);
    setActive(-1);
    setSuggestLoading(false);
    setSuggestError(null);
    setError(null);
    setDraft("");
    setEditing(true);
  };

  const addLabel = (raw: string) => {
    if (!editable || !canAdd || saving) return;
    const label = raw.trim();
    if (label === "") return;
    if (/\s/.test(label)) {
      setError("Labels can't contain spaces.");
      return;
    }
    if (labels.some((existing) => existing.toLowerCase() === label.toLowerCase())) {
      setError("That label is already on this ticket.");
      return;
    }
    setDraft("");
    setSuggestions([]);
    setActive(-1);
    void write([label], [], [...labels, label], "label added", [], [label]);
  };

  const removeLabel = (label: string) => {
    if (!editable || !canRemove || saving) return;
    setError(null);
    void write(
      [],
      [label],
      labels.filter((existing) => existing !== label),
      "label removed",
      [label],
      [],
    );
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
      if (suggestions.length === 0) return;
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setActive((index) => {
        if (index < 0) return delta > 0 ? 0 : suggestions.length - 1;
        return (index + delta + suggestions.length) % suggestions.length;
      });
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (active >= 0 && suggestions[active] !== undefined) addLabel(suggestions[active] as string);
      else addLabel(draft);
    }
  };

  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    const related = event.relatedTarget as Node | null;
    if (related && (event.currentTarget.contains(related) || panelRef.current?.contains(related))) {
      return;
    }
    closeEditor();
  };

  const chipItems = labels.map((label) => (
    <span className="chip dl-chip" key={label}>
      {label}
      {editing && canRemove ? (
        <button
          type="button"
          className="dl-chip-x"
          aria-label={`Remove ${label}`}
          aria-disabled={saving || undefined}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            removeLabel(label);
            inputRef.current?.focus();
          }}
        >
          <Icon name="x" />
        </button>
      ) : null}
    </span>
  ));

  const display =
    labels.length > 0 ? (
      labels.map((label) => (
        <span className="chip dl-chip" key={label}>
          {label}
        </span>
      ))
    ) : (
      <span className="muted">None</span>
    );

  const popoverOpen =
    editing &&
    (labels.length > 0 ||
      suggestions.length > 0 ||
      suggestError !== null ||
      error !== null);

  return (
    <>
      <dt>Labels</dt>
      <dd ref={rowRef} style={rowStyle} className={"dl-dd" + (editable ? " editable" : "")}>
        {editing ? (
          <div
            className="dl-editor lb-editor"
            role="group"
            aria-label="Edit Labels"
            onBlur={onBlur}
            onKeyDown={onKeyDown}
          >
            <div className="lb-input-row" ref={anchorRef}>
              {suggestLoading ? <Spinner /> : <Icon name="search" />}
              <input
                ref={inputRef}
                className="inp lb-input"
                type="text"
                aria-label="Add label"
                placeholder="Add label"
                role="combobox"
                aria-expanded={listboxShown}
                aria-controls={listboxShown ? listId : undefined}
                aria-activedescendant={
                  listboxShown && activeSuggestion ? `${listId}-opt-${active}` : undefined
                }
                aria-autocomplete="list"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                // Not disabled while saving: disabling the focused input would
                // blur it and close the editor after every label.
                disabled={!canAdd}
                value={draft}
                onChange={(event) => {
                  const value = event.target.value;
                  setDraft(value);
                  setError(null);
                  setSuggestions([]);
                  setActive(-1);
                  if (value.trim() === "") {
                    setSuggestLoading(false);
                    setSuggestError(null);
                  } else {
                    setSuggestLoading(true);
                    setSuggestError(null);
                  }
                }}
              />
            </div>
            {popoverOpen ? (
              <SidebarPopover anchorRef={anchorRef} onClose={closeEditor} panelRef={panelRef}>
                {labels.length > 0 ? <div className="lb-chips">{chipItems}</div> : null}
                {suggestError !== null ? (
                  <span className="dl-note" role="status">
                    Couldn't load suggestions
                  </span>
                ) : null}
                {suggestions.length > 0 ? (
                  <ul className="lb-suggest" id={listId} role="listbox" aria-label="Label suggestions">
                    {suggestions.map((suggestion, index) => (
                      <li key={suggestion} role="presentation">
                        <button
                          id={`${listId}-opt-${index}`}
                          type="button"
                          role="option"
                          aria-selected={index === active}
                          className={"lb-opt" + (index === active ? " on" : "")}
                          tabIndex={-1}
                          onMouseDown={(event) => event.preventDefault()}
                          onMouseEnter={() => setActive(index)}
                          onClick={() => addLabel(suggestion)}
                        >
                          {suggestion}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {error !== null ? (
                  <span className="dl-err" role="alert">
                    {error}
                  </span>
                ) : null}
              </SidebarPopover>
            ) : null}
          </div>
        ) : editable ? (
          <button
            type="button"
            className="dl-val"
            aria-label="Edit Labels"
            aria-busy={saving || undefined}
            aria-disabled={saving || undefined}
            onClick={() => {
              if (!saving) openEditor();
            }}
          >
            {display}
          </button>
        ) : (
          <span className="dl-ro">{display}</span>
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

// ---- Request participants and Approvers -----------------------------------

type PeopleFieldProps = FieldProps & {
  title: string;
  noun: string;
  kind: "participants" | "approvers";
  people: UserRef[];
};

function PeopleField({
  ticket,
  field,
  title,
  noun,
  kind,
  people,
  onTicket,
  toast,
}: PeopleFieldProps) {
  const key = ticket.issue.key;
  const alive = useAliveRef();
  const [editing, setEditing] = useState(false);
  const [rowRef, rowStyle, lockRow, clearRow] = useRowLock(editing);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [optimistic, setOptimistic] = useState<UserRef[] | null>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  const search = usePeopleSearch(editing, query, alive);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const canAdd = supportsOperation(field, "add") || supportsOperation(field, "set");
  const canRemove = supportsOperation(field, "remove") || supportsOperation(field, "set");
  const editable = canAdd || canRemove;
  const current = optimistic ?? people;
  const reporterId = ticket.issue.reporter?.accountId;
  const choices = (search.users ?? []).filter(
    (candidate) =>
      !current.some((person) => person.accountId === candidate.accountId) &&
      !(kind === "participants" && candidate.accountId === reporterId),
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
    setError(null);
  };

  const openEditor = () => {
    if (!editable || saving) return;
    lockRow();
    search.reset();
    setError(null);
    setQuery("");
    setActive(-1);
    setEditing(true);
  };

  /** When Jira couldn't be re-read after the write, the backend only knows
   * account ids for newly added people; show the picked people instead. */
  const withPeople = (next: Ticket, picked: UserRef[]): Ticket => {
    if (picked.length === 0) return next;
    const list = kind === "participants" ? next.issue.requestParticipants : next.issue.approvers;
    let changed = false;
    const merged = list.map((person) => {
      const choice = picked.find((user) => user.accountId === person.accountId);
      if (
        choice &&
        (person.displayName === person.accountId || person.displayName.trim() === "")
      ) {
        changed = true;
        return choice;
      }
      return person;
    });
    if (!changed) return next;
    return kind === "participants"
      ? { ...next, issue: { ...next.issue, requestParticipants: merged } }
      : { ...next, issue: { ...next.issue, approvers: merged } };
  };

  const writeError = (failure: unknown, added: UserRef[], fieldKey: string): string => {
    if (
      added.length > 0 &&
      fieldKey !== "" &&
      failure !== null &&
      typeof failure === "object" &&
      "kind" in failure &&
      failure.kind === "invalid" &&
      "message" in failure &&
      typeof failure.message === "string" &&
      failure.message.includes(`${fieldKey}:`)
    ) {
      const names = added.map((person) => person.displayName).join(", ");
      const role =
        kind === "approvers"
          ? added.length > 1
            ? "approvers"
            : "an approver"
          : added.length > 1
            ? "participants"
            : "a participant";
      return `Jira didn't accept ${names} as ${role}`;
    }
    return commandErrorMessage(failure);
  };

  const write = async (
    add: UserRef[],
    remove: UserRef[],
    next: UserRef[],
    message: string,
  ) => {
    if (saving) return;
    const fieldKey = field?.key ?? "";
    const addIds = add.map((person) => person.accountId);
    const removeIds = remove.map((person) => person.accountId);
    setError(null);
    setSaving(true);
    setOptimistic(next);
    const run = () =>
      kind === "participants"
        ? commands.setTicketParticipants(key, fieldKey, addIds, removeIds)
        : commands.setTicketApprovers(key, fieldKey, addIds, removeIds);
    const result = await runCommand(run);
    if (alive.current) {
      setSaving(false);
      setOptimistic(null);
      if (result.status === "error") setError(writeError(result.error, add, fieldKey));
    }
    if (result.status === "ok") {
      const shown = withPeople(result.data, add);
      publishTicketUpdate(shown);
      if (alive.current) onTicket(shown);
      const undo = () => {
        const undone =
          kind === "participants"
            ? commands.setTicketParticipants(key, fieldKey, removeIds, addIds)
            : commands.setTicketApprovers(key, fieldKey, removeIds, addIds);
        return undone.then((result) =>
          result.status === "ok"
            ? { ...result, data: withPeople(result.data, remove) }
            : result,
        );
      };
      showUndo(toast, key, `${key} ${message}`, undo, alive, onTicket);
    } else if (!alive.current) {
      toast?.show(`Couldn't save ${key} ${noun}: ${writeError(result.error, add, fieldKey)}`);
    }
  };

  const addPerson = (person: UserRef) => {
    if (saving || !canAdd) return;
    if (current.some((existing) => existing.accountId === person.accountId)) return;
    setQuery("");
    search.reset();
    setActive(-1);
    inputRef.current?.focus();
    void write([person], [], [...current, person], `${noun} added`);
  };

  const removePerson = (person: UserRef) => {
    if (saving || !canRemove) return;
    void write(
      [],
      [person],
      current.filter((existing) => existing.accountId !== person.accountId),
      `${noun} removed`,
    );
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
      const person = choices[active];
      if (person) {
        event.preventDefault();
        addPerson(person);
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

  const peopleDisplay =
    current.length > 0 ? (
      current.map((person) => (
        <span className="dl-person" key={person.accountId}>
          <Avatar
            className="av sm"
            label={formatInitials(person.displayName)}
            url={person.avatarUrl}
          />
          <span>{person.displayName}</span>
        </span>
      ))
    ) : (
      <span className="muted">None</span>
    );

  const popoverOpen =
    editing &&
    (current.length > 0 ||
      search.users !== null ||
      search.error !== null ||
      error !== null);

  return (
    <>
      <dt>{title}</dt>
      <dd ref={rowRef} style={rowStyle} className={"dl-dd" + (editable ? " editable" : "")}>
        {editing ? (
          <div
            className="dl-editor rp-editor"
            role="group"
            aria-label={`Edit ${title}`}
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
            {popoverOpen ? (
              <SidebarPopover anchorRef={anchorRef} onClose={closeEditor} panelRef={panelRef}>
                {current.length > 0 ? (
                  <div className="dl-chip-row">
                    {current.map((person) => (
                      <span className="chip dl-chip dl-person-chip" key={person.accountId}>
                        <Avatar
                          className="av sm"
                          label={formatInitials(person.displayName)}
                          url={person.avatarUrl}
                        />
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
                {search.error !== null ? (
                  <span className="dl-err" role="alert">
                    {search.error}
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
                            className={reporterDisplay(user, "me").className}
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
                {error !== null ? (
                  <span className="dl-err" role="alert">
                    {error}
                  </span>
                ) : null}
              </SidebarPopover>
            ) : null}
          </div>
        ) : editable ? (
          <button
            type="button"
            className="dl-val dl-people"
            aria-label={`Edit ${title}`}
            aria-busy={saving || undefined}
            aria-disabled={saving || undefined}
            onClick={openEditor}
          >
            {peopleDisplay}
          </button>
        ) : (
          <span className="dl-ro dl-people">{peopleDisplay}</span>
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

// ---- Resolution -----------------------------------------------------------

function ResolutionField({ ticket, field, onTicket, toast }: FieldProps) {
  const key = ticket.issue.key;
  const alive = useAliveRef();
  const [editing, setEditing] = useState(false);
  const focusBack = useFocusBack(editing);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [optimistic, setOptimistic] = useState<string | null | undefined>(undefined);
  const [draft, setDraft] = useState("");
  const initialDraft = useRef("");
  const skipBlur = useRef(false);
  const selectRef = useRef<HTMLSelectElement>(null);

  const editable = supportsOperation(field, "set");
  const allowedValues: NamedChoice[] = field?.allowedValues ?? [];
  const current = optimistic !== undefined ? optimistic : (ticket.issue.resolution ?? null);

  useEffect(() => {
    if (editing) selectRef.current?.focus();
  }, [editing]);

  const closeEditor = () => {
    setEditing(false);
    setError(null);
  };

  const openEditor = () => {
    if (!editable || saving) return;
    const matched = current ? allowedValues.find((value) => value.name === current) : undefined;
    const nextDraft = matched?.id ?? "";
    initialDraft.current = nextDraft;
    skipBlur.current = false;
    setDraft(nextDraft);
    setError(null);
    setEditing(true);
  };

  const write = async (
    resolutionId: string | null,
    nextName: string | null,
    previousName: string | null,
  ) => {
    if (saving) return;
    setError(null);
    setSaving(true);
    setOptimistic(nextName);
    const result = await runCommand(() => commands.setTicketResolution(key, resolutionId));
    if (alive.current) {
      setSaving(false);
      setOptimistic(undefined);
      if (result.status === "error") setError(commandErrorMessage(result.error));
    }
    if (result.status === "ok") {
      publishTicketUpdate(result.data);
      if (alive.current) onTicket(result.data);
      const previousId = previousName
        ? (allowedValues.find((value) => value.name === previousName)?.id ?? null)
        : null;
      const canUndo = previousName === null || previousId !== null;
      const message = `${key} ${nextName === null ? "resolution cleared" : "resolution updated"}`;
      if (canUndo) {
        showUndo(
          toast,
          key,
          message,
          () => commands.setTicketResolution(key, previousId),
          alive,
          onTicket,
        );
      } else {
        toast?.show(message);
      }
    } else if (!alive.current) {
      toast?.show(`Couldn't save ${key} resolution: ${commandErrorMessage(result.error)}`);
    }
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
    const chosen = draft === "" ? undefined : allowedValues.find((value) => value.id === draft);
    if (draft !== "" && !chosen) {
      closeEditor();
      return;
    }
    const nextName = chosen?.name ?? null;
    skipBlur.current = true;
    setEditing(false);
    void write(draft === "" ? null : draft, nextName, current);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLSelectElement>) => {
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

  const display = current ? current : <span className="muted">None</span>;
  const reason = "Jira only allows changing Resolution on a transition for this ticket.";

  return (
    <>
      <dt>Resolution</dt>
      <dd ref={focusBack} className={"dl-dd" + (editable ? " editable" : "")}>
        {editing ? (
          <select
            ref={selectRef}
            className="sel dl-sel"
            aria-label="Resolution"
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
          >
            <option value="">None</option>
            {allowedValues.map((value) => (
              <option key={value.id} value={value.id}>
                {value.name}
              </option>
            ))}
          </select>
        ) : editable ? (
          <button
            type="button"
            className="dl-val"
            aria-label="Edit Resolution"
            aria-busy={saving || undefined}
            aria-disabled={saving || undefined}
            onClick={openEditor}
          >
            {display}
          </button>
        ) : (
          <span className="dl-ro" title={reason}>
            {display}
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

// ---- Components and Fix versions -----------------------------------------

type ChoiceListProps = FieldProps & {
  title: string;
  fieldKey: "components" | "fixVersions";
  values: NamedChoice[];
};

function ChoiceListField({
  ticket,
  field,
  toast,
  onTicket,
  title,
  fieldKey,
  values,
}: ChoiceListProps) {
  const key = ticket.issue.key;
  const label = title.toLowerCase();
  const alive = useAliveRef();
  const [editing, setEditing] = useState(false);
  const [rowRef, rowStyle, lockRow, clearRow] = useRowLock(editing);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [optimistic, setOptimistic] = useState<NamedChoice[] | null>(null);
  const [draft, setDraft] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const initialDraft = useRef<Set<string>>(new Set());
  const committing = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  const allowedValues: NamedChoice[] = field?.allowedValues ?? [];
  const archived = values.filter(
    (value) => !allowedValues.some((allowed) => allowed.id === value.id),
  );
  const archivedIds = new Set(archived.map((value) => value.id));
  const options = [...allowedValues, ...archived];
  const current = optimistic ?? values;
  const currentIds = values.map((value) => value.id);
  const editable = supportsOperation(field, "set") && allowedValues.length > 0;
  const needle = filter.trim().toLowerCase();
  const visibleOptions =
    needle === ""
      ? options
      : options.filter((value) => value.name.toLowerCase().includes(needle));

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
    committing.current = false;
    setDraft(new Set(next));
    setFilter("");
    setError(null);
    setEditing(true);
  };

  const write = async (ids: string[], nextValues: NamedChoice[]) => {
    if (saving) return;
    setError(null);
    setSaving(true);
    setOptimistic(nextValues);
    const run = () =>
      fieldKey === "components"
        ? commands.setTicketComponents(key, ids)
        : commands.setTicketFixVersions(key, ids);
    const result = await runCommand(run);
    if (alive.current) {
      setSaving(false);
      setOptimistic(null);
      if (result.status === "error") setError(commandErrorMessage(result.error));
    }
    if (result.status === "ok") {
      publishTicketUpdate(result.data);
      if (alive.current) onTicket(result.data);
      showUndo(
        toast,
        key,
        `${key} ${label} updated`,
        () =>
          fieldKey === "components"
            ? commands.setTicketComponents(key, currentIds)
            : commands.setTicketFixVersions(key, currentIds),
        alive,
        onTicket,
      );
    } else if (!alive.current) {
      toast?.show(`Couldn't save ${key} ${label}: ${commandErrorMessage(result.error)}`);
    }
  };

  const commitIfChanged = () => {
    if (saving || committing.current) return;
    const same =
      draft.size === initialDraft.current.size &&
      Array.from(draft).every((id) => initialDraft.current.has(id));
    if (same) {
      closeEditor();
      return;
    }
    committing.current = true;
    const chosen = options.filter((value) => draft.has(value.id));
    const ids = chosen.map((value) => value.id);
    clearRow();
    setEditing(false);
    setFilter("");
    void write(ids, chosen);
  };

  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    const related = event.relatedTarget as Node | null;
    if (related && (event.currentTarget.contains(related) || panelRef.current?.contains(related))) {
      return;
    }
    commitIfChanged();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeEditor();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (!target) return;
    if (target === inputRef.current) {
      if (event.key !== "ArrowDown") return;
      const first =
        panelRef.current?.querySelector<HTMLElement>('[role="checkbox"]:not([aria-disabled="true"])');
      if (first) {
        event.preventDefault();
        first.focus();
      }
      return;
    }
    if (target.getAttribute("role") !== "checkbox") return;
    const items = Array.from(
      panelRef.current?.querySelectorAll<HTMLElement>(
        '[role="checkbox"]:not([aria-disabled="true"])',
      ) ?? [],
    );
    const index = items.indexOf(target);
    if (index < 0 || items.length === 0) return;
    event.preventDefault();
    const delta = event.key === "ArrowDown" ? 1 : -1;
    items[(index + delta + items.length) % items.length]?.focus();
  };

  const chips =
    current.length > 0 ? (
      current.map((value) => (
        <span className="chip dl-chip" key={value.id}>
          {value.name}
        </span>
      ))
    ) : (
      <span className="muted">None</span>
    );

  return (
    <>
      <dt>{title}</dt>
      <dd ref={rowRef} style={rowStyle} className={"dl-dd" + (editable ? " editable" : "")}>
        {editing ? (
          <div
            className="dl-editor cl-editor"
            role="group"
            aria-label={`Edit ${title}`}
            onBlur={onBlur}
            onKeyDown={onKeyDown}
          >
            <div className="rp-search cl-search" ref={anchorRef}>
              <Icon name="search" />
              <input
                ref={inputRef}
                className="inp rp-input cl-filter"
                type="text"
                aria-label={`Filter ${title}`}
                placeholder={`Filter ${label}`}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            </div>
            <SidebarPopover anchorRef={anchorRef} onClose={commitIfChanged} panelRef={panelRef}>
              <div className="cl-options">
                {visibleOptions.map((value) => {
                  const checked = draft.has(value.id);
                  const isArchived = archivedIds.has(value.id);
                  return (
                    <button
                      key={value.id}
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      aria-disabled={isArchived || undefined}
                      title={isArchived ? "Archived" : undefined}
                      className={"cl-opt" + (checked ? " on" : "")}
                      onClick={() => {
                        if (isArchived) return;
                        setDraft((previous) => {
                          const next = new Set(previous);
                          if (next.has(value.id)) next.delete(value.id);
                          else next.add(value.id);
                          return next;
                        });
                      }}
                    >
                      <span className="cl-tick" aria-hidden="true">
                        {checked ? <Icon name="check" /> : null}
                      </span>
                      <span className="cl-name">{value.name}</span>
                    </button>
                  );
                })}
                {visibleOptions.length === 0 ? (
                  <div className="rp-empty">No matches</div>
                ) : null}
              </div>
              <button
                type="button"
                className="btn sm cl-done"
                disabled={saving}
                onClick={commitIfChanged}
              >
                Done
              </button>
            </SidebarPopover>
          </div>
        ) : editable ? (
          <button
            type="button"
            className="dl-val"
            aria-label={`Edit ${title}`}
            aria-busy={saving || undefined}
            aria-disabled={saving || undefined}
            onClick={openEditor}
          >
            {chips}
          </button>
        ) : (
          <span className="dl-ro">{chips}</span>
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

// ---- Due date -------------------------------------------------------------

function DueDateField({ ticket, field, onTicket, toast }: FieldProps) {
  const key = ticket.issue.key;
  const alive = useAliveRef();
  const [editing, setEditing] = useState(false);
  const focusBack = useFocusBack(editing);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [optimistic, setOptimistic] = useState<string | null | undefined>(undefined);
  const [draft, setDraft] = useState("");
  const initialDraft = useRef("");
  const skipBlur = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const editable = supportsOperation(field, "set");
  const current = optimistic !== undefined ? optimistic : (ticket.issue.dueDate ?? null);

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  const closeEditor = () => {
    setEditing(false);
    setError(null);
  };

  const openEditor = () => {
    if (!editable || saving) return;
    const next = current ?? "";
    initialDraft.current = next;
    skipBlur.current = false;
    setDraft(next);
    setError(null);
    setEditing(true);
  };

  const write = async (next: string | null, previous: string | null) => {
    if (saving) return;
    setError(null);
    setSaving(true);
    setOptimistic(next);
    const result = await runCommand(() => commands.setTicketDueDate(key, next));
    if (alive.current) {
      setSaving(false);
      setOptimistic(undefined);
      if (result.status === "error") setError(commandErrorMessage(result.error));
    }
    if (result.status === "ok") {
      publishTicketUpdate(result.data);
      if (alive.current) onTicket(result.data);
      showUndo(
        toast,
        key,
        `${key} ${next === null ? "due date cleared" : "due date updated"}`,
        () => commands.setTicketDueDate(key, previous),
        alive,
        onTicket,
      );
    } else if (!alive.current) {
      toast?.show(`Couldn't save ${key} due date: ${commandErrorMessage(result.error)}`);
    }
  };

  const commitIfChanged = () => {
    if (saving || skipBlur.current) {
      skipBlur.current = false;
      return;
    }
    const trimmed = draft.trim();
    if (trimmed === initialDraft.current) {
      closeEditor();
      return;
    }
    const next = trimmed === "" ? null : trimmed;
    skipBlur.current = true;
    setEditing(false);
    void write(next, current);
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

  const display = current ? formatDueDate(current) : <span className="muted">None</span>;
  const reason = "Due date can't be changed on this ticket.";

  return (
    <>
      <dt>Due date</dt>
      <dd ref={focusBack} className={"dl-dd" + (editable ? " editable" : "")}>
        {editing ? (
          <input
            ref={inputRef}
            className="inp dl-date"
            type="date"
            aria-label="Due date"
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
        ) : editable ? (
          <button
            type="button"
            className="dl-val"
            aria-label="Edit Due date"
            aria-busy={saving || undefined}
            aria-disabled={saving || undefined}
            onClick={openEditor}
          >
            {display}
          </button>
        ) : (
          <span className="dl-ro" title={reason}>
            {display}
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

export type DetailsSidebarProps = {
  ticket: Ticket;
  spaceName: string;
  me: string;
  now: number;
  onTicket: (ticket: Ticket) => void;
  onOpenSettings?: (section: "tickets") => void;
};

type EmptyEditable = { components: boolean; fixVersions: boolean; dueDate: boolean };

/** Which empty optional fields the last ticket opened in each Space could
 * set. Editmeta loads after the ticket, so this keeps those rows from popping
 * in; tickets in one Space nearly always share an edit screen. */
const emptyEditableBySpace = new Map<string, EmptyEditable>();

function emptyEditableFrom(fields: Map<string, TicketField>): EmptyEditable {
  const choice = (key: string) => {
    const field = fields.get(key);
    return supportsOperation(field, "set") && (field?.allowedValues?.length ?? 0) > 0;
  };
  return {
    components: choice("components"),
    fixVersions: choice("fixVersions"),
    dueDate: supportsOperation(fields.get("duedate"), "set"),
  };
}

const PARTICIPANTS_SCHEMA = "com.atlassian.servicedesk:sd-request-participants";

const BUILTIN_MORE_FIELD_KEYS: ReadonlySet<string> = new Set([
  "reporter",
  "requestType",
  "created",
  "updated",
  "labels",
  "resolution",
  "space",
  "components",
  "fixVersions",
  "duedate",
  "requestParticipants",
  "organizations",
  "summary",
  "status",
  "priority",
  "assignee",
  "description",
  "project",
  "issuetype",
  "attachment",
]);

const READ_ONLY_KINDS: ReadonlySet<CustomFieldKind> = new Set<CustomFieldKind>([
  "paragraph",
  "cascading",
  "versions",
  "groups",
]);

const SUPPORTED_CACHED_KINDS: ReadonlySet<string> = new Set<CustomFieldKind>([
  "text",
  "paragraph",
  "number",
  "url",
  "date",
  "dateTime",
  "select",
  "multiSelect",
  "user",
  "multiUser",
  "labels",
  "cascading",
  "versions",
  "groups",
]);

function isSupportedCachedKind(kind: string): kind is CustomFieldKind {
  return SUPPORTED_CACHED_KINDS.has(kind);
}

function customFieldEditable(kind: CustomFieldKind, field: TicketField | undefined): boolean {
  if (!field || READ_ONLY_KINDS.has(kind)) return false;
  if (kind === "multiUser") {
    return (
      supportsOperation(field, "add") ||
      supportsOperation(field, "remove") ||
      supportsOperation(field, "set")
    );
  }
  return supportsOperation(field, "set");
}

type MoreFieldItem =
  | { type: "approvers"; key: string; order: number | null }
  | { type: "custom"; order: number | null; entry: CustomFieldEntry };

function buildMoreFieldItems(
  meta: TicketFields | null,
  fields: Map<string, TicketField>,
  values: CustomFieldValue[],
  approversFieldKey: string | null,
  showApprovers: boolean,
): MoreFieldItem[] {
  const valuesById = new Map<string, CustomFieldValue>();
  for (const value of values) valuesById.set(value.fieldId, value);
  const orderByKey = new Map<string, number>();
  meta?.fields.forEach((field, index) => orderByKey.set(field.key, index));
  const seen = new Set<string>();
  const items: MoreFieldItem[] = [];
  for (const def of meta?.customFields ?? []) {
    if (seen.has(def.id)) continue;
    if (
      BUILTIN_MORE_FIELD_KEYS.has(def.id) ||
      (approversFieldKey !== null && def.id.toLowerCase() === approversFieldKey.toLowerCase())
    ) {
      continue;
    }
    seen.add(def.id);
    const metaField = fields.get(def.id);
    const rawValue = valuesById.get(def.id);
    const value = rawValue && isSupportedCachedKind(rawValue.kind) ? rawValue : undefined;
    const hasValue =
      value !== undefined &&
      (value.tooLarge || customValueHasContent(parseCustomValue(value.valueJson)));
    const editable = customFieldEditable(def.kind, metaField) && value?.tooLarge !== true;
    if (!editable && !hasValue) continue;
    items.push({
      type: "custom",
      order: orderByKey.get(def.id) ?? null,
      entry: { id: def.id, name: def.name, kind: def.kind, value, metaField, editable },
    });
  }
  for (const value of values) {
    if (seen.has(value.fieldId)) continue;
    if (!isSupportedCachedKind(value.kind)) continue;
    if (!value.tooLarge && !customValueHasContent(parseCustomValue(value.valueJson))) continue;
    seen.add(value.fieldId);
    const fallbackName = value.name.trim() !== "" ? value.name : value.fieldId;
    items.push({
      type: "custom",
      order: null,
      entry: {
        id: value.fieldId,
        name: fallbackName,
        kind: value.kind,
        value,
        metaField: undefined,
        editable: false,
      },
    });
  }
  if (approversFieldKey !== null && showApprovers) {
    items.push({
      type: "approvers",
      key: approversFieldKey,
      order: orderByKey.get(approversFieldKey) ?? null,
    });
  }
  const nameOf = (item: MoreFieldItem) =>
    item.type === "custom" ? item.entry.name : "Approvers";
  items.sort((a, b) => {
    if (a.order !== null && b.order !== null) return a.order - b.order;
    if (a.order !== null) return -1;
    if (b.order !== null) return 1;
    return nameOf(a).localeCompare(nameOf(b));
  });
  return items;
}

export function DetailsSidebar({
  ticket,
  spaceName,
  me,
  now,
  onTicket,
  onOpenSettings,
}: DetailsSidebarProps) {
  const [storedFields] = useUiState<DetailsFields>(
    "ticketDetailsFields",
    DEFAULT_DETAILS_FIELDS,
  );
  const visibility = normaliseDetailsFields(storedFields);
  const [metaState, setMetaState] = useState<{
    key: string;
    meta: TicketFields | null;
    error: string | null;
  }>({ key: ticket.issue.key, meta: null, error: null });
  const metaSeq = useRef(0);
  const toast = useOptionalToast();
  const key = ticket.issue.key;
  const issue = ticket.issue;
  const meta = metaState.key === key ? metaState.meta : null;
  const metaError = metaState.key === key ? metaState.error : null;
  const statusId = issue.status.id;
  const statusName = issue.status.name;
  const updated = issue.updated;

  useEffect(() => {
    let live = true;
    const seq = ++metaSeq.current;
    // Refetch when the status or ticket changes, keeping the previous meta
    // shown while the new one loads so the rail doesn't flicker.
    void [statusId, statusName, updated];
    commands
      .ticketFields(key)
      .then((result) => {
        if (!live || seq !== metaSeq.current) return;
        if (result.status === "ok") {
          setMetaState({ key, meta: result.data, error: null });
        } else {
          const error = commandErrorMessage(result.error);
          setMetaState((previous) =>
            previous.key === key
              ? { ...previous, error }
              : { key, meta: null, error },
          );
        }
      })
      .catch((reason: unknown) => {
        if (!live || seq !== metaSeq.current) return;
        const error = commandErrorMessage(reason);
        setMetaState((previous) =>
          previous.key === key ? { ...previous, error } : { key, meta: null, error },
        );
      });
    return () => {
      live = false;
    };
  }, [key, statusId, statusName, updated]);

  const fields = useMemo(() => {
    const map = new Map<string, TicketField>();
    for (const field of meta?.fields ?? []) map.set(field.key, field);
    return map;
  }, [meta]);

  // Empty optional fields show (as None) when Jira lets them be set, so the
  // first value can be added; otherwise only fields with a value show.
  const emptyEditable = meta
    ? emptyEditableFrom(fields)
    : emptyEditableBySpace.get(issue.spaceKey);
  useEffect(() => {
    if (meta) emptyEditableBySpace.set(issue.spaceKey, emptyEditableFrom(fields));
  }, [meta, fields, issue.spaceKey]);
  const hasComponents = issue.components.length > 0 || emptyEditable?.components === true;
  const hasFixVersions = issue.fixVersions.length > 0 || emptyEditable?.fixVersions === true;
  const hasDueDate =
    (typeof issue.dueDate === "string" && issue.dueDate.trim() !== "") ||
    emptyEditable?.dueDate === true;
  const hasOrganizations = issue.organizations.length > 0;
  const participantsField = meta?.fields.find(
    (field) => field.schemaCustom === PARTICIPANTS_SCHEMA,
  );
  const approversFieldKey = meta?.approversFieldKey ?? null;
  const approversField = approversFieldKey ? fields.get(approversFieldKey) : undefined;
  const inServiceDeskSpace =
    ticket.space?.space.serviceDeskId != null || ticket.isRequest;
  const showParticipants =
    visibility.requestParticipants &&
    (inServiceDeskSpace || issue.requestParticipants.length > 0);
  // Approvers always lives in More fields when this ticket's editmeta has
  // the Approvers field, on any status; the Details settings switch can hide it.
  const showApprovers = visibility.approvers && approversFieldKey !== null;
  const moreItems = useMemo(
    () =>
      buildMoreFieldItems(
        meta,
        fields,
        ticket.customFields,
        approversFieldKey,
        showApprovers,
      ),
    [meta, fields, ticket.customFields, approversFieldKey, showApprovers],
  );

  return (
    <section className="rail-details" aria-labelledby="tk-details-h">
      <div className="rail-head">
        <h2 id="tk-details-h">Details</h2>
        <button
          type="button"
          className="rail-cog"
          aria-label="Ticket settings"
          title="Ticket settings"
          onClick={() => onOpenSettings?.("tickets")}
        >
          <Icon name="gear" />
        </button>
      </div>
      {metaError !== null ? (
        <p className="dl-meta-err" role="alert">
          Couldn't load field permissions.
        </p>
      ) : null}
      <dl className="dl">
        {visibility.reporter ? (
          <ReporterField
            ticket={ticket}
            field={fields.get("reporter")}
            spaceName={spaceName}
            me={me}
            onTicket={onTicket}
            toast={toast}
          />
        ) : null}
        {visibility.requestType ? (
          <>
            <dt>Request type</dt>
            <dd className="dl-dd">
              <span className="dl-ro">
                {issue.requestType ? issue.requestType : <span className="muted">None</span>}
              </span>
            </dd>
          </>
        ) : null}
        {visibility.created ? (
          <>
            <dt>Created</dt>
            <dd className="dl-dd">
              <span className="dl-ro" title={formatFullTime(issue.created)}>
                {formatRailDate(issue.created, now)}
              </span>
            </dd>
          </>
        ) : null}
        {visibility.updated ? (
          <>
            <dt>Updated</dt>
            <dd className="dl-dd">
              <span className="dl-ro" title={formatFullTime(issue.updated)}>
                {formatRailDate(issue.updated, now)}
              </span>
            </dd>
          </>
        ) : null}
        {visibility.labels ? (
          <LabelsField
            ticket={ticket}
            field={fields.get("labels")}
            onTicket={onTicket}
            toast={toast}
          />
        ) : null}
        {visibility.resolution ? (
          <ResolutionField
            ticket={ticket}
            field={fields.get("resolution")}
            onTicket={onTicket}
            toast={toast}
          />
        ) : null}
        {visibility.space ? (
          <>
            <dt>Space</dt>
            <dd className="dl-dd">
              <span className="dl-ro">
                {spaceName ? spaceName : <span className="muted">None</span>}
              </span>
            </dd>
          </>
        ) : null}
        {visibility.components && hasComponents ? (
          <ChoiceListField
            ticket={ticket}
            field={fields.get("components")}
            title="Components"
            fieldKey="components"
            values={issue.components}
            onTicket={onTicket}
            toast={toast}
          />
        ) : null}
        {visibility.fixVersions && hasFixVersions ? (
          <ChoiceListField
            ticket={ticket}
            field={fields.get("fixVersions")}
            title="Fix versions"
            fieldKey="fixVersions"
            values={issue.fixVersions}
            onTicket={onTicket}
            toast={toast}
          />
        ) : null}
        {visibility.dueDate && hasDueDate ? (
          <DueDateField
            ticket={ticket}
            field={fields.get("duedate")}
            onTicket={onTicket}
            toast={toast}
          />
        ) : null}
        {showParticipants ? (
          <PeopleField
            ticket={ticket}
            field={participantsField}
            title="Request participants"
            noun="participants"
            kind="participants"
            people={issue.requestParticipants}
            onTicket={onTicket}
            toast={toast}
          />
        ) : null}
        {visibility.organizations && hasOrganizations ? (
          <>
            <dt>Organizations</dt>
            <dd className="dl-dd">
              <span className="dl-ro">
                {issue.organizations.map((organization) => (
                  <span className="chip dl-chip" key={organization}>
                    {organization}
                  </span>
                ))}
              </span>
            </dd>
          </>
        ) : null}
      </dl>
      {moreItems.length > 0 ? (
        <MoreFieldsSection>
          <dl className="mf-dl">
            {moreItems.map((item) =>
              item.type === "approvers" ? (
                <PeopleField
                  key={`approvers-${item.key}`}
                  ticket={ticket}
                  field={approversField}
                  title="Approvers"
                  noun="approvers"
                  kind="approvers"
                  people={issue.approvers}
                  onTicket={onTicket}
                  toast={toast}
                />
              ) : (
                <CustomFieldField
                  key={item.entry.id}
                  ticket={ticket}
                  entry={item.entry}
                  onTicket={onTicket}
                  toast={toast}
                />
              ),
            )}
          </dl>
        </MoreFieldsSection>
      ) : null}
    </section>
  );
}
