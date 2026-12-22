const TICKET_KEY = /^[A-Za-z][A-Za-z0-9_]+-[0-9]+$/;

function normaliseKey(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return TICKET_KEY.test(trimmed) ? trimmed.toUpperCase() : null;
}

function httpsUrl(value: string | undefined): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * The issue key for a link to a ticket on the connected Jira site, or null
 * when the link is off-site or not one of Jira's ticket URL shapes.
 */
export function ticketKeyFromUrl(href: string, siteOrigin?: string): string | null {
  if (!href || !siteOrigin) return null;
  const site = httpsUrl(siteOrigin);
  if (!site) return null;
  let link: URL;
  try {
    link = new URL(href);
  } catch {
    return null;
  }
  if (link.protocol !== "https:") return null;
  if (link.host.toLowerCase() !== site.host.toLowerCase()) return null;

  const path = link.pathname.replace(/\/+$/, "");

  const browse = /^\/browse\/([^/]+)$/.exec(path);
  if (browse) {
    const key = normaliseKey(browse[1]);
    if (key) return key;
  }

  const serviceDesk = /^\/jira\/servicedesk\/projects\/[^/]+\/queues\/.+\/([^/]+)$/.exec(path);
  if (serviceDesk) {
    const key = normaliseKey(serviceDesk[1]);
    if (key) return key;
  }

  const software = /^\/jira\/software\/.+\/issues\/([^/]+)$/.exec(path);
  if (software) {
    const key = normaliseKey(software[1]);
    if (key) return key;
  }

  const portal = /^\/servicedesk\/customer\/portal\/[^/]+\/([^/]+)$/.exec(path);
  if (portal) {
    const key = normaliseKey(portal[1]);
    if (key) return key;
  }

  return normaliseKey(link.searchParams.get("selectedIssue"));
}
