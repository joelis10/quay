import { useEffect } from "react";
import { createPortal } from "react-dom";

export function SentDialog({ text, onClose }: { text: string | null; onClose: () => void }) {
  useEffect(() => {
    if (text === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [text, onClose]);

  if (text === null) return null;
  // Rendered at the top of the page: inside the page content, an animated
  // ancestor would hold it below the app header.
  return createPortal(
    <div
      className="ai-dialog"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="ai-dialog-card" role="dialog" aria-modal="true" aria-labelledby="ai-sent-title">
        <div className="dlg-h">
          <h2 id="ai-sent-title">Sent to AI</h2>
        </div>
        <div className="dlg-b">
          <pre className="sent-preview">{text}</pre>
        </div>
        <div className="dlg-f">
          <p>This is the exact redacted payload.</p>
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
