import type { CommandError } from "../../bindings";

export type CommandResult<T> =
  | { status: "ok"; data: T }
  | { status: "error"; error: CommandError };

export function asCommandError(error: unknown): CommandError {
  if (error && typeof error === "object" && "kind" in error) return error as CommandError;
  return { kind: "network", message: error instanceof Error ? error.message : "" };
}

export function commandErrorMessage(error: unknown): string {
  if (error && typeof error === "object") {
    if ("message" in error && typeof error.message === "string" && error.message !== "") {
      return error.message;
    }
    if ("kind" in error && error.kind === "notConnected") return "Not connected";
  }
  if (error instanceof Error && error.message !== "") return error.message;
  return "Something went wrong";
}

export async function runCommand<T>(
  command: () => Promise<CommandResult<T>>,
): Promise<CommandResult<T>> {
  try {
    return await command();
  } catch (error: unknown) {
    return { status: "error", error: asCommandError(error) };
  }
}
