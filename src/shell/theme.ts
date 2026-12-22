export type ThemeMode = "light" | "dark" | "system";

export function normaliseTheme(value: unknown): ThemeMode {
  return value === "light" || value === "dark" || value === "system" ? value : "system";
}

export function applyTheme(mode: ThemeMode): () => void {
  const root = document.documentElement;
  if (mode !== "system") {
    root.dataset.theme = mode;
    return () => {};
  }
  const query = "(prefers-color-scheme: dark)";
  if (typeof window.matchMedia !== "function") {
    root.dataset.theme = "light";
    return () => {};
  }
  const media = window.matchMedia(query);
  const apply = () => {
    root.dataset.theme = media.matches ? "dark" : "light";
  };
  apply();
  media.addEventListener("change", apply);
  return () => {
    media.removeEventListener("change", apply);
  };
}
