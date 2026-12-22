import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  contrastRatio,
  contrastText,
  DARK_SURFACE,
  DEFAULT_ACCENT,
  hexToHsv,
  hsvToRgb,
  LIGHT_SURFACE,
  normaliseHex,
  parseHex,
  rgbToHex,
  type Rgb,
} from "./colour";

export const PICKER_SWATCHES = [
  "#c2410c",
  "#e4572e",
  "#d39012",
  "#8a6d3b",
  "#5f8a2a",
  "#1d6b57",
  "#0f7c86",
  "#2e7dbd",
  "#2b59c3",
  "#4b4fbf",
  "#7a3f8f",
  "#b23a6f",
  "#b8325a",
  "#6b4b3e",
  "#4a525b",
  "#1f2a37",
] as const;

export type ColourSwatchGroup = {
  label: string;
  colours: readonly string[];
};

export type ColourPickerProps = {
  /** Control the popup is anchored to. */
  anchor: HTMLElement;
  /** Current colour as `#rrggbb`. */
  value: string;
  onPick: (hex: string) => void;
  onClose: () => void;
  /** Extra swatch groups, such as a logo's colours, shown before Presets. */
  swatches?: ColourSwatchGroup[];
  title?: string;
};

const WHITE: Rgb = [255, 255, 255];
const DARK: Rgb = parseHex(DARK_SURFACE) ?? [27, 31, 36];

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export function ColourPicker({
  anchor,
  value,
  onPick,
  onClose,
  swatches = [],
  title = "Pick a colour",
}: ColourPickerProps) {
  const initial = normaliseHex(value) ?? DEFAULT_ACCENT;
  const [hsv, setHsv] = useState<[number, number, number]>(() => hexToHsv(initial));
  const hsvRef = useRef(hsv);
  const [hexDraft, setHexDraft] = useState(() => initial.toUpperCase());
  const [hexError, setHexError] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  const dragCleanup = useRef<(() => void) | null>(null);
  const closeRef = useRef(onClose);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    closeRef.current = onClose;
  });

  useEffect(() => {
    return () => {
      dragCleanup.current?.();
      dragCleanup.current = null;
    };
  }, []);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popupRef.current?.contains(target)) return;
      if (anchor.contains(target)) return;
      closeRef.current();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeRef.current();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [anchor]);

  useLayoutEffect(() => {
    const el = popupRef.current;
    if (!el) return;
    const rect = anchor.getBoundingClientRect();
    const height = el.offsetHeight;
    const width = el.offsetWidth;
    const maxLeft = Math.max(8, window.innerWidth - width - 8);
    let left: number;
    let top: number;
    if (rect.bottom + 8 + height <= window.innerHeight) {
      top = rect.bottom + 8;
      left = Math.max(8, Math.min(rect.left, maxLeft));
    } else if (rect.top - 8 - height >= 0) {
      top = rect.top - 8 - height;
      left = Math.max(8, Math.min(rect.left, maxLeft));
    } else {
      top = Math.max(8, Math.min(rect.top + rect.height / 2 - height / 2, window.innerHeight - height - 8));
      left =
        rect.left - width - 8 >= 8
          ? rect.left - width - 8
          : Math.max(8, Math.min(rect.right + 8, maxLeft));
    }
    setPos({ left, top });
  }, [anchor]);

  const [h, s, v] = hsv;
  const currentRgb = hsvToRgb(h, s, v);
  const currentHex = rgbToHex(currentRgb);
  const onLight = contrastRatio(currentRgb, WHITE);
  const onDark = contrastRatio(currentRgb, DARK);
  const needsAdjust = Math.min(onLight, onDark) < 4.5;
  const lightRgb = parseHex(LIGHT_SURFACE) ?? WHITE;
  const draftValid = normaliseHex(hexDraft) !== null;

  const applyHsv = (next: [number, number, number]) => {
    hsvRef.current = next;
    setHsv(next);
    setHexDraft(rgbToHex(hsvToRgb(next[0], next[1], next[2])).toUpperCase());
    setHexError(false);
  };

  const updateFromPointer = (
    kind: "sv" | "hue",
    element: HTMLElement,
    clientX: number,
    clientY: number,
  ) => {
    const rect = element.getBoundingClientRect();
    const x = rect.width > 0 ? clampUnit((clientX - rect.left) / rect.width) : 0;
    const y = rect.height > 0 ? clampUnit((clientY - rect.top) / rect.height) : 0;
    const [hue, sat, val] = hsvRef.current;
    if (kind === "sv") {
      applyHsv([hue, x, 1 - y]);
    } else {
      applyHsv([Math.min(359.9, x * 360), sat, val]);
    }
  };

  const startDrag = (kind: "sv" | "hue", event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragCleanup.current?.();
    const element = event.currentTarget;
    const onMove = (move: PointerEvent) => {
      updateFromPointer(kind, element, move.clientX, move.clientY);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      if (dragCleanup.current === cleanup) dragCleanup.current = null;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
    dragCleanup.current = cleanup;
    updateFromPointer(kind, element, event.clientX, event.clientY);
  };

  const onSvKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const [hue, sat, val] = hsvRef.current;
    let nextSat = sat;
    let nextVal = val;
    if (event.key === "ArrowLeft") nextSat = clampUnit(sat - 0.02);
    else if (event.key === "ArrowRight") nextSat = clampUnit(sat + 0.02);
    else if (event.key === "ArrowUp") nextVal = clampUnit(val + 0.02);
    else if (event.key === "ArrowDown") nextVal = clampUnit(val - 0.02);
    else return;
    event.preventDefault();
    applyHsv([hue, nextSat, nextVal]);
  };

  const onHueKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const [hue, sat, val] = hsvRef.current;
    const nextHue =
      event.key === "ArrowLeft"
        ? hue - 1
        : event.key === "ArrowRight"
          ? hue + 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? 359
              : null;
    if (nextHue === null) return;
    event.preventDefault();
    applyHsv([((nextHue % 360) + 360) % 360, sat, val]);
  };

  const pickSwatch = (colour: string) => {
    const parsed = normaliseHex(colour);
    if (!parsed) return;
    applyHsv(hexToHsv(parsed));
  };

  const onHexInput = (raw: string) => {
    setHexDraft(raw);
    const parsed = normaliseHex(raw);
    if (parsed) {
      setHexError(false);
      const next = hexToHsv(parsed);
      hsvRef.current = next;
      setHsv(next);
    } else {
      setHexError(true);
    }
  };

  const onUse = () => {
    const parsed = normaliseHex(hexDraft);
    if (!parsed) {
      setHexError(true);
      return;
    }
    onPick(parsed);
    closeRef.current();
  };

  const popup = (
    <div
      ref={popupRef}
      className="cp"
      role="dialog"
      aria-label={title}
      style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? "visible" : "hidden" }}
    >
      <div
        className="cp-sv"
        role="slider"
        tabIndex={0}
        aria-label="Saturation and brightness"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(s * 100)}
        style={{ "--h": h } as CSSProperties}
        onPointerDown={(event) => startDrag("sv", event)}
        onKeyDown={onSvKeyDown}
      >
        <span className="cp-knob" style={{ left: `${s * 100}%`, top: `${(1 - v) * 100}%` }} />
      </div>
      <div
        className="cp-hue"
        role="slider"
        tabIndex={0}
        aria-label="Hue"
        aria-valuemin={0}
        aria-valuemax={359}
        aria-valuenow={Math.round(h)}
        onPointerDown={(event) => startDrag("hue", event)}
        onKeyDown={onHueKeyDown}
      >
        <span className="cp-knob" style={{ left: `${(h / 360) * 100}%` }} />
      </div>
      <div className="cp-row">
        <span className="cp-prev" style={{ "--c": currentHex } as CSSProperties} />
        <input
          className="inp"
          aria-label="Hex colour"
          aria-invalid={hexError || undefined}
          maxLength={7}
          spellCheck={false}
          autoComplete="off"
          value={hexDraft}
          onChange={(event) => onHexInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              onUse();
            }
          }}
          onBlur={() => {
            const parsed = normaliseHex(hexDraft);
            if (parsed) {
              setHexError(false);
              setHexDraft(parsed.toUpperCase());
            }
          }}
        />
      </div>
      {hexError ? (
        <span className="cp-error" role="alert">
          Use a 6-digit hex colour
        </span>
      ) : null}
      {swatches.map((group) => (
        <div className="cp-group" key={group.label}>
          <span className="cp-label">{group.label}</span>
          <div className="cp-sw">
            {group.colours.map((colour) => (
              <button
                key={colour}
                type="button"
                style={{ "--c": colour } as CSSProperties}
                title={colour.toUpperCase()}
                aria-label={`Use ${colour.toUpperCase()}`}
                onClick={() => pickSwatch(colour)}
              />
            ))}
          </div>
        </div>
      ))}
      <div className="cp-group">
        <span className="cp-label">Presets</span>
        <div className="cp-sw">
          {PICKER_SWATCHES.map((colour) => (
            <button
              key={colour}
              type="button"
              style={{ "--c": colour } as CSSProperties}
              title={colour.toUpperCase()}
              aria-label={`Use ${colour.toUpperCase()}`}
              onClick={() => pickSwatch(colour)}
            />
          ))}
        </div>
      </div>
      <div className="cp-contrast" aria-live="polite">
        <span>
          On light <b className={onLight < 4.5 ? "bad" : undefined}>{contrastText(currentRgb, lightRgb)}</b>
        </span>
        <span>
          On dark <b className={onDark < 4.5 ? "bad" : undefined}>{contrastText(currentRgb, DARK)}</b>
        </span>
        {needsAdjust ? <span className="bad">Text is adjusted to stay readable</span> : null}
      </div>
      <div className="cp-foot">
        <button type="button" className="btn sm" onClick={() => closeRef.current()}>
          Cancel
        </button>
        <button
          type="button"
          className="btn primary sm"
          disabled={!draftValid || hexError}
          onClick={onUse}
        >
          Use
        </button>
      </div>
    </div>
  );

  return createPortal(popup, document.body);
}
