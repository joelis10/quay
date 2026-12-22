export type SiteMode = "atlassian" | "custom";

const ATLASSIAN_HOST = "atlassian.net";
const ATLASSIAN_SUFFIX = `.${ATLASSIAN_HOST}`;
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//;

function hostOf(value: string): string {
  return (value.toLowerCase().replace(SCHEME, "").split(/[/?#]/, 1)[0] ?? "")
    .replace(/:\d+$/, "")
    .replace(/\.$/, "");
}

/** Extracts a Jira Cloud subdomain from a subdomain, host or full URL. */
export function extractSubdomain(input: string): string {
  const host = hostOf(input.trim());
  const bare =
    host === ATLASSIAN_HOST
      ? ""
      : host.endsWith(ATLASSIAN_SUFFIX)
        ? host.slice(0, -ATLASSIAN_SUFFIX.length)
        : host;
  return bare.replace(/[^a-z0-9-]/g, "");
}

/** The site URL sent to `connectJira` for the current mode and field value. */
export function buildSiteUrl(mode: SiteMode, input: string): string {
  if (mode === "custom") return input.trim();
  const subdomain = extractSubdomain(input);
  return subdomain === "" ? "" : `https://${subdomain}.atlassian.net`;
}

/** Converts the field value when switching between the two site modes. */
export function convertSite(value: string, to: SiteMode): string {
  const trimmed = value.trim();
  if (trimmed === "") return "";
  if (to === "custom") {
    const subdomain = extractSubdomain(trimmed);
    return subdomain === "" ? "" : `https://${subdomain}.atlassian.net`;
  }
  const host = hostOf(trimmed);
  if (host === ATLASSIAN_HOST || host.endsWith(ATLASSIAN_SUFFIX) || !host.includes(".")) {
    return extractSubdomain(trimmed);
  }
  return "";
}
