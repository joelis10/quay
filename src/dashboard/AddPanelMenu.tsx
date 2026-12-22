import { useRef, type KeyboardEvent } from "react";
import { FloatingPanel } from "../actions/FloatingPanel";
import { ADD_PANEL_ITEMS, type NewPanelType } from "./panelTemplates";

export type AddPanelMenuProps = {
  anchor: HTMLElement | null;
  onPick: (type: NewPanelType) => void;
  onClose: () => void;
};

export function AddPanelMenu({ anchor, onPick, onClose }: AddPanelMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)') ?? [],
    );
    if (items.length === 0) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      current < 0
        ? event.key === "ArrowDown"
          ? 0
          : items.length - 1
        : (current + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
    items[next]?.focus();
  };

  return (
    <FloatingPanel anchor={anchor} label="Add panel" onClose={onClose} className="menu add-menu on">
      <div ref={menuRef} role="menu" aria-label="Add panel" onKeyDown={onKeyDown}>
        <div className="mh">Add panel</div>
        {ADD_PANEL_ITEMS.map((item) => (
          <button
            key={item.label}
            type="button"
            role="menuitem"
            disabled={item.type === undefined}
            title={item.disabledReason}
            onClick={() => {
              if (!item.type) return;
              onPick(item.type);
            }}
          >
            <span>{item.label}</span>
            {item.hint ? <small>{item.hint}</small> : null}
            {item.disabledReason ? <small>{item.disabledReason}</small> : null}
          </button>
        ))}
      </div>
    </FloatingPanel>
  );
}
