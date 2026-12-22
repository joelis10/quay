import type { KeyboardEvent, PointerEvent } from "react";

export type PanelResizeMode = "e" | "w" | "s" | "se";

export type PanelResizeHandlesProps = {
  title: string;
  showLeft: boolean;
  onPointerDown: (mode: PanelResizeMode, event: PointerEvent<HTMLButtonElement>) => void;
  onKeyDown: (mode: PanelResizeMode, event: KeyboardEvent<HTMLButtonElement>) => void;
  onFit: () => void;
};

export function PanelResizeHandles({
  title,
  showLeft,
  onPointerDown,
  onKeyDown,
  onFit,
}: PanelResizeHandlesProps) {
  return (
    <div className="panel-resize-handles">
      {showLeft ? (
        <button
          type="button"
          className="resize-handle resize-w"
          aria-label={`Resize width of ${title} from the left`}
          title="Drag to resize width"
          onPointerDown={(event) => onPointerDown("w", event)}
          onKeyDown={(event) => onKeyDown("w", event)}
        />
      ) : null}
      <button
        type="button"
        className="resize-handle resize-e"
        aria-label={`Resize width of ${title}`}
        title="Drag to resize width"
        onPointerDown={(event) => onPointerDown("e", event)}
        onKeyDown={(event) => onKeyDown("e", event)}
      />
      <button
        type="button"
        className="resize-handle resize-s"
        aria-label={`Resize height of ${title}`}
        title="Drag to resize height. Double-click to fit content"
        onPointerDown={(event) => onPointerDown("s", event)}
        onKeyDown={(event) => onKeyDown("s", event)}
        onDoubleClick={(event) => {
          event.preventDefault();
          onFit();
        }}
      />
      <button
        type="button"
        className="resize-handle resize-se"
        aria-label={`Resize width and height of ${title}`}
        title="Drag to resize"
        onPointerDown={(event) => onPointerDown("se", event)}
        onKeyDown={(event) => onKeyDown("se", event)}
      />
    </div>
  );
}
