import type { QuickActions } from "../bindings";

/**
 * The presets last loaded or saved, so a pots overlay or menu that opens later
 * shows them at once while it reads them again.
 */
let lastKnown: QuickActions | undefined;

export function rememberedPresets(): QuickActions | undefined {
  return lastKnown;
}

export function rememberPresets(data: QuickActions): void {
  lastKnown = data;
}

/** Test hook: forget the remembered presets. */
export function forgetPresets(): void {
  lastKnown = undefined;
}
