import { useCallback, useEffect, useRef, useState } from "react";
import { commands, type QuickActionPreset, type QuickActions } from "../bindings";
import { errorText } from "../data/hooks";
import { QUICK_ACTIONS_VERSION } from "./model";
import { rememberedPresets, rememberPresets } from "./presetMemory";

export type SavePresetsResult =
  | { ok: true; data: QuickActions }
  | { ok: false; message: string };

export type QuickActionsState = {
  data: QuickActions | undefined;
  presets: QuickActionPreset[];
  loading: boolean;
  error: string | null;
  reload: () => void;
  savePresets: (presets: QuickActionPreset[]) => Promise<SavePresetsResult>;
};

/** Loads and saves the quick action presets (the Send menu, Actions and pots). */
export function useQuickActions(): QuickActionsState {
  const [data, setData] = useState<QuickActions | undefined>(rememberedPresets);
  const [loading, setLoading] = useState(() => rememberedPresets() === undefined);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      seq.current += 1;
    };
  }, []);

  const fetchPresets = useCallback(() => {
    const current = ++seq.current;
    commands
      .quickActions()
      .then((result) => {
        if (!alive.current || current !== seq.current) return;
        if (result.status === "ok") {
          rememberPresets(result.data);
          setData(result.data);
          setError(null);
        } else {
          setError(errorText(result.error));
        }
        setLoading(false);
      })
      .catch((reason: unknown) => {
        if (!alive.current || current !== seq.current) return;
        setError(reason instanceof Error ? reason.message : "Something went wrong");
        setLoading(false);
      });
  }, []);

  const reload = useCallback(() => {
    setLoading(true);
    setError(null);
    fetchPresets();
  }, [fetchPresets]);

  useEffect(() => {
    fetchPresets();
  }, [fetchPresets]);

  const savePresets = useCallback(
    async (presets: QuickActionPreset[]): Promise<SavePresetsResult> => {
      const version = data?.version ?? QUICK_ACTIONS_VERSION;
      try {
        const result = await commands.saveQuickActions({ version, presets });
        if (result.status === "ok") {
          rememberPresets(result.data);
          if (alive.current) {
            setData(result.data);
            setError(null);
          }
          return { ok: true, data: result.data };
        }
        return { ok: false, message: errorText(result.error) };
      } catch (reason: unknown) {
        return {
          ok: false,
          message: reason instanceof Error ? reason.message : "Something went wrong",
        };
      }
    },
    [data?.version],
  );

  return {
    data,
    presets: data?.presets ?? [],
    loading,
    error,
    reload,
    savePresets,
  };
}
