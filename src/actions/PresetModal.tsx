import { useEffect, useId, useRef, useState } from "react";
import {
  commands,
  type CustomUserField,
  type NamedChoice,
  type Priority,
  type QuickActionChange,
  type QuickActionPreset,
  type SpaceSummary,
  type Status,
} from "../bindings";
import { errorText } from "../data/hooks";
import { Icon, Spinner } from "../ui/Icon";
import { PeoplePickerDialog } from "./PeoplePicker";
import {
  changeFieldToken,
  nextPresetId,
  presetChangeKey,
  replyTypeLabel,
  userFieldChoiceLabel,
  assigneeLabel,
} from "./model";
import "../styles/settingsActions.css";
import { sortByName } from "../ui/format";

type FieldOption = { token: string; label: string; key: string | null };

const BUILTIN_FIELDS: FieldOption[] = [
  { token: "status", label: "Status", key: "status" },
  { token: "assignee", label: "Assignee", key: "assignee" },
  { token: "priority", label: "Priority", key: "priority" },
  { token: "resolution", label: "Resolution", key: "resolution" },
  { token: "label", label: "Add label", key: null },
  { token: "replyType", label: "Reply type", key: "replyType" },
];

function clonePreset(preset: QuickActionPreset): QuickActionPreset {
  return {
    ...preset,
    changes: preset.changes.map((change) => ({ ...change })),
    showIn: { ...preset.showIn },
    spaces: { all: preset.spaces.all, keys: [...(preset.spaces.keys ?? [])] },
  };
}

function defaultChangeForToken(token: string): QuickActionChange {
  if (token.startsWith("userField:")) {
    return { kind: "userField", field: token.slice("userField:".length), value: { kind: "ask" } };
  }
  switch (token) {
    case "assignee":
      return { kind: "assignee", assignee: { kind: "ask" } };
    case "priority":
      return { kind: "priority", priority: "" };
    case "resolution":
      return { kind: "resolution", resolution: "" };
    case "label":
      return { kind: "label", label: "" };
    case "replyType":
      return { kind: "replyType", reply: "replyToCustomer" };
    case "status":
    default:
      return { kind: "status", status: "" };
  }
}

function emptyChangeToken(changes: QuickActionChange[], userFields: CustomUserField[]): string | null {
  const used = new Set(changes.map(presetChangeKey).filter((key): key is string => key !== null));
  for (const option of BUILTIN_FIELDS) {
    if (option.key === null) return option.token;
    if (!used.has(option.key)) return option.token;
  }
  for (const field of userFields) {
    if (!used.has(`userField:${field.name.toLowerCase()}`)) return `userField:${field.name}`;
  }
  return null;
}

function LoadingControl({ label }: { label: string }) {
  return (
    <div className="sel ctl-loading" aria-busy="true">
      <span className="muted">{label}</span>
      <Spinner />
    </div>
  );
}

function validationError(draft: QuickActionPreset): string | null {
  if (draft.name.trim() === "") return "Give the preset a name";
  if (draft.changes.length === 0) return "Add at least one change";
  const seen = new Set<string>();
  for (const change of draft.changes) {
    switch (change.kind) {
      case "status":
        if (change.status.trim() === "") return "Pick a status";
        break;
      case "priority":
        if (change.priority.trim() === "") return "Pick a priority";
        break;
      case "resolution":
        if (change.resolution.trim() === "") return "Pick a resolution";
        break;
      case "label":
        if (change.label.trim() === "") return "Add a label";
        break;
      case "userField":
        if (change.field.trim() === "") return "Pick a field";
        if (change.value.kind === "person" && change.value.accountId.trim() === "") {
          return "Pick a person";
        }
        break;
      case "assignee":
        if (change.assignee.kind === "person" && change.assignee.accountId.trim() === "") {
          return "Pick a person";
        }
        break;
      case "replyType":
        break;
    }
    const key = presetChangeKey(change);
    if (key !== null) {
      if (seen.has(key)) return "Each field can only appear once";
      seen.add(key);
    }
  }
  if (!draft.showIn.send && !draft.showIn.pots && !draft.showIn.actions) {
    return "Choose where the preset shows";
  }
  if (!draft.spaces.all && (draft.spaces.keys ?? []).length === 0) return "Pick at least one Space";
  return null;
}

