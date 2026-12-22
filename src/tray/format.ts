import type { Platform } from "../bindings";

/** Settings toggle label, named for what the platform calls its tray. */
export function keepRunningLabel(platform: Platform | null): string {
  if (platform === "linux") return "Keep running in the system tray";
  if (platform === "macos") return "Keep running in the menu bar";
  return "Keep running in the tray";
}

/** Elapsed time for the current tracked span: `0:07`, `12:34`, `1:02:03`. */
export function formatElapsed(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  if (hours > 0) return `${hours}:${pad(minutes)}:${pad(rest)}`;
  return `${minutes}:${pad(rest)}`;
}
