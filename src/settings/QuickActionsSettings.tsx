import { useEffect, useRef, useState } from "react";
import type { QuickActionPreset } from "../bindings";
import { useQuickActions } from "../actions/useQuickActions";
import { PresetModal } from "../actions/PresetModal";
import { describePreset, showInTags } from "../actions/model";
import { useSpaces } from "../data/hooks";
import { Spinner } from "../ui/Icon";
import "../styles/settingsActions.css";

export function QuickActionsSettings() {
  const { data, presets, error, savePresets } = useQuickActions();
  const spaces = useSpaces();
  const [editing, setEditing] = useState<QuickActionPreset | null | undefined>(undefined);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const save = async (next: QuickActionPreset): Promise<string | null> => {
    const exists = presets.some((preset) => preset.id === next.id);
    const list = exists
      ? presets.map((preset) => (preset.id === next.id ? next : preset))
      : [...presets, next];
    const result = await savePresets(list);
    return result.ok ? null : result.message;
  };

  const remove = async (target: QuickActionPreset): Promise<string | null> => {
    if (!alive.current) return null;
    const result = await savePresets(presets.filter((preset) => preset.id !== target.id));
    return result.ok ? null : result.message;
  };

  return (
    <>
      <header>
        <h2 id="quick-actions-title">Quick actions</h2>
        <p>For the Send menu, the ticket Actions menu and pots.</p>
      </header>
      {error ? (
        <span className="tag warn" role="alert" title={error}>
          {error}
        </span>
      ) : null}
      <div className="box preset-box">
        {data === undefined ? (
          <div className="sp-loading" role="status" aria-busy="true">
            <Spinner />
            <span>Loading presets</span>
          </div>
        ) : presets.length === 0 ? (
          <div className="empty-state">
            <b>No presets</b>
            Add one to use it from the Send menu, Actions and pots.
          </div>
        ) : (
          <div className="preset-list">
            {presets.map((preset) => {
              const description = describePreset(preset);
              return (
                <div className="preset-row" key={preset.id}>
                  <div className="preset-text">
                    <b className="preset-name" title={preset.name}>
                      {preset.name}
                    </b>
                    <span className="d" title={description}>
                      {description}
                    </span>
                  </div>
                  <div className="tags">
                    {showInTags(preset.showIn).map((tag) => (
                      <span className="tag" key={tag}>
                        {tag}
                      </span>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="btn sm"
                    aria-label={`Edit ${preset.name}`}
                    onClick={() => setEditing(preset)}
                  >
                    Edit
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <div className="box-f">
          <p />
          <button
            type="button"
            className="btn primary sm"
            disabled={data === undefined}
            onClick={() => setEditing(null)}
          >
            New preset
          </button>
        </div>
      </div>

      {editing !== undefined ? (
        <PresetModal
          key={editing === null ? "new" : editing.id}
          preset={editing}
          presets={presets}
          spaces={spaces.data ?? []}
          onClose={() => setEditing(undefined)}
          onSave={save}
          onDelete={editing === null ? undefined : remove}
        />
      ) : null}
    </>
  );
}