function cleanedPreset(draft: QuickActionPreset): QuickActionPreset {
  const keys: string[] = [];
  for (const key of draft.spaces.keys ?? []) {
    const clean = key.trim().toUpperCase();
    if (clean !== "" && !keys.includes(clean)) keys.push(clean);
  }
  const changes: QuickActionChange[] = draft.changes.map((change) => {
    switch (change.kind) {
      case "status":
        return { kind: "status", status: change.status.trim() };
      case "priority":
        return { kind: "priority", priority: change.priority.trim() };
      case "resolution":
        return { kind: "resolution", resolution: change.resolution.trim() };
      case "label":
        return { kind: "label", label: change.label.trim() };
      case "assignee":
        return change.assignee.kind === "person"
          ? {
              kind: "assignee",
              assignee: {
                ...change.assignee,
                accountId: change.assignee.accountId.trim(),
                displayName: change.assignee.displayName.trim(),
              },
            }
          : change;
      case "userField":
        return {
          kind: "userField",
          field: change.field.trim(),
          value:
            change.value.kind === "person"
              ? {
                  kind: "person",
                  accountId: change.value.accountId.trim(),
                  displayName: change.value.displayName.trim(),
                }
              : change.value,
        };
      case "replyType":
        return change;
    }
  });
  return {
    id: draft.id,
    name: draft.name.trim(),
    changes,
    showIn: {
      send: Boolean(draft.showIn.send),
      pots: Boolean(draft.showIn.pots),
      actions: Boolean(draft.showIn.actions),
    },
    spaces: { all: draft.spaces.all, keys: draft.spaces.all ? [] : keys },
  };
}

export type PresetModalProps = {
  /** `null` creates a new preset. */
  preset: QuickActionPreset | null;
  presets: QuickActionPreset[];
  spaces: SpaceSummary[];
  onClose: () => void;
  /** Returns an error message, or null when saved. */
  onSave: (preset: QuickActionPreset) => Promise<string | null>;
  onDelete?: (preset: QuickActionPreset) => Promise<string | null>;
};

