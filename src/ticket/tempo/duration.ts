const MIN_SECONDS = 60;
const MAX_SECONDS = 24 * 60 * 60;

/**
 * Parses a typed duration into seconds. Accepts `1h 05m`, `1h5m`, `1h`,
 * `90m`, `90` (minutes), `1.5h`, `1,5h` and `1:30`; spaces and case are
 * ignored. Invalid, zero, under one minute or over 24 hours returns `null`.
 */
export function parseDuration(input: string): number | null {
  const cleaned = input.replace(/\s+/g, "").toLowerCase().replace(/,/g, ".");
  if (cleaned === "") return null;

  const colon = /^(\d+):(\d{1,2})$/.exec(cleaned);
  if (colon) {
    const hours = Number(colon[1]);
    const minutes = Number(colon[2]);
    if (!Number.isFinite(hours) || !Number.isFinite(minutes) || minutes >= 60) return null;
    const seconds = Math.round(hours * 3600 + minutes * 60);
    return seconds >= MIN_SECONDS && seconds <= MAX_SECONDS ? seconds : null;
  }

  let rest = cleaned;
  let seconds = 0;
  let tokens = 0;
  let bare = false;
  while (rest.length > 0) {
    const match = /^(\d+(?:\.\d+)?)([hm]?)/.exec(rest);
    if (!match) return null;
    const value = Number(match[1]);
    const unit = match[2];
    if (!Number.isFinite(value)) return null;
    if (unit === "") {
      if (bare || tokens > 0) return null;
      bare = true;
      seconds += value * 60;
    } else {
      if (bare) return null;
      seconds += unit === "h" ? value * 3600 : value * 60;
    }
    tokens += 1;
    if (tokens > 4) return null;
    rest = rest.slice(match[0].length);
  }
  if (tokens === 0) return null;
  const rounded = Math.round(seconds);
  if (!Number.isFinite(rounded) || rounded < MIN_SECONDS || rounded > MAX_SECONDS) return null;
  return rounded;
}

/** Formats seconds as `1h 05m`, `45m` or `2h`. */
export function formatDuration(seconds: number): string {
  const totalMinutes = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds / 60)) : 0;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  if (minutes === 0) return `${hours}h`;
  return `${hours}h ${String(minutes).padStart(2, "0")}m`;
}
