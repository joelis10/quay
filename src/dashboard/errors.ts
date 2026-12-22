export function commandErrorText(error: unknown): string {
  if (error && typeof error === "object") {
    if ("message" in error && typeof (error as { message?: unknown }).message === "string") {
      const message = (error as { message: string }).message;
      if (message !== "") return message;
    }
    if ("kind" in error) {
      const kind = (error as { kind?: unknown }).kind;
      if (kind === "notConnected") return "Not connected";
      if (kind === "auth") return "Sign in failed";
      if (kind === "network") return "Network error";
      if (kind === "storage") return "Storage error";
      if (kind === "keychain") return "Keychain error";
      if (kind === "invalid") return "Invalid request";
    }
  }
  if (error instanceof Error && error.message !== "") return error.message;
  return "Something went wrong";
}
