import { useEffect } from "react";
import { useUiState } from "../data/hooks";
import { applyAccent, DEFAULT_ACCENT, normaliseHex } from "../ui/colour";
import { applyTheme, normaliseTheme, type ThemeMode } from "./theme";

/** Theme from ui_state, applied to the document with live system changes. */
export function useAppliedTheme(): [ThemeMode, (next: ThemeMode) => void, boolean] {
  const [stored, setStored, ready] = useUiState<unknown>("theme", "system");
  const mode = normaliseTheme(stored);
  useEffect(() => {
    if (!ready) return;
    return applyTheme(mode);
  }, [mode, ready]);
  return [mode, (next) => setStored(normaliseTheme(next)), ready];
}

/** Accent from ui_state, applied as the CSS variables in both themes. */
export function useAppliedAccent(): [string, (next: string) => void, boolean] {
  const [stored, setStored, ready] = useUiState<unknown>("accent", DEFAULT_ACCENT);
  const accent = normaliseHex(stored) ?? DEFAULT_ACCENT;
  useEffect(() => {
    if (!ready) return;
    applyAccent(accent);
  }, [accent, ready]);
  return [accent, (next) => setStored(normaliseHex(next) ?? DEFAULT_ACCENT), ready];
}

/**
 * Whether the sidebar takes a tint of the accent, from ui_state (on by
 * default). Marked on the root element; the colour change only animates
 * after the first paint, so starting up doesn't fade the sidebar in.
 */
export function useAppliedSidebarTint(): [boolean, (next: boolean) => void, boolean] {
  const [stored, setStored, ready] = useUiState<unknown>("sidebarTint", true);
  const on = stored !== false;
  useEffect(() => {
    if (!ready) return;
    const root = document.documentElement;
    root.dataset.sideTint = on ? "on" : "off";
    if (root.dataset.sideTintAnim) return;
    const frame = requestAnimationFrame(() => {
      root.dataset.sideTintAnim = "1";
    });
    return () => cancelAnimationFrame(frame);
  }, [on, ready]);
  return [on, (next) => setStored(next), ready];
}
