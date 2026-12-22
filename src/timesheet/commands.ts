import { commands, type CommandError } from "../bindings";

export type CommandResult<T> =
  | { status: "ok"; data: T }
  | { status: "error"; error: CommandError };

function asCommandError(error: unknown): CommandError {
  if (error && typeof error === "object" && "kind" in error) return error as CommandError;
  return { kind: "network", message: error instanceof Error ? error.message : "" };
}

/** Calls a Tauri command when the current build or test mock provides it. */
export async function callCommand<T>(
  name: string,
  ...args: unknown[]
): Promise<CommandResult<T> | null> {
  const table = commands as unknown as Record<string, unknown>;
  const fn = table[name];
  if (typeof fn !== "function") return null;
  try {
    const result = await (fn as (...values: unknown[]) => Promise<unknown>).apply(commands, args);
    if (result && typeof result === "object" && "status" in result) {
      return result as CommandResult<T>;
    }
    return null;
  } catch (error: unknown) {
    return { status: "error", error: asCommandError(error) };
  }
}
