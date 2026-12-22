import { useEffect, useId, useRef, type KeyboardEvent } from "react";
import { Icon } from "../ui/Icon";
import {
  DASHBOARD_ICONS,
  dashboardIconLabel,
  normaliseDashboardIcon,
  type DashboardIconId,
} from "./icons";

const COLUMNS = 6;

type DashboardIconDialogProps = {
  /** Current icon id; unknown values are treated as `grid`. */
  current: string | undefined;
  /** Dashboard name, used in the grid's accessible label. */
  name: string;
  onPick: (icon: DashboardIconId) => void;
  onClose: () => void;
  /** Where focus goes on close when the control that opened the dialog has
   * gone, such as a context menu item. */
  returnFocusTo?: () => HTMLElement | null;
};

export function DashboardIconDialog({
  current,
  name,
  onPick,
  onClose,
  returnFocusTo,
}: DashboardIconDialogProps) {
  const returnFocusRef = useRef(returnFocusTo);
  useEffect(() => {
    returnFocusRef.current = returnFocusTo;
  }, [returnFocusTo]);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const headingId = useId();
  const selected = normaliseDashboardIcon(current);
  const selectedRef = useRef(selected);

  useEffect(() => {
    const dialog = dialogRef.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (dialog) {
      try {
        if (!dialog.open && typeof dialog.showModal === "function") dialog.showModal();
      } catch {
        // Falls back to the open attribute below.
      }
      if (!dialog.open) dialog.setAttribute("open", "");
    }
    const buttons = Array.from(
      gridRef.current?.querySelectorAll<HTMLButtonElement>("button.icon-choice") ?? [],
    );
    const initial =
      buttons.find((button) => button.dataset.icon === selectedRef.current) ?? buttons[0];
    initial?.focus();
    return () => {
      try {
        if (dialog?.open && typeof dialog.close === "function") dialog.close();
      } catch {
        // Already closed.
      }
      dialog?.removeAttribute("open");
      if (opener?.isConnected && opener !== document.body) opener.focus();
      else returnFocusRef.current?.()?.focus();
    };
  }, []);

  const onGridKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(
      gridRef.current?.querySelectorAll<HTMLButtonElement>("button.icon-choice") ?? [],
    );
    if (buttons.length === 0) return;
    const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const from = currentIndex < 0 ? 0 : currentIndex;
    let next: number;
    if (event.key === "ArrowRight") next = (from + 1) % buttons.length;
    else if (event.key === "ArrowLeft") next = (from - 1 + buttons.length) % buttons.length;
    else if (event.key === "ArrowDown") next = (from + COLUMNS) % buttons.length;
    else if (event.key === "ArrowUp") next = (from - COLUMNS + buttons.length) % buttons.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = buttons.length - 1;
    else return;
    event.preventDefault();
    buttons[next]?.focus();
  };

  return (
    <dialog
      ref={dialogRef}
      className="icon-dlg"
      aria-labelledby={headingId}
      data-tauri-drag-region="false"
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="dlg-h">
        <h2 id={headingId}>Change icon</h2>
      </div>
      <div className="dlg-b icon-dlg-body">
        <div
          ref={gridRef}
          className="icon-grid"
          role="group"
          aria-label={`Icons for ${name}`}
          onKeyDown={onGridKeyDown}
        >
          {DASHBOARD_ICONS.map((choice) => {
            const isCurrent = choice.id === selected;
            return (
              <button
                key={choice.id}
                type="button"
                className="icon-choice"
                data-icon={choice.id}
                aria-label={choice.label}
                aria-pressed={isCurrent}
                title={choice.label}
                onClick={() => onPick(choice.id)}
              >
                <Icon name={choice.icon} />
                {isCurrent ? (
                  <span className="icon-check" aria-hidden="true">
                    <Icon name="check" />
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>
      <div className="dlg-f icon-dlg-foot">
        <p aria-live="polite">Current: {dashboardIconLabel(selected)}</p>
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
      </div>
    </dialog>
  );
}
