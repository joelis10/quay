/** A settings block to focus after navigation (for example from a ticket cog). */
let pending: string | null = null;

export function requestSettingsFocus(id: string): void {
  pending = id;
}

export function takeSettingsFocus(): string | null {
  const id = pending;
  pending = null;
  return id;
}

export function resetSettingsFocusForTests(): void {
  pending = null;
}
