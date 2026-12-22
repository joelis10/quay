import { useEffect, useId, useRef, useState } from "react";
import { Icon, Spinner } from "../ui/Icon";
import { AddPanelMenu } from "./AddPanelMenu";
import { DashboardIconDialog } from "./DashboardIconDialog";
import { dashboardIconName, dashboardIconLabel, type DashboardIconId } from "./icons";
import type { NewPanelType } from "./panelTemplates";

export type DashboardHeaderProps = {
  name: string;
  icon: string | undefined;
  editing: boolean;
  dirty: boolean;
  saving: boolean;
  autoFocusName?: boolean;
  onNameFocusHandled?: () => void;
  onNameChange: (value: string) => void;
  onIconChange: (icon: DashboardIconId) => void;
  onEdit: () => void;
  onAdd: (type: NewPanelType) => void;
  onCancel: () => void;
  onDone: () => void;
};

function DiscardDialog({
  onKeepEditing,
  onDiscard,
}: {
  onKeepEditing: () => void;
  onDiscard: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const headingId = useId();
  const textId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    try {
      if (!dialog.open && typeof dialog.showModal === "function") dialog.showModal();
    } catch {
      // Falls back to the open attribute below.
    }
    if (!dialog.open) dialog.setAttribute("open", "");
    keepRef.current?.focus();
    return () => {
      try {
        if (dialog.open && typeof dialog.close === "function") dialog.close();
      } catch {
        // Already closed.
      }
      dialog.removeAttribute("open");
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={headingId}
      aria-describedby={textId}
      onCancel={(event) => {
        event.preventDefault();
        onKeepEditing();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onKeepEditing();
        }
      }}
    >
      <div className="dlg-h">
        <h2 id={headingId}>Discard changes?</h2>
      </div>
      <div className="dlg-b">
        <p id={textId}>Your changes to this dashboard haven&rsquo;t been saved.</p>
      </div>
      <div className="dlg-f">
        <button ref={keepRef} type="button" className="btn" onClick={onKeepEditing}>
          Keep editing
        </button>
        <button type="button" className="btn danger-btn" onClick={onDiscard}>
          Discard
        </button>
      </div>
    </dialog>
  );
}

export function DashboardHeader({
  name,
  icon,
  editing,
  dirty,
  saving,
  autoFocusName = false,
  onNameFocusHandled,
  onNameChange,
  onIconChange,
  onEdit,
  onAdd,
  onCancel,
  onDone,
}: DashboardHeaderProps) {
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [iconOpen, setIconOpen] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!autoFocusName || !editing) return;
    const input = nameRef.current;
    if (!input) return;
    input.focus();
    input.select();
    onNameFocusHandled?.();
  }, [autoFocusName, editing, onNameFocusHandled]);

  useEffect(() => {
    if (!editing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (confirmDiscard || saving) return;
      if (document.body.classList.contains("resizing-panel")) return;
      if (document.querySelector('dialog[open], .cp, .floating-panel')) return;
      event.preventDefault();
      if (dirty) setConfirmDiscard(true);
      else onCancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editing, dirty, saving, onCancel, confirmDiscard]);

  return (
    <>
      {editing ? (
        <button
          type="button"
          className="dash-icon-btn"
          aria-label="Change icon"
          title={`Change icon (${dashboardIconLabel(icon)})`}
          aria-haspopup="dialog"
          onClick={() => setIconOpen(true)}
        >
          <Icon name={dashboardIconName(icon)} />
        </button>
      ) : (
        <span className="dash-icon" aria-hidden="true">
          <Icon name={dashboardIconName(icon)} />
        </span>
      )}
      {editing ? (
        <input
          ref={nameRef}
          className="dash-name-input"
          type="text"
          aria-label="Dashboard name"
          value={name}
          onChange={(event) => onNameChange(event.target.value)}
        />
      ) : (
        <h1 className="dash-name">{name}</h1>
      )}
      <div className="dash-actions">
        {editing ? null : (
          <button key="edit" type="button" className="btn ghost" onClick={onEdit}>
            <Icon name="layout" />
            <span>Edit</span>
          </button>
        )}
        <button
          key="add"
          type="button"
          className="btn ghost"
          aria-haspopup="menu"
          aria-expanded={menuAnchor !== null}
          disabled={saving}
          onClick={(event) => {
            const anchor = event.currentTarget;
            if (!editing) onEdit();
            setMenuAnchor((current) => (current === anchor ? null : anchor));
          }}
        >
          <Icon name="plus" />
          <span>Add panel</span>
        </button>
        {editing ? (
          <>
            <button key="cancel" type="button" className="btn" disabled={saving} onClick={onCancel}>
              Cancel
            </button>
            <button
              key="done"
              type="button"
              className={"btn primary dash-done" + (saving ? " saving" : "")}
              disabled={saving}
              aria-busy={saving || undefined}
              onClick={onDone}
            >
              {saving ? <Spinner /> : <span>Done</span>}
            </button>
          </>
        ) : null}
      </div>
      {menuAnchor ? (
        <AddPanelMenu
          anchor={menuAnchor}
          onClose={() => setMenuAnchor(null)}
          onPick={(type) => {
            setMenuAnchor(null);
            onAdd(type);
          }}
        />
      ) : null}
      {iconOpen ? (
        <DashboardIconDialog
          current={icon}
          name={name}
          onPick={(next) => {
            setIconOpen(false);
            onIconChange(next);
          }}
          onClose={() => setIconOpen(false)}
        />
      ) : null}
      {confirmDiscard ? (
        <DiscardDialog
          onKeepEditing={() => setConfirmDiscard(false)}
          onDiscard={() => {
            setConfirmDiscard(false);
            onCancel();
          }}
        />
      ) : null}
    </>
  );
}
