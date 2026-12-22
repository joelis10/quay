import { useEffect, useId, useRef, useState } from "react";
import {
  commands,
  type FieldAnswer,
  type QuickActionInput,
  type QuickActionPlan,
  type RequiredField,
  type UserRef,
} from "../bindings";
import { FloatingPanel } from "./FloatingPanel";
import { PeoplePicker } from "./PeoplePicker";
import { Icon, Spinner } from "../ui/Icon";
import { initials } from "../ticket/actions/display";
import "../styles/quickActions.css";
import { sortByName } from "../ui/format";

export type CollectedInput = Pick<QuickActionInput, "asks" | "fields">;

export type InputCollectorProps = {
  plan: QuickActionPlan;
  spaceKeys: string[];
  /** Element the people picker hangs off (a menu button, pot, etc.). */
  anchor: HTMLElement | null;
  /** Pots "If Jira needs more fields: Skip" skips the transition instead of asking. */
  skipMissingFields: boolean;
  onCancel: () => void;
  onSubmit: (input: CollectedInput) => void;
};

type FieldDraft = {
  answer?: FieldAnswer;
  users: UserRef[];
};

function fieldComplete(field: RequiredField, draft: FieldDraft | undefined): boolean {
  const answer = draft?.answer;
  if (!answer) return false;
  switch (field.kind) {
    case "text":
      return answer.kind === "text" && answer.text.trim() !== "";
    case "option":
      return answer.kind === "option" && (answer.id.trim() !== "" || answer.name.trim() !== "");
    case "resolution":
      return (
        answer.kind === "resolution" && (answer.id.trim() !== "" || answer.name.trim() !== "")
      );
    case "user":
      return (
        answer.kind === "user" &&
        answer.accountIds.length > 0 &&
        (field.multi || answer.accountIds.length === 1)
      );
    case "other":
      return false;
  }
}

function OptionsField({
  field,
  value,
  onChange,
}: {
  field: RequiredField;
  value: string;
  onChange: (answer: FieldAnswer | undefined) => void;
}) {
  return (
    <select
      className="sel"
      aria-label={`${field.name} value`}
      value={value}
      onChange={(event) => {
        const name = event.target.value;
        if (name === "") {
          onChange(undefined);
          return;
        }
        const option = field.options.find((candidate) => candidate.name === name);
        if (!option) return;
        if (field.kind === "resolution") {
          onChange({ kind: "resolution", id: option.id, name: option.name });
        } else {
          onChange({ kind: "option", id: option.id, name: option.name });
        }
      }}
    >
      <option value="">
        {field.kind === "resolution" ? "Pick resolution" : `Pick ${field.name.toLowerCase()}`}
      </option>
      {sortByName(field.options, (option) => option.name).map((option) => (
        <option key={`${option.id}:${option.name}`} value={option.name}>
          {option.name}
        </option>
      ))}
    </select>
  );
}

