import { useEffect, useId, useRef } from "react";

/** Why a quick action changed nothing: from a pot, the Quick actions menu or Send. */
export type ActionNotice = {
  presetName: string;
  ticketKey: string;
  reason: string;
  /** What to do instead, e.g. "Choose a different quick action." */
  hint: string;
};

/** Says why a quick action changed nothing. Close (or Esc) dismisses it. */
export function ActionNoticeDialog({
  notice,
  onClose,
}: {
  notice: ActionNotice;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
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
    closeRef.current?.focus();
    return () => {
      try {
        if (dialog.open && typeof dialog.close === "function") dialog.close();
      } catch {
        // Already closed.
      }
      dialog.removeAttribute("open");
    };
  }, []);

  const reason = notice.reason.trim().replace(/[.\s]+$/, "");

  return (
    <dialog
      ref={dialogRef}
      className="pot-notice"
      aria-labelledby={headingId}
      aria-describedby={textId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        // A press on the backdrop (outside the box) closes it too.
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="dlg-h">
        <h2 id={headingId}>Nothing changed</h2>
      </div>
      <div className="dlg-b">
        <p id={textId}>
          <strong>{notice.presetName}</strong> can&rsquo;t be used on {notice.ticketKey}: {reason}.{" "}
          {notice.hint}
        </p>
      </div>
      <div className="dlg-f">
        <span className="pot-notice-gap" />
        <button ref={closeRef} type="button" className="btn primary" onClick={onClose}>
          Close
        </button>
      </div>
    </dialog>
  );
}
