import { PresetModal } from "./PresetModal";
import { useQuickActions } from "./useQuickActions";
import { useSpaces } from "../data/hooks";

/** Opens the preset modal from the Send menu or the header Actions menu. */
export function NewPresetDialog({
  onClose,
  onSaved,
}: {
  onClose: () => void;
  onSaved: () => void;
}) {
  const { data, presets, savePresets } = useQuickActions();
  const spaces = useSpaces();
  if (data === undefined) return null;
  return (
    <PresetModal
      key="new-from-menu"
      preset={null}
      presets={presets}
      spaces={spaces.data ?? []}
      onClose={onClose}
      onSave={async (preset) => {
        const result = await savePresets([...presets, preset]);
        if (!result.ok) return result.message;
        onSaved();
        return null;
      }}
    />
  );
}
