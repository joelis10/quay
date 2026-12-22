import { useState, type CSSProperties, type DragEvent, type KeyboardEvent } from "react";
import type { Panel } from "../bindings";
import { ColourPicker } from "../ui/ColourPicker";
import { Icon } from "../ui/Icon";

export type PanelEditBarProps = {
  panel: Panel;
  moveMode: boolean;
  gripRef: (node: HTMLButtonElement | null) => void;
  onTitleChange: (value: string) => void;
  onAccentChange: (value: string) => void;
  onFit: () => void;
  onRemove: () => void;
  onGripDragStart: (event: DragEvent<HTMLButtonElement>) => void;
  onGripDragEnd: (event: DragEvent<HTMLButtonElement>) => void;
  onGripKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
};

export function PanelEditBar({
  panel,
  moveMode,
  gripRef,
  onTitleChange,
  onAccentChange,
  onFit,
  onRemove,
  onGripDragStart,
  onGripDragEnd,
  onGripKeyDown,
}: PanelEditBarProps) {
  const [pickerAnchor, setPickerAnchor] = useState<HTMLElement | null>(null);
  const title = panel.title.trim() || "panel";

  return (
    <div className="panel-edit">
      <button
        ref={gripRef}
        type="button"
        className="grip"
        draggable
        aria-label={`Move ${title}`}
        aria-pressed={moveMode}
        title="Drag to reorder, or press Alt+Up / Alt+Down"
        onDragStart={onGripDragStart}
        onDragEnd={onGripDragEnd}
        onKeyDown={onGripKeyDown}
      >
        <Icon name="grip" />
      </button>
      <input
        className="pe-title"
        type="text"
        aria-label="Panel title"
        placeholder="Panel title"
        value={panel.title}
        onChange={(event) => onTitleChange(event.target.value)}
      />
      <button
        type="button"
        className="pe-accent"
        title="Colour"
        aria-label="Colour"
        aria-haspopup="dialog"
        aria-expanded={pickerAnchor !== null}
        style={{ "--pc": panel.accent } as CSSProperties}
        onClick={(event) => {
          const anchor = event.currentTarget;
          setPickerAnchor((current) => (current === anchor ? null : anchor));
        }}
      />
      {panel.height != null ? (
        <button
          type="button"
          className="btn ghost sm pe-fit"
          title="Fit content"
          onClick={onFit}
        >
          Fit
        </button>
      ) : null}
      <button
        type="button"
        className="btn ghost icon sm pe-rm"
        title="Remove"
        aria-label={`Remove ${title}`}
        onClick={onRemove}
      >
        <Icon name="x" />
      </button>
      {pickerAnchor ? (
        <ColourPicker
          anchor={pickerAnchor}
          value={panel.accent}
          title="Panel colour"
          onPick={(hex) => {
            onAccentChange(hex);
            setPickerAnchor(null);
          }}
          onClose={() => setPickerAnchor(null)}
        />
      ) : null}
    </div>
  );
}
