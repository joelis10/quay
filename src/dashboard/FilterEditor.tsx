import {
  useEffect,
  useId,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  commands,
  PANEL_ROWS_DEFAULT,
  PANEL_ROWS_MAX,
  PANEL_ROWS_SENSIBLE,
  type Condition,
  type MatchMode,
  type Panel,
  type SortOrder,
  type TitleAction,
  type TitleMatch,
} from "../bindings";
import {
  clampRows,
  editorReducer,
  hasInvalidTitleRule,
  isInvalidTitleRule,
  parseList,
} from "./editorModel";
import { commandErrorText } from "./errors";
import { Icon } from "../ui/Icon";
import "../styles/dashboard.css";

const ACCENTS = [
  { value: "#e4572e", name: "Halden orange" },
  { value: "#d39012", name: "Amber" },
  { value: "#5f8a2a", name: "Olive" },
  { value: "#1d6b57", name: "Pine" },
  { value: "#0f7c86", name: "Teal" },
  { value: "#2b59c3", name: "Cobalt" },
  { value: "#7a3f8f", name: "Plum" },
  { value: "#b8325a", name: "Rose" },
  { value: "#4a525b", name: "Graphite" },
] as const;

const CONDITION_KINDS: { value: Condition["kind"]; label: string }[] = [
  { value: "lastPublicReply", label: "Last public reply" },
  { value: "quietFor", label: "Quiet for" },
  { value: "updatedWithin", label: "Updated" },
  { value: "space", label: "Space" },
  { value: "assignee", label: "Assignee" },
  { value: "statusCategory", label: "Status category" },
  { value: "priority", label: "Priority" },
];

function ignore() {}

function parseNumber(raw: string): number {
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : 0;
}

function parseRows(raw: string): number {
  const value = Number(raw);
  return raw.trim() === "" || !Number.isFinite(value) ? Number.NaN : value;
}

export type FilterEditorProps = {
  panel: Panel;
  onClose: () => void;
  onSave: (panel: Panel) => void;
};

export function FilterEditor(props: FilterEditorProps) {
  if (props.panel.kind.type !== "tickets") return null;
  return <FilterEditorDialog panel={props.panel} onClose={props.onClose} onSave={props.onSave} />;
}

