import type { CommandError } from "../bindings";

export function ageText(at: number, now = Date.now()): string {
  const diff = Math.max(0, now - at);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function formatUtcTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

export function plainCommandError(error: CommandError | null | undefined): string | null {
  if (!error) return null;
  if ("message" in error && typeof error.message === "string" && error.message !== "") return error.message;
  return "Something went wrong";
}
