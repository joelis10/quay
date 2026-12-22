import { useEffect, useRef, useState } from "react";
import type { Panel } from "../bindings";
import { framedClassName, panelHeadingId, panelStyle, type PanelFrame } from "./layout";

export const NOTES_SAVE_DELAY = 500;

export function noteParagraphs(text: string): string[] {
  return text
    .split(/\r?\n[ \t]*\r?\n/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export type NotesPanelProps = {
  panel: Panel;
  /** Dashboard edit mode: changes go straight into the draft. */
  editing: boolean;
  frame?: PanelFrame;
  onDraftChange?: (panel: Panel) => void;
  onSaveText: (text: string) => void;
};

export function NotesPanel({
  panel,
  editing,
  frame,
  onDraftChange,
  onSaveText,
}: NotesPanelProps) {
  const headingId = panelHeadingId(panel);
  const text = panel.kind.type === "notes" ? panel.kind.text : "";
  const [localEditing, setLocalEditing] = useState(false);
  const [draft, setDraft] = useState(text);
  const [lastProp, setLastProp] = useState(text);
  const [lastEditing, setLastEditing] = useState(editing);
  const pending = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveRef = useRef(onSaveText);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    saveRef.current = onSaveText;
  }, [onSaveText]);

  if (text !== lastProp) {
    setLastProp(text);
    if (!localEditing && !editing) setDraft(text);
  }

  if (lastEditing !== editing) {
    setLastEditing(editing);
    if (editing) setLocalEditing(false);
  }

  useEffect(() => {
    if (!editing) return;
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    pending.current = null;
  }, [editing]);

  useEffect(() => {
    if (!localEditing || editing) return;
    inputRef.current?.focus();
  }, [localEditing, editing]);

  useEffect(() => {
    return () => {
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
      }
      if (pending.current !== null) {
        const value = pending.current;
        pending.current = null;
        saveRef.current(value);
      }
    };
  }, []);

  const flush = () => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    if (pending.current !== null) {
      const value = pending.current;
      pending.current = null;
      saveRef.current(value);
    }
  };

  const onLocalChange = (value: string) => {
    setDraft(value);
    pending.current = value;
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      if (pending.current === null) return;
      const next = pending.current;
      pending.current = null;
      saveRef.current(next);
    }, NOTES_SAVE_DELAY);
  };

  const editingNotes = editing || localEditing;
  const paragraphs = noteParagraphs(draft);

  return (
    <section
      className={framedClassName(panel, frame)}
      style={panelStyle(panel)}
      aria-labelledby={headingId}
      data-panel-id={frame?.panelId}
      onDragOver={frame?.onDragOver}
      onDrop={frame?.onDrop}
    >
      {frame?.editBar}
      <div className="panel-h">
        <h2 id={headingId}>{panel.title}</h2>
        <div className="panel-tools">
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => {
              if (localEditing) {
                flush();
                setLocalEditing(false);
              } else {
                setDraft(text);
                setLocalEditing(true);
              }
            }}
          >
            {localEditing ? "Done" : "Edit"}
          </button>
        </div>
      </div>
      {editingNotes ? (
        <div className="notes">
          <textarea
            ref={inputRef}
            className="inp notes-input"
            rows={4}
            aria-label="Notes"
            placeholder="Write something"
            value={editing ? text : draft}
            onChange={(event) => {
              if (editing) {
                if (!onDraftChange) return;
                onDraftChange({
                  ...panel,
                  kind: { type: "notes", text: event.target.value },
                });
              } else {
                onLocalChange(event.target.value);
              }
            }}
          />
        </div>
      ) : paragraphs.length > 0 ? (
        <div className="notes">
          {paragraphs.map((paragraph, index) => (
            <p key={index}>{paragraph}</p>
          ))}
        </div>
      ) : (
        <div className="panel-empty">
          <span>Empty</span>
        </div>
      )}
      {frame?.resizeHandles}
    </section>
  );
}