function FieldsForm({
  plan,
  spaceKeys,
  onCancel,
  onSubmit,
}: {
  plan: QuickActionPlan;
  spaceKeys: string[];
  onCancel: () => void;
  onSubmit: (input: CollectedInput) => void;
}) {
  const [drafts, setDrafts] = useState<Record<string, FieldDraft>>({});
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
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

  const setDraft = (key: string, next: FieldDraft) => {
    setDrafts((previous) => ({ ...previous, [key]: next }));
  };

  const allComplete = plan.needsFields.every((field) => fieldComplete(field, drafts[field.key]));
  const hasOther = plan.needsFields.some((field) => field.kind === "other");

  const submit = () => {
    if (!allComplete) return;
    const fields: Record<string, FieldAnswer> = {};
    for (const field of plan.needsFields) {
      const answer = drafts[field.key]?.answer;
      if (answer) fields[field.key] = answer;
    }
    onSubmit({ asks: {}, fields });
  };

  const openJira = () => {
    void commands.openInJira(plan.ticketKey).catch(() => {});
    if (alive.current) onCancel();
  };

  return (
    <dialog
      ref={dialogRef}
      className="fields-dlg"
      aria-labelledby={headingId}
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onCancel();
        }
      }}
    >
      <div className="dlg-h">
        <h2 id={headingId}>More fields needed</h2>
      </div>
      <div className="dlg-b fields-body">
        <p className="muted fields-lead">
          Jira needs these before {plan.presetName} can finish.
        </p>
        {plan.needsFields.map((field) => {
          const draft = drafts[field.key];
          const answer = draft?.answer;
          if (field.kind === "other") {
            return (
              <div className="field req-field" key={field.key}>
                <span className="req-label">{field.name}</span>
                <p className="muted field-other">This field needs Jira's own screen.</p>
                <button type="button" className="btn sm field-open-jira" onClick={openJira}>
                  <Icon name="out" />
                  Open in Jira
                </button>
              </div>
            );
          }
          return (
            <div className="field req-field" key={field.key}>
              <span className="req-label">{field.name}</span>
              {field.kind === "text" ? (
                <input
                  className="inp"
                  aria-label={`${field.name} value`}
                  value={answer?.kind === "text" ? answer.text : ""}
                  onChange={(event) =>
                    setDraft(field.key, {
                      answer: { kind: "text", text: event.target.value },
                      users: [],
                    })
                  }
                />
              ) : null}
              {field.kind === "option" || field.kind === "resolution" ? (
                <OptionsField
                  field={field}
                  value={
                    answer?.kind === "option" || answer?.kind === "resolution" ? answer.name : ""
                  }
                  onChange={(next) =>
                    setDraft(field.key, { answer: next, users: [] })
                  }
                />
              ) : null}
              {field.kind === "user" ? (
                <>
                  {draft && draft.users.length > 0 ? (
                    <div className="field-user-chosen">
                      {draft.users.map((user) => (
                        <span className="field-user-chip" key={user.accountId}>
                          {user.avatarUrl ? (
                            <img className="av" src={user.avatarUrl} alt="" />
                          ) : (
                            <span className="av" aria-hidden="true">
                              {initials(user.displayName)}
                            </span>
                          )}
                          <span className="person-name">{user.displayName}</span>
                          <button
                            type="button"
                            className="btn ghost icon sm"
                            aria-label={`Remove ${user.displayName}`}
                            onClick={() => {
                              const remaining = draft.users.filter(
                                (candidate) => candidate.accountId !== user.accountId,
                              );
                              setDraft(field.key, {
                                answer:
                                  remaining.length > 0
                                    ? {
                                        kind: "user",
                                        accountIds: remaining.map((candidate) => candidate.accountId),
                                      }
                                    : undefined,
                                users: remaining,
                              });
                            }}
                          >
                            <Icon name="x" />
                          </button>
                        </span>
                      ))}
                    </div>
                  ) : null}
                  <PeoplePicker
                    spaceKeys={spaceKeys}
                    onPick={(user) => {
                      const existing = draft?.users ?? [];
                      const already = existing.some(
                        (candidate) => candidate.accountId === user.accountId,
                      );
                      if (field.multi) {
                        if (already) return;
                        const users = [...existing, user];
                        setDraft(field.key, {
                          answer: {
                            kind: "user",
                            accountIds: users.map((candidate) => candidate.accountId),
                          },
                          users,
                        });
                      } else {
                        setDraft(field.key, {
                          answer: { kind: "user", accountIds: [user.accountId] },
                          users: [user],
                        });
                      }
                    }}
                    placeholder={
                      field.multi ? `Add people for ${field.name}` : `Search people for ${field.name}`
                    }
                    autoFocus={false}
                    selectedIds={field.multi ? (draft?.users ?? []).map((user) => user.accountId) : []}
                  />
                </>
              ) : null}
            </div>
          );
        })}
      </div>
      <div className="dlg-f">
        <p>
          {hasOther ? (
            <span className="muted">Finish this change in Jira.</span>
          ) : !allComplete ? (
            <span className="muted">Fill in the fields to run the preset.</span>
          ) : null}
        </p>
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={!allComplete}
          onClick={submit}
        >
          Run preset
        </button>
      </div>
    </dialog>
  );
}

/**
 * Collects "Ask each time" people first (in an anchored picker), then any
 * transition screen fields Jira needs. Calls `onSubmit` as soon as it has
 * everything.
 */
export function InputCollector({
  plan,
  spaceKeys,
  anchor,
  skipMissingFields,
  onCancel,
  onSubmit,
}: InputCollectorProps) {
  const [askIndex, setAskIndex] = useState(0);
  const [asks, setAsks] = useState<Record<string, string>>({});
  const [showFields, setShowFields] = useState(
    plan.asks.length === 0 && plan.needsFields.length > 0 && !skipMissingFields,
  );
  const needsForm = !skipMissingFields && plan.needsFields.length > 0;
  const ask = plan.asks[askIndex];

  if (!showFields && ask) {
    return (
      <FloatingPanel
        anchor={anchor}
        label={`Pick ${ask.label}`}
        onClose={onCancel}
        className="ask-pop"
      >
        <div className="ask-pop-h">
          <b>{ask.label}</b>
        </div>
        <PeoplePicker
          key={`${ask.field}:${askIndex}`}
          spaceKeys={spaceKeys}
          placeholder={`Search people for ${ask.label}`}
          onPick={(user) => {
            const next = { ...asks, [ask.field]: user.accountId };
            setAsks(next);
            const nextIndex = askIndex + 1;
            if (nextIndex < plan.asks.length) {
              setAskIndex(nextIndex);
            } else if (needsForm) {
              setShowFields(true);
            } else {
              onSubmit({ asks: next, fields: {} });
            }
          }}
          onCancel={onCancel}
        />
        <div className="ask-pop-foot">
          <span className="muted">Esc to cancel</span>
          <button type="button" className="linkbtn" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </FloatingPanel>
    );
  }

  if (needsForm && showFields) {
    return (
      <FieldsForm
        plan={plan}
        spaceKeys={spaceKeys}
        onCancel={onCancel}
        onSubmit={(collected) => onSubmit({ asks, fields: collected.fields })}
      />
    );
  }

  return null;
}

export function requiresInput(plan: QuickActionPlan, skipMissingFields: boolean): boolean {
  return plan.asks.length > 0 || (!skipMissingFields && plan.needsFields.length > 0);
}

export function SpinnerButtonContent({ label }: { label: string }) {
  return (
    <>
      <Spinner />
      <span className="sr">{label}</span>
    </>
  );
}
