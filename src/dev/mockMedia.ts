/** Generated, offline data URLs for the browser mock's image attachments. */

type MediaSeed = { label: string; background: string; accent: string; kind: "shot" | "diagram" };

const MEDIA_SEEDS: Record<string, MediaSeed> = {
  "91001": { label: "Depot scanner screenshot", background: "#e8eef3", accent: "#2e7dbd", kind: "shot" },
  "91003": { label: "Invoice footer before fix", background: "#f3ede4", accent: "#c2410c", kind: "shot" },
  "91004": { label: "Invoice footer after fix", background: "#e7f2ec", accent: "#1d6b57", kind: "shot" },
  "91005": { label: "Refund flow sketch", background: "#eef0f6", accent: "#5b5f9e", kind: "diagram" },
  "91006": { label: "Refund flow updated", background: "#e9f0f6", accent: "#2e7dbd", kind: "diagram" },
  "91007": { label: "Customer photo (no size in the comment)", background: "#f1ebf6", accent: "#7a4fb5", kind: "shot" },
};

const dynamicMedia = new Map<string, string>();

/** Registers bytes uploaded during a browser-mock session as a data URL. */
export function registerMockMedia(id: string, dataUrl: string): void {
  dynamicMedia.set(id, dataUrl);
}

/** Clears session uploads so tests start from the seeded attachments only. */
export function resetMockMedia(): void {
  dynamicMedia.clear();
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Returns a data URL for a mocked image attachment, or null for unknown ids. */
export function mockMediaDataUrl(id: string): string | null {
  const uploaded = dynamicMedia.get(id);
  if (uploaded) return uploaded;
  const seed = MEDIA_SEEDS[id];
  if (!seed) return null;
  const shapes =
    seed.kind === "shot"
      ? `<rect x="64" y="112" width="592" height="240" rx="12" fill="#ffffff" stroke="#c7ced6" stroke-width="3"/>
         <rect x="92" y="142" width="224" height="18" rx="4" fill="${seed.accent}"/>
         <rect x="92" y="180" width="520" height="12" rx="4" fill="#d9dfe5"/>
         <rect x="92" y="206" width="460" height="12" rx="4" fill="#d9dfe5"/>
         <rect x="92" y="232" width="380" height="12" rx="4" fill="#d9dfe5"/>
         <rect x="92" y="276" width="128" height="40" rx="8" fill="${seed.accent}" opacity="0.85"/>`
      : `<rect x="56" y="128" width="150" height="72" rx="10" fill="${seed.accent}" opacity="0.9"/>
         <rect x="286" y="128" width="150" height="72" rx="10" fill="#ffffff" stroke="${seed.accent}" stroke-width="3"/>
         <rect x="512" y="128" width="150" height="72" rx="10" fill="${seed.accent}" opacity="0.55"/>
         <rect x="516" y="256" width="142" height="52" rx="10" fill="#ffffff" stroke="#c7ced6" stroke-width="3"/>
         <path d="M206 164h80M436 164h76M438 282h78" stroke="#7d8894" stroke-width="4" fill="none"/>
         <path d="M270 156l16 8-16 8M496 156l16 8-16 8" stroke="#7d8894" stroke-width="4" fill="none"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="420" viewBox="0 0 720 420">
    <rect width="720" height="420" fill="${seed.background}"/>
    ${shapes}
    <text x="360" y="388" text-anchor="middle" font-family="system-ui, sans-serif" font-size="20" font-weight="600" fill="#424a53">${escapeXml(seed.label)}</text>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