export function PresetModal(props: PresetModalProps) {
  const { preset, presets, spaces, onClose, onSave, onDelete } = props;
  const [draft, setDraft] = useState<QuickActionPreset>(() =>
    preset
      ? clonePreset(preset)
      : {
          id: nextPresetId(presets),
          name: "",
          changes: [defaultChangeForToken("status")],
          showIn: { send: true, pots: false, actions: true },
          spaces: { all: true, keys: [] },
        },
  );
  const [statuses, setStatuses] = useState<Status[] | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [priorities, setPriorities] = useState<Priority[] | null>(null);
  const [resolutions, setResolutions] = useState<NamedChoice[] | null>(null);
  const [userFields, setUserFields] = useState<CustomUserField[] | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [openPicker, setOpenPicker] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [pickerOpener, setPickerOpener] = useState<HTMLElement | null>(null);
  const alive = useRef(true);
  const statusSeq = useRef(0);
  const headingId = useId();
  const nameId = useId();

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      statusSeq.current += 1;
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") {
      try {
        if (!dialog.open) dialog.showModal();
      } catch {
        dialog.setAttribute("open", "");
      }
    }
    if (!dialog.open) dialog.setAttribute("open", "");
    return () => {
      try {
        if (dialog.open && typeof dialog.close === "function") dialog.close();
      } catch {
        // Already closed.
      }
      dialog.removeAttribute("open");
    };
  }, []);

  const scopeString = draft.spaces.all ? "" : [...(draft.spaces.keys ?? [])].sort().join(",");

  useEffect(() => {
    const current = ++statusSeq.current;
    let live = true;
    const keys = scopeString === "" ? [] : scopeString.split(",");
    commands
      .quickActionStatuses(keys)
      .then((result) => {
        if (!alive.current || !live || current !== statusSeq.current) return;
        if (result.status === "ok") {
          setStatuses(result.data);
          setStatusError(null);
        } else {
          setStatuses([]);
          setStatusError(errorText(result.error));
        }
      })
      .catch((reason: unknown) => {
        if (!alive.current || !live || current !== statusSeq.current) return;
        setStatuses([]);
        setStatusError(reason instanceof Error ? reason.message : "Something went wrong");
      });
    return () => {
      live = false;
    };
  }, [scopeString]);

  useEffect(() => {
    let live = true;
    commands
      .quickActionPriorities()
      .then((result) => {
        if (!alive.current || !live) return;
        if (result.status === "ok") setPriorities(result.data);
        else {
          setPriorities([]);
          setLookupError(errorText(result.error));
        }
      })
      .catch((reason: unknown) => {
        if (!alive.current || !live) return;
        setPriorities([]);
        setLookupError(reason instanceof Error ? reason.message : "Something went wrong");
      });
    commands
      .quickActionResolutions()
      .then((result) => {
        if (!alive.current || !live) return;
        if (result.status === "ok") setResolutions(result.data);
        else {
          setResolutions([]);
          setLookupError(errorText(result.error));
        }
      })
      .catch(() => {
        if (alive.current && live) setResolutions([]);
      });
    commands
      .quickActionUserFields()
      .then((result) => {
        if (!alive.current || !live) return;
        if (result.status === "ok") setUserFields(result.data);
        else {
          setUserFields([]);
          setLookupError(errorText(result.error));
        }
      })
      .catch(() => {
        if (alive.current && live) setUserFields([]);
      });
    return () => {
      live = false;
    };
  }, []);

  const updateChange = (index: number, next: QuickActionChange) => {
    setDraft((previous) => ({
      ...previous,
      changes: previous.changes.map((change, at) => (at === index ? next : change)),
    }));
    setError(null);
  };

  const fieldOptions = (index: number): FieldOption[] => {
    const current = draft.changes[index];
    const currentToken = current ? changeFieldToken(current) : "";
    const usedByOthers = new Set<string>();
    draft.changes.forEach((change, at) => {
      if (at === index) return;
      const key = presetChangeKey(change);
      if (key !== null) usedByOthers.add(key);
    });
    const options = BUILTIN_FIELDS.filter((option) => {
      if (option.key === null) return true;
      if (option.key === currentToken) return true;
      return !usedByOthers.has(option.key);
    });
    const custom = userFields ?? [];
    const knownNames = new Set(custom.map((field) => field.name.toLowerCase()));
    const customOptions: FieldOption[] = custom.map((field) => ({
      token: `userField:${field.name}`,
      label: field.name,
      key: `userField:${field.name.toLowerCase()}`,
    }));
    if (current?.kind === "userField" && !knownNames.has(current.field.toLowerCase())) {
      customOptions.push({
        token: `userField:${current.field}`,
        label: current.field,
        key: `userField:${current.field.toLowerCase()}`,
      });
    }
    for (const option of customOptions) {
      if (option.token === currentToken || (option.key !== null && !usedByOthers.has(option.key))) {
        options.push(option);
      }
    }
    return sortByName(options, (option) => option.label);
  };

  const addChange = () => {
    const token = emptyChangeToken(draft.changes, userFields ?? []);
    if (token === null) return;
    setDraft((previous) => ({
      ...previous,
      changes: [...previous.changes, defaultChangeForToken(token)],
    }));
    setError(null);
  };

  const removeChange = (index: number) => {
    setDraft((previous) => ({
      ...previous,
      changes: previous.changes.filter((_, at) => at !== index),
    }));
    setOpenPicker(null);
    setError(null);
  };

  const renderValue = (change: QuickActionChange, index: number) => {
    switch (change.kind) {
      case "status": {
        if (statuses === null) return <LoadingControl label="Loading statuses" />;
        const names = sortByName(statuses, (status) => status.name).map((status) => status.name);
        if (change.status !== "" && !names.includes(change.status)) names.unshift(change.status);
        return (
          <select
            className="sel"
            aria-label={`Status value ${index + 1}`}
            value={change.status}
            onChange={(event) => updateChange(index, { kind: "status", status: event.target.value })}
          >
            <option value="">Pick status</option>
            {names.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        );
      }
      case "priority": {
        if (priorities === null) return <LoadingControl label="Loading priorities" />;
        const names = priorities.map((priority) => priority.name);
        if (change.priority !== "" && !names.includes(change.priority)) names.unshift(change.priority);
        return (
          <select
            className="sel"
            aria-label={`Priority value ${index + 1}`}
            value={change.priority}
            onChange={(event) =>
              updateChange(index, { kind: "priority", priority: event.target.value })
            }
          >
            <option value="">Pick priority</option>
            {names.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        );
      }
      case "resolution": {
        if (resolutions === null) return <LoadingControl label="Loading resolutions" />;
        const names = sortByName(resolutions, (resolution) => resolution.name).map(
          (resolution) => resolution.name,
        );
        if (change.resolution !== "" && !names.includes(change.resolution)) {
          names.unshift(change.resolution);
        }
        return (
          <select
            className="sel"
            aria-label={`Resolution value ${index + 1}`}
            value={change.resolution}
            onChange={(event) =>
              updateChange(index, { kind: "resolution", resolution: event.target.value })
            }
          >
            <option value="">Pick resolution</option>
            {names.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        );
      }
      case "label":
        return (
          <input
            className="inp"
            aria-label={`Label ${index + 1}`}
            placeholder="label-name"
            value={change.label}
            onChange={(event) => updateChange(index, { kind: "label", label: event.target.value })}
          />
        );
      case "replyType":
        return (
          <select
            className="sel"
            aria-label={`Reply type value ${index + 1}`}
            value={change.reply}
            onChange={(event) =>
              updateChange(index, {
                kind: "replyType",
                reply: event.target.value === "internalNote" ? "internalNote" : "replyToCustomer",
              })
            }
          >
            <option value="replyToCustomer">{replyTypeLabel("replyToCustomer")}</option>
            <option value="internalNote">{replyTypeLabel("internalNote")}</option>
          </select>
        );
      case "assignee": {
        const choice = change.assignee;
        const selectValue = choice.kind === "person" ? "person" : choice.kind;
        return (
          <div className="person-cell">
            <select
              className="sel"
              aria-label={`Assignee value ${index + 1}`}
              value={selectValue}
              onChange={(event) => {
                const value = event.target.value;
                if (value === "choose") {
                  setPickerOpener(event.currentTarget);
                  setOpenPicker(index);
                  return;
                }
                setOpenPicker(null);
                if (value === "me") {
                  updateChange(index, { kind: "assignee", assignee: { kind: "me" } });
                } else if (value === "unassigned") {
                  updateChange(index, {
                    kind: "assignee",
                    assignee: { kind: "unassigned" },
                  });
                } else {
                  updateChange(index, { kind: "assignee", assignee: { kind: "ask" } });
                }
              }}
            >
              <option value="ask">{assigneeLabel({ kind: "ask" })}</option>
              <option value="me">{assigneeLabel({ kind: "me" })}</option>
              <option value="unassigned">{assigneeLabel({ kind: "unassigned" })}</option>
              {choice.kind === "person" ? (
                <option value="person">{choice.displayName || "Person"}</option>
              ) : null}
              <option value="choose">Choose a person…</option>
            </select>
            {choice.kind === "person" ? (
              <button
                type="button"
                className="linkbtn person-change"
                onClick={(event) => {
                  setPickerOpener(event.currentTarget);
                  setOpenPicker(index);
                }}
              >
                Change
              </button>
            ) : null}
          </div>
        );
      }
      case "userField": {
        const choice = change.value;
        const selectValue = choice.kind === "person" ? "person" : choice.kind;
        return (
          <div className="person-cell">
            <select
              className="sel"
              aria-label={`${change.field || "Field"} value ${index + 1}`}
              value={selectValue}
              onChange={(event) => {
                const value = event.target.value;
                if (value === "choose") {
                  setPickerOpener(event.currentTarget);
                  setOpenPicker(index);
                  return;
                }
                setOpenPicker(null);
                if (value === "me") {
                  updateChange(index, { kind: "userField", field: change.field, value: { kind: "me" } });
                } else if (value === "sameAsAssignee") {
                  updateChange(index, {
                    kind: "userField",
                    field: change.field,
                    value: { kind: "sameAsAssignee" },
                  });
                } else {
                  updateChange(index, {
                    kind: "userField",
                    field: change.field,
                    value: { kind: "ask" },
                  });
                }
              }}
            >
              <option value="ask">{userFieldChoiceLabel({ kind: "ask" })}</option>
              <option value="me">{userFieldChoiceLabel({ kind: "me" })}</option>
              <option value="sameAsAssignee">
                {userFieldChoiceLabel({ kind: "sameAsAssignee" })}
              </option>
              {choice.kind === "person" ? (
                <option value="person">{choice.displayName || "Person"}</option>
              ) : null}
              <option value="choose">Choose a person…</option>
            </select>
            {choice.kind === "person" ? (
              <button
                type="button"
                className="linkbtn person-change"
                onClick={(event) => {
                  setPickerOpener(event.currentTarget);
                  setOpenPicker(index);
                }}
              >
                Change
              </button>
            ) : null}
          </div>
        );
      }
    }
  };

  const save = async () => {
    if (busy) return;
    const problem = validationError(draft);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    const result = await onSave(cleanedPreset(draft));
    if (!alive.current) return;
    setBusy(false);
    if (result) setError(result);
    else onClose();
  };

  const remove = async () => {
    if (busy || !preset || !onDelete) return;
    setBusy(true);
    setError(null);
    const result = await onDelete(preset);
    if (!alive.current) return;
    setBusy(false);
    if (result) setError(result);
    else onClose();
  };

  const clearStatusLookup = () => {
    setStatuses(null);
    setStatusError(null);
  };

  const toggleSpace = (key: string, checked: boolean) => {
    clearStatusLookup();
    setDraft((previous) => {
      const keys = new Set(previous.spaces.keys ?? []);
      if (checked) keys.add(key);
      else keys.delete(key);
      return { ...previous, spaces: { all: false, keys: [...keys] } };
    });
  };

  return (
    <>
      <dialog
        ref={dialogRef}
        className="preset-dlg"
      aria-labelledby={headingId}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          if (!busy) onClose();
        }
      }}
    >
      <div className="dlg-h">
        <h2 id={headingId}>{preset ? "Edit preset" : "New preset"}</h2>
      </div>
      <div className="dlg-b preset-body">
        <div className="field">
          <label htmlFor={nameId}>Name</label>
          <input
            id={nameId}
            className="inp"
            value={draft.name}
            placeholder="Send and pass to QA"
            autoComplete="off"
            onChange={(event) => {
              setDraft((previous) => ({ ...previous, name: event.target.value }));
              setError(null);
            }}
          />
        </div>

        <div className="field">
          <div className="group-h">
            <span>Changes</span>
          </div>
          <div className="act-list">
            {draft.changes.map((change, index) => {
              const token = changeFieldToken(change);
              const options = fieldOptions(index);
              const fieldLabel =
                change.kind === "userField"
                  ? change.field
                  : (BUILTIN_FIELDS.find((option) => option.token === token)?.label ?? token);
              return (
                <div className="chg" key={index}>
                  {userFields === null ? (
                    <div className="ctl-wrap">
                      <select className="sel" aria-label={`Field ${index + 1}`} value={token} disabled>
                        <option value={token}>{fieldLabel}</option>
                      </select>
                      <Spinner />
                    </div>
                  ) : (
                    <select
                      className="sel"
                      aria-label={`Field ${index + 1}`}
                      value={token}
                      onChange={(event) => {
                        setOpenPicker(null);
                        updateChange(index, defaultChangeForToken(event.target.value));
                      }}
                    >
                      {options.map((option) => (
                        <option key={option.token} value={option.token}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  )}
                  <div className="chg-val">{renderValue(change, index)}</div>
                  <button
                    type="button"
                    className="btn ghost icon sm"
                    aria-label={`Remove change ${index + 1}`}
                    title="Remove"
                    onClick={() => removeChange(index)}
                  >
                    <Icon name="x" />
                  </button>
                </div>
              );
            })}
            <button type="button" className="add-link" onClick={addChange}>
              <Icon name="plus" />
              Add change
            </button>
          </div>
          {statusError ? (
            <span className="tag warn preset-hint" role="alert" title={statusError}>
              {statusError}
            </span>
          ) : null}
          {lookupError ? (
            <span className="tag warn preset-hint" role="alert" title={lookupError}>
              {lookupError}
            </span>
          ) : null}
        </div>

        <div className="field">
          <div className="group-h">
            <span>Show in</span>
          </div>
          <div className="where-boxes">
            <label>
              <input
                type="checkbox"
                className="cb"
                checked={Boolean(draft.showIn.send)}
                onChange={(event) =>
                  setDraft((previous) => ({
                    ...previous,
                    showIn: { ...previous.showIn, send: event.target.checked },
                  }))
                }
              />
              Send menu
            </label>
            <label>
              <input
                type="checkbox"
                className="cb"
                checked={Boolean(draft.showIn.pots)}
                onChange={(event) =>
                  setDraft((previous) => ({
                    ...previous,
                    showIn: { ...previous.showIn, pots: event.target.checked },
                  }))
                }
              />
              Pots
            </label>
            <label>
              <input
                type="checkbox"
                className="cb"
                checked={Boolean(draft.showIn.actions)}
                onChange={(event) =>
                  setDraft((previous) => ({
                    ...previous,
                    showIn: { ...previous.showIn, actions: event.target.checked },
                  }))
                }
              />
              Actions menu
            </label>
          </div>
        </div>

        <div className="field">
          <div className="group-h">
            <span>Spaces</span>
          </div>
          <div className="scope-box" role="group" aria-label="Spaces">
            <label className="scope-row">
              <input
                type="checkbox"
                className="cb"
                checked={draft.spaces.all}
                onChange={(event) => {
                  clearStatusLookup();
                  if (event.target.checked) {
                    setDraft((previous) => ({
                      ...previous,
                      spaces: { all: true, keys: [] },
                    }));
                  } else {
                    setDraft((previous) => ({
                      ...previous,
                      spaces: { all: false, keys: spaces.map((summary) => summary.space.key) },
                    }));
                  }
                }}
              />
              <span>All Spaces</span>
            </label>
            {spaces.map((summary) => {
              const key = summary.space.key;
              const checked = draft.spaces.all || (draft.spaces.keys ?? []).includes(key);
              return (
                <label
                  key={key}
                  className={"scope-row" + (draft.spaces.all ? " muted" : "")}
                  title={summary.space.name}
                >
                  <input
                    type="checkbox"
                    className="cb"
                    checked={checked}
                    disabled={draft.spaces.all}
                    onChange={(event) => toggleSpace(key, event.target.checked)}
                  />
                  <span className="scope-name">{summary.space.name}</span>
                </label>
              );
            })}
          </div>
        </div>
      </div>

      <div className="dlg-f">
        {preset && onDelete ? (
          <div className="preset-delete-zone">
            {confirmDelete ? (
              <>
                <span className="preset-confirm">Delete this preset?</span>
                <button
                  type="button"
                  className="btn ghost sm"
                  disabled={busy}
                  onClick={() => setConfirmDelete(false)}
                >
                  Keep
                </button>
                <button
                  type="button"
                  className="btn sm danger-btn"
                  disabled={busy}
                  onClick={() => void remove()}
                >
                  Delete preset
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn ghost sm preset-delete"
                disabled={busy}
                onClick={() => setConfirmDelete(true)}
              >
                Delete
              </button>
            )}
          </div>
        ) : null}
        <p>
          {error ? (
            <span className="tag warn preset-error" role="alert">
              {error}
            </span>
          ) : null}
        </p>
        <button type="button" className="btn" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void save()}
        >
          {busy ? <Spinner /> : null}
          Save preset
        </button>
      </div>
      </dialog>
      {openPicker !== null && draft.changes[openPicker] ? (
        <PeoplePickerDialog
          title="Choose a person"
          spaceKeys={draft.spaces.all ? [] : (draft.spaces.keys ?? [])}
          returnFocusTo={pickerOpener}
          onCancel={() => setOpenPicker(null)}
          onPick={(user) => {
            const target = draft.changes[openPicker];
            if (target?.kind === "assignee") {
              updateChange(openPicker, {
                kind: "assignee",
                assignee: {
                  kind: "person",
                  accountId: user.accountId,
                  displayName: user.displayName,
                },
              });
            } else if (target?.kind === "userField") {
              updateChange(openPicker, {
                kind: "userField",
                field: target.field,
                value: {
                  kind: "person",
                  accountId: user.accountId,
                  displayName: user.displayName,
                },
              });
            }
            setOpenPicker(null);
          }}
        />
      ) : null}
    </>
  );
}
