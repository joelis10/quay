import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import type { QuickActionPreset } from "../bindings";
import { useQuickActions } from "../actions/useQuickActions";
import { usePotsSettings } from "../actions/usePotsSettings";
import {
  describePreset,
  orderedPresetIds,
  type PotsLayout,
} from "../actions/model";
import { Icon, Spinner } from "../ui/Icon";
import "../styles/settingsSpaces.css";
import "../styles/settingsActions.css";

function moveIds(ids: string[], id: string, targetId: string, after: boolean): string[] | null {
  if (id === targetId) return null;
  const rest = ids.filter((item) => item !== id);
  const target = rest.indexOf(targetId);
  if (target < 0) return null;
  const at = after ? target + 1 : target;
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

const LAYOUTS: { value: PotsLayout; label: string }[] = [
  { value: "2x2", label: "2 × 2" },
  { value: "2x3", label: "2 × 3" },
  { value: "3x3", label: "3 × 3" },
];

export type PotsSettingsProps = {
  onOpenSettings?: (section: "actions" | "pots") => void;
};

export function PotsSettings({ onOpenSettings }: PotsSettingsProps) {
  const { data, presets, error, savePresets } = useQuickActions();
  const { settings, setSettings, ready } = usePotsSettings();
  const [dragId, setDragId] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const focusAfterMove = useRef<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const orderedIds = orderedPresetIds(presets, settings.order);
  const byId = new Map(presets.map((preset) => [preset.id, preset]));
  const rows = orderedIds.flatMap((id) => {
    const preset = byId.get(id);
    return preset ? [{ id, preset }] : [];
  });
  const pending = !ready || (data === undefined && error === null);

  useEffect(() => {
    const id = focusAfterMove.current;
    if (!id) return;
    focusAfterMove.current = null;
    rowRefs.current.get(id)?.focus();
  }, [settings.order]);

  const labelFor = (id: string) => byId.get(id)?.name ?? id;

  const saveOrder = (nextIds: string[]) => {
    setSettings((previous) => ({ ...previous, order: nextIds }));
  };

  const moveBy = (id: string, delta: number) => {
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
    saveOrder(next);
  };

  const onRowKeyDown = (event: KeyboardEvent<HTMLLIElement>, id: string) => {
    if (!event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    if (savingId !== null) return;
    moveBy(id, event.key === "ArrowUp" ? -1 : 1);
  };

  const onDragStart = (event: DragEvent<HTMLLIElement>, id: string) => {
    if (savingId !== null) {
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
    if (id === targetId) return;
    const next = moveIds(orderedIds, id, targetId, after);
    if (!next) return;
    const index = next.indexOf(id);
    if (index >= 0) {
      setAnnouncement(`Moved ${labelFor(id)} to position ${index + 1} of ${next.length}`);
    }
    saveOrder(next);
  };

  const onDragEnd = () => {
    setDragId(null);
    setDrop(null);
  };

  const togglePot = async (preset: QuickActionPreset, checked: boolean) => {
    if (savingId !== null) return;
    setSavingId(preset.id);
    setSaveError(null);
    const next = presets.map((candidate) =>
      candidate.id === preset.id
        ? { ...candidate, showIn: { ...candidate.showIn, pots: checked } }
        : candidate,
    );
    const result = await savePresets(next);
    if (!alive.current) return;
    setSavingId(null);
    if (!result.ok) setSaveError(result.message);
  };

  return (
    <>
      <header>
        <h2 id="pots-title">Pots</h2>
      </header>
      <div className="box">
        <div className="opt">
          <div className="txt">
            <b>Layout</b>
          </div>
          <div className="seg" role="group" aria-label="Pots layout">
            {LAYOUTS.map((layout) => (
              <button
                key={layout.value}
                type="button"
                aria-pressed={settings.layout === layout.value}
                onClick={() => setSettings((previous) => ({ ...previous, layout: layout.value }))}
              >
                {layout.label}
              </button>
            ))}
          </div>
        </div>
        <div className="opt">
          <div className="txt">
            <b>If a Space can't make a change</b>
          </div>
          <select
            className="sel"
            aria-label="If a Space can't make a change"
            value={settings.ifSpaceCant}
            onChange={(event) =>
              setSettings((previous) => ({
                ...previous,
                ifSpaceCant: event.target.value === "skip" ? "skip" : "grey",
              }))
            }
          >
            <option value="grey">Grey out the pot</option>
            <option value="skip">Skip that change</option>
          </select>
        </div>
        <div className="opt">
          <div className="txt">
            <b>If Jira needs more fields</b>
          </div>
          <select
            className="sel"
            aria-label="If Jira needs more fields"
            value={settings.ifMoreFields}
            onChange={(event) =>
              setSettings((previous) => ({
                ...previous,
                ifMoreFields: event.target.value === "skip" ? "skip" : "ask",
              }))
            }
          >
            <option value="ask">Ask me</option>
            <option value="skip">Skip</option>
          </select>
        </div>
      </div>

      <div className="block pot-block">
        <div className="group-h pot-head">
          <h3>Pots</h3>
          <button
            type="button"
            className="btn sm"
            disabled={!onOpenSettings}
            onClick={() => onOpenSettings?.("actions")}
          >
            Edit quick actions
          </button>
        </div>
        {error ? (
          <span className="tag warn" role="alert" title={error}>
            {error}
          </span>
        ) : null}
        {saveError ? (
          <span className="tag warn pot-save-error" role="alert">
            {saveError}
          </span>
        ) : null}
        <div className="box pot-box">
          {pending ? (
            <div className="sp-loading" role="status" aria-busy="true">
              <Spinner />
              <span>Loading pots</span>
            </div>
          ) : rows.length === 0 ? (
            <div className="empty-state">
              <b>No presets</b>
              Add a quick action to use it as a pot.
            </div>
          ) : (
            <ul className="sp-list pot-list" aria-label="Pots">
              {rows.map(({ id, preset }) => {
                const dropClass =
                  drop && drop.id === id && dragId && drop.id !== dragId
                    ? drop.after
                      ? " drop-after"
                      : " drop-before"
                    : "";
                const rowClass =
                  "sp-row pot-row" +
                  (dragId === id ? " dragging" : "") +
                  dropClass;
                const description = describePreset(preset);
                return (
                  <li
                    key={id}
                    data-id={id}
                    ref={(node) => {
                      if (node) rowRefs.current.set(id, node);
                      else rowRefs.current.delete(id);
                    }}
                    className={rowClass}
                    draggable={savingId === null}
                    tabIndex={0}
                    onKeyDown={(event) => onRowKeyDown(event, id)}
                    onDragStart={(event) => onDragStart(event, id)}
                    onDragOver={(event) => onDragOver(event, id)}
                    onDrop={(event) => onDrop(event, id)}
                    onDragEnd={onDragEnd}
                  >
                    <span className="sp-grip" aria-hidden="true">
                      <Icon name="grip" />
                    </span>
                    <input
                      className="cb sp-check"
                      type="checkbox"
                      checked={Boolean(preset.showIn.pots)}
                      aria-label={`Show ${preset.name} as a pot`}
                      disabled={savingId !== null}
                      onChange={(event) => void togglePot(preset, event.target.checked)}
                    />
                    <span className="pot-copy">
                      <b className="pot-name">{preset.name}</b>
                      <span className="pot-desc muted" title={description}>
                        {description}
                      </span>
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="sp-hint">
            Drag a row to reorder, or focus a row and press Alt+Up or Alt+Down. Tick a preset to show
            it as a pot.
          </p>
        </div>
      </div>
      <span className="sr" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </span>
    </>
  );
}
