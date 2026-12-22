import { commands } from "../bindings";
import { applyAccent, DEFAULT_ACCENT, normaliseHex } from "../ui/colour";
import { applyTheme, normaliseTheme } from "./theme";

async function readUiValue(key: string): Promise<unknown> {
  try {
    const result = await commands.uiState(key);
    if (result.status !== "ok" || result.data === null) return undefined;
    return JSON.parse(result.data) as unknown;
  } catch {
    return undefined;
  }
}

let themeCleanup: (() => void) | null = null;

/** Applies saved theme, accent and sidebar tint from SQLite ui state. */
export async function applyStartupPreferences(): Promise<void> {
  const [theme, accent, sidebarTint] = await Promise.all([
    readUiValue("theme"),
    readUiValue("accent"),
    readUiValue("sidebarTint"),
  ]);
  if (themeCleanup) {
    themeCleanup();
    themeCleanup = null;
  }
  themeCleanup = applyTheme(normaliseTheme(theme));
  applyAccent(normaliseHex(accent) ?? DEFAULT_ACCENT);
  document.documentElement.dataset.sideTint = sidebarTint === false ? "off" : "on";
}
