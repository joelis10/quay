import { useCallback } from "react";
import { useUiState } from "../data/hooks";
import { DEFAULT_POTS_SETTINGS, normalisePotsSettings, type PotsSettingsState } from "./model";

export function usePotsSettings(): {
  settings: PotsSettingsState;
  setSettings: (next: (previous: PotsSettingsState) => PotsSettingsState) => void;
  ready: boolean;
} {
  const [stored, setStored, ready] = useUiState<PotsSettingsState>("pots", DEFAULT_POTS_SETTINGS);
  const settings = normalisePotsSettings(stored);
  const setSettings = useCallback(
    (next: (previous: PotsSettingsState) => PotsSettingsState) => {
      setStored((previous) => next(normalisePotsSettings(previous)));
    },
    [setStored],
  );
  return { settings, setSettings, ready };
}