function FilterEditorDialog({ panel, onClose, onSave }: FilterEditorProps) {
  const [edited, dispatch] = useReducer(editorReducer, panel);
  const [jql, setJql] = useState("");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const jqlSeqRef = useRef(0);
  const headingId = useId();
  const titleId = useId();
  const sortId = useId();
  const rowsId = useId();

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

  const filter = edited.kind.type === "tickets" ? edited.kind.filter : null;

  useEffect(() => {
    if (!filter) return;
    let alive = true;
    const seq = ++jqlSeqRef.current;
    commands
      .panelJql(filter)
      .then((result) => {
        if (!alive || seq !== jqlSeqRef.current) return;
        setJql(result.status === "ok" ? result.data : commandErrorText(result.error));
      })
      .catch((reason: unknown) => {
        if (!alive || seq !== jqlSeqRef.current) return;
        setJql(commandErrorText(reason));
      });
    return () => {
      alive = false;
    };
  }, [filter]);

  const invalid = hasInvalidTitleRule(edited);
  const rows = clampRows(edited.rows ?? PANEL_ROWS_DEFAULT);

  function renderConditionControls(condition: Condition, index: number) {
    switch (condition.kind) {
      case "lastPublicReply":
        return (
          <>
            <select
              className="sel"
              aria-label="Operator"
              value={condition.negate ? "not" : "is"}
              onChange={(event) =>
                dispatch({
                  type: "conditionNegate",
                  index,
                  value: event.target.value === "not",
                })
              }
            >
              <option value="is">is from</option>
              <option value="not">is not from</option>
            </select>
            <select
              className="sel"
              aria-label="From"
              value={condition.from}
              onChange={(event) =>
                dispatch({
                  type: "conditionFrom",
                  index,
                  value: event.target.value as "client" | "team" | "me",
                })
              }
            >
              <option value="client">Client</option>
              <option value="team">My team</option>
              <option value="me">Me</option>
            </select>
          </>
        );
      case "quietFor":
        return (
          <>
            <select className="sel" aria-label="Operator" value="atLeast" onChange={ignore}>
              <option value="atLeast">for at least</option>
            </select>
            <input
              className="inp"
              type="number"
              min={1}
              aria-label="Days"
              value={condition.days}
              onChange={(event) =>
                dispatch({ type: "conditionDays", index, value: parseNumber(event.target.value) })
              }
            />
          </>
        );
      case "updatedWithin":
        return (
          <>
            <select className="sel" aria-label="Operator" value="within" onChange={ignore}>
              <option value="within">within the last</option>
            </select>
            <input
              className="inp"
              type="number"
              min={1}
              aria-label="Days"
              value={condition.days}
              onChange={(event) =>
                dispatch({ type: "conditionDays", index, value: parseNumber(event.target.value) })
              }
            />
          </>
        );
      case "space":
        return (
          <>
            <select
              className="sel"
              aria-label="Operator"
              value={condition.negate ? "not" : "is"}
              onChange={(event) =>
                dispatch({
                  type: "conditionNegate",
                  index,
                  value: event.target.value === "not",
                })
              }
            >
              <option value="is">is</option>
              <option value="not">is not</option>
            </select>
            <input
              className="inp"
              type="text"
              aria-label="Space keys"
              placeholder="HAL, BRT"
              value={condition.keys.join(", ")}
              onChange={(event) =>
                dispatch({
                  type: "conditionSpaceKeys",
                  index,
                  value: parseList(event.target.value),
                })
              }
            />
          </>
        );
      case "assignee":
        return (
          <>
            <select className="sel" aria-label="Operator" value="is" onChange={ignore}>
              <option value="is">is</option>
            </select>
            <select
              className="sel"
              aria-label="Assignee"
              value={condition.is}
              onChange={(event) =>
                dispatch({
                  type: "conditionAssignee",
                  index,
                  value: event.target.value as "me" | "unassigned" | "anyone",
                })
              }
            >
              <option value="unassigned">Unassigned</option>
              <option value="me">Me</option>
              <option value="anyone">Anyone</option>
            </select>
          </>
        );
      case "statusCategory":
        return (
          <>
            <select
              className="sel"
              aria-label="Operator"
              value={condition.negate ? "not" : "is"}
              onChange={(event) =>
                dispatch({
                  type: "conditionNegate",
                  index,
                  value: event.target.value === "not",
                })
              }
            >
              <option value="is">is</option>
              <option value="not">is not</option>
            </select>
            <select
              className="sel"
              aria-label="Status category"
              value={condition.category}
              onChange={(event) =>
                dispatch({
                  type: "conditionStatusCategory",
                  index,
                  value: event.target.value as "toDo" | "inProgress" | "done",
                })
              }
            >
              <option value="toDo">To Do</option>
              <option value="inProgress">In Progress</option>
              <option value="done">Done</option>
            </select>
          </>
        );
      case "priority":
        return (
          <>
            <select className="sel" aria-label="Operator" value="is" onChange={ignore}>
              <option value="is">is</option>
            </select>
            <input
              className="inp"
              type="text"
              aria-label="Priority names"
              placeholder="High, Highest"
              value={condition.names.join(", ")}
              onChange={(event) =>
                dispatch({
                  type: "conditionPriorityNames",
                  index,
                  value: parseList(event.target.value),
                })
              }
            />
          </>
        );
    }
  }

  return (
    <dialog
      id="filters"
      ref={dialogRef}
      aria-labelledby={headingId}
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
    >
      <div className="dlg-h">
        <h2 id={headingId}>Edit panel</h2>
      </div>
      {filter ? (
        <div className="dlg-b">
          <div className="inline filter-top">
            <div className="field filter-title-field">
              <label htmlFor={titleId}>Title</label>
              <input
                id={titleId}
                className="inp"
                value={edited.title}
                onChange={(event) => dispatch({ type: "title", value: event.target.value })}
              />
            </div>
            <div className="field">
              <label>Accent</label>
              <div className="accents wide">
                {ACCENTS.map((accent) => (
                  <button
                    key={accent.value}
                    type="button"
                    style={{ "--c": accent.value } as CSSProperties}
                    title={accent.name}
                    aria-label={accent.name}
                    aria-pressed={edited.accent.toLowerCase() === accent.value}
                    onClick={() => dispatch({ type: "accent", value: accent.value })}
                  />
                ))}
                <button
                  type="button"
                  className="custom"
                  title="Custom colour"
                  aria-label="Custom colour"
                  data-custom=""
                  disabled
                >
                  <Icon name="plus" />
                </button>
              </div>
            </div>
          </div>

          <div className="field">
            <div className="group-h">
              <span>Start from</span>
            </div>
            <div className="inline">
              <div className="seg" role="group" aria-label="Start from">
                <button
                  type="button"
                  aria-pressed={filter.source.kind === "spaces"}
                  onClick={() => dispatch({ type: "sourceKind", value: "spaces" })}
                >
                  Spaces
                </button>
                <button type="button" aria-pressed={filter.source.kind === "savedFilter"} disabled>
                  Saved filter
                </button>
                <button
                  type="button"
                  aria-pressed={filter.source.kind === "jql"}
                  onClick={() => dispatch({ type: "sourceKind", value: "jql" })}
                >
                  JQL
                </button>
              </div>
            </div>
            {filter.source.kind === "spaces" ? (
              <input
                className="inp"
                type="text"
                aria-label="Spaces"
                placeholder="All Spaces"
                value={filter.source.value.join(", ")}
                onChange={(event) => dispatch({ type: "spaces", value: event.target.value })}
              />
            ) : null}
            {filter.source.kind === "jql" ? (
              <textarea
                className="inp mono"
                rows={2}
                aria-label="JQL"
                value={filter.source.value}
                onChange={(event) => dispatch({ type: "jql", value: event.target.value })}
              />
            ) : null}
            {filter.source.kind === "savedFilter" ? (
              <input
                className="inp"
                type="text"
                aria-label="Saved filter"
                value={filter.source.value}
                disabled
                readOnly
              />
            ) : null}
          </div>

          <div className="field">
            <div className="group-h">
              <span>
                Match{" "}
                <select
                  className="sel match-select"
                  aria-label="Match"
                  value={filter.matchMode}
                  onChange={(event) =>
                    dispatch({ type: "matchMode", value: event.target.value as MatchMode })
                  }
                >
                  <option value="all">all</option>
                  <option value="any">any</option>
                </select>
              </span>
            </div>
            <div className="cond-list">
              {filter.conditions.map((condition, index) => (
                <div className="cond" key={index}>
                  <select
                    className="sel"
                    aria-label="Condition"
                    value={condition.kind}
                    onChange={(event) =>
                      dispatch({
                        type: "conditionKind",
                        index,
                        value: event.target.value as Condition["kind"],
                      })
                    }
                  >
                    {CONDITION_KINDS.map((kind) => (
                      <option key={kind.value} value={kind.value}>
                        {kind.label}
                      </option>
                    ))}
                  </select>
                  {renderConditionControls(condition, index)}
                  <button
                    className="btn ghost icon"
                    type="button"
                    title="Remove"
                    aria-label="Remove"
                    onClick={() => dispatch({ type: "removeCondition", index })}
                  >
                    <Icon name="x" />
                  </button>
                </div>
              ))}
              <button
                className="add-link"
                type="button"
                onClick={() => dispatch({ type: "addCondition" })}
              >
                <Icon name="plus" />
                Add condition
              </button>
            </div>
          </div>

          <div className="field">
            <div className="group-h">
              <span>Title rules</span>
            </div>
            <div className="cond-list">
              {filter.titleRules.map((rule, index) => {
                const ruleInvalid = isInvalidTitleRule(rule);
                return (
                  <div className="cond title-rule" key={index}>
                    <select
                      className="sel"
                      aria-label="Title action"
                      value={rule.action}
                      onChange={(event) =>
                        dispatch({
                          type: "titleRuleAction",
                          index,
                          value: event.target.value as TitleAction,
                        })
                      }
                    >
                      <option value="prioritise">Prioritise</option>
                      <option value="onlyShow">Only show</option>
                      <option value="exclude">Exclude</option>
                    </select>
                    <select
                      className="sel"
                      aria-label="Title matcher"
                      value={rule.matcher}
                      onChange={(event) =>
                        dispatch({
                          type: "titleRuleMatcher",
                          index,
                          value: event.target.value as TitleMatch,
                        })
                      }
                    >
                      <option value="contains">contains</option>
                      <option value="startsWith">starts with</option>
                      <option value="regex">matches regex</option>
                    </select>
                    <input
                      className="inp"
                      type="text"
                      aria-label="Title pattern"
                      aria-invalid={ruleInvalid ? true : undefined}
                      value={rule.pattern}
                      onChange={(event) =>
                        dispatch({
                          type: "titleRulePattern",
                          index,
                          value: event.target.value,
                        })
                      }
                    />
                    <button
                      className="btn ghost icon"
                      type="button"
                      title="Remove"
                      aria-label="Remove"
                      onClick={() => dispatch({ type: "removeTitleRule", index })}
                    >
                      <Icon name="x" />
                    </button>
                  </div>
                );
              })}
              <button
                className="add-link"
                type="button"
                onClick={() => dispatch({ type: "addTitleRule" })}
              >
                <Icon name="plus" />
                Add title rule
              </button>
            </div>
          </div>

          <div className="filter-bottom-wrap">
            <div className="inline filter-bottom">
              <div className="field filter-sort-field">
                <label htmlFor={sortId}>Sort</label>
                <select
                  id={sortId}
                  className="sel"
                  value={filter.sort}
                  onChange={(event) =>
                    dispatch({ type: "sort", value: event.target.value as SortOrder })
                  }
                >
                  <option value="updated">Updated</option>
                  <option value="oldestFirst">Oldest first</option>
                  <option value="latestClientReply">Latest client reply</option>
                  <option value="priority">Priority</option>
                </select>
              </div>
              <div className="field filter-rows-field">
                <label htmlFor={rowsId}>Rows</label>
                <input
                  id={rowsId}
                  className="inp"
                  type="number"
                  min={1}
                  max={PANEL_ROWS_MAX}
                  step={1}
                  value={rows}
                  onChange={(event) =>
                    dispatch({ type: "rows", value: parseRows(event.target.value) })
                  }
                />
              </div>
              <label className="check">
                <input
                  className="cb"
                  type="checkbox"
                  checked={edited.kind.type === "tickets" ? edited.kind.compact : false}
                  onChange={(event) =>
                    dispatch({ type: "compact", value: event.target.checked })
                  }
                />
                Compact rows
              </label>
            </div>
            <div className="rows-warn">
              {rows > PANEL_ROWS_SENSIBLE ? (
                <span className="tag warn">
                  Over {PANEL_ROWS_SENSIBLE} rows can take a while to load
                </span>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
      <div className="dlg-f">
        <p className="mono jql" title={jql}>
          {jql}
        </p>
        <button className="btn" type="button" onClick={onClose}>
          Cancel
        </button>
        <button
          className="btn primary"
          type="button"
          disabled={invalid}
          onClick={() => onSave({ ...edited, rows })}
        >
          Save panel
        </button>
      </div>
    </dialog>
  );
}
