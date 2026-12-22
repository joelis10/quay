import type { ReactNode } from "react";

const ICONS = {
  grid: (
    <>
      <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
      <rect x="13.5" y="13.5" width="7" height="7" rx="1.5" />
    </>
  ),
  filter: <path d="M4 5h16l-6 7.5V18l-4 2v-7.5z" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
  bell: (
    <>
      <path d="M6.5 14v-5a5.5 5.5 0 0 1 11 0v5l1.5 2h-14z" />
      <path d="M10 18.5a2 2 0 0 0 4 0" />
    </>
  ),
  moon: <path d="M19.13 14.87A7.5 7.5 0 1 1 9.13 4.87a6 6 0 0 0 10 10z" />,
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m20 20-4.2-4.2" />
    </>
  ),
  sliders: (
    <>
      <path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="12" r="2" />
      <circle cx="17" cy="17" r="2" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  more: (
    <>
      <circle cx="5.5" cy="12" r="1.2" />
      <circle cx="12" cy="12" r="1.2" />
      <circle cx="18.5" cy="12" r="1.2" />
    </>
  ),
  grip: (
    <>
      <circle cx="9" cy="6" r="1" />
      <circle cx="15" cy="6" r="1" />
      <circle cx="9" cy="12" r="1" />
      <circle cx="15" cy="12" r="1" />
      <circle cx="9" cy="18" r="1" />
      <circle cx="15" cy="18" r="1" />
    </>
  ),
  left: <path d="m14.5 6-6 6 6 6" />,
  right: <path d="m9.5 6 6 6-6 6" />,
  down: <path d="m6 9.5 6 6 6-6" />,
  cal: (
    <>
      <rect x="3.5" y="5" width="17" height="15.5" rx="2" />
      <path d="M3.5 10h17M8 3v4M16 3v4" />
    </>
  ),
  git: (
    <>
      <circle cx="7" cy="6" r="2.2" />
      <circle cx="7" cy="18" r="2.2" />
      <circle cx="17" cy="8" r="2.2" />
      <path d="M7 8.2v7.6M17 10.2c0 4-5 3.5-8.6 6.4" />
    </>
  ),
  win: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <path d="M3.5 9h17" />
    </>
  ),
  out: <path d="M14 4.5h5.5V10M19.5 4.5 11 13M18 14v4.5a1 1 0 0 1-1 1H5.5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1H10" />,
  x: <path d="m6.5 6.5 11 11M17.5 6.5l-11 11" />,
  layout: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <path d="M10 4.5v15M10 12h10.5" />
    </>
  ),
  lines: <path d="M5 7h14M5 12h14M5 17h9" />,
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  play: <path d="M8 5.5v13l10-6.5z" />,
  pause: <path d="M8.5 5.5v13M15.5 5.5v13" />,
  pen: (
    <>
      <path d="M4.5 19.5h4l10-10a2.8 2.8 0 0 0-4-4l-10 10z" />
      <path d="m13.5 6.5 4 4" />
    </>
  ),
  gear: (
    <>
      <path d="M10.77 5.62L10.57 3.11L13.43 3.11L13.23 5.62A6.5 6.5 0 0 1 15.65 6.62L17.27 4.7L19.3 6.73L17.38 8.35A6.5 6.5 0 0 1 18.38 10.77L20.89 10.57L20.89 13.43L18.38 13.23A6.5 6.5 0 0 1 17.38 15.65L19.3 17.27L17.27 19.3L15.65 17.38A6.5 6.5 0 0 1 13.23 18.38L13.43 20.89L10.57 20.89L10.77 18.38A6.5 6.5 0 0 1 8.35 17.38L6.73 19.3L4.7 17.27L6.62 15.65A6.5 6.5 0 0 1 5.62 13.23L3.11 13.43L3.11 10.57L5.62 10.77A6.5 6.5 0 0 1 6.62 8.35L4.7 6.73L6.73 4.7L8.35 6.62A6.5 6.5 0 0 1 10.77 5.62Z" />
      <circle cx="12" cy="12" r="2.75" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="10.5" width="14" height="9.5" rx="2" />
      <path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" />
    </>
  ),
  sort: <path d="M8 5v14M4.5 15.5 8 19l3.5-3.5M16 19V5M12.5 8.5 16 5l3.5 3.5" />,
  spark: (
    <>
      <path d="M10 3.5l1.8 5 5 1.8-5 1.8-1.8 5-1.8-5-5-1.8 5-1.8z" />
      <path d="M18 14.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z" />
    </>
  ),
  bolt: <path d="M13 3 5.5 13.5H11l-1 7.5L18 10h-5.5z" />,
  refresh: (
    <>
      <path d="M20 11a8 8 0 0 0-14.3-4.2L4 9" />
      <path d="M4 4v5h5" />
      <path d="M4 13a8 8 0 0 0 14.3 4.2L20 15" />
      <path d="M20 20v-5h-5" />
    </>
  ),
  warn: (
    <>
      <path d="M12 4 3 19.5h18z" />
      <path d="M12 10v4.5" />
      <path d="M12 17.2v.3" />
    </>
  ),
  bold: (
    <>
      <path d="M7 5h5.5a3.5 3.5 0 0 1 0 7H7z" />
      <path d="M7 12h6.5a4 4 0 0 1 0 7H7z" />
    </>
  ),
  italic: <path d="M10 5h7M7 19h7M14 5l-4 14" />,
  underline: <path d="M7 4v7a5 5 0 0 0 10 0V4M5.5 20h13" />,
  strikethrough: (
    <>
      <path d="M7 8.5c.6-2.1 2.5-3.5 5.2-3.5 2.5 0 4.3.9 5.2 2.4" />
      <path d="M17 15.5c-.6 2.1-2.5 3.5-5.2 3.5-2.5 0-4.3-.9-5.2-2.4" />
      <path d="M4.5 12h15" />
    </>
  ),
  code: <path d="m9 7-5 5 5 5M15 7l5 5-5 5M13.5 5l-3 14" />,
  codeBlock: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <path d="m8 9 3 3-3 3M12.5 15H16" />
    </>
  ),
  attach: (
    <path d="M20 11.5 11.4 20a4.4 4.4 0 0 1-6.2-6.2l8.6-8.6a3 3 0 0 1 4.2 4.2l-8.4 8.4a1.6 1.6 0 0 1-2.3-2.3l7.8-7.8" />
  ),
  link: (
    <>
      <path d="M10.5 13.5a4 4 0 0 0 5.7 0l2.3-2.3a4 4 0 0 0-5.7-5.7l-1.3 1.3" />
      <path d="M13.5 10.5a4 4 0 0 0-5.7 0l-2.3 2.3a4 4 0 0 0 5.7 5.7l1.3-1.3" />
    </>
  ),
  bulletList: (
    <>
      <circle cx="5" cy="7" r="1" />
      <circle cx="5" cy="12" r="1" />
      <circle cx="5" cy="17" r="1" />
      <path d="M9 7h11M9 12h11M9 17h11" />
    </>
  ),
  orderedList: (
    <>
      <path d="M9 7h11M9 12h11M9 17h11" />
      <path d="M4 6l1.5-1v4M3.5 14.5c0-.8.7-1.3 1.4-1.3.8 0 1.3.5 1.3 1.2 0 1.3-2.7 2-2.7 3.1h2.8" />
    </>
  ),
  quote: (
    <>
      <path d="M5 7h5v5H7.5c0 2.4-.8 3.7-2.5 4.8M14 7h5v5h-2.5c0 2.4-.8 3.7-2.5 4.8" />
    </>
  ),
  // Text format: a large T and a small T, drawn like the other icons.
  moreFormatting: <path d="M3 7V5h11v2M8.5 5v14M6.5 19h4M14 13v-1.5h7V13M17.5 11.5V19M16 19h3" />,
  sideCollapse: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <path d="M9.5 4.5v15" />
      <path d="m16.5 9-3 3 3 3" />
    </>
  ),
  sideExpand: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <path d="M9.5 4.5v15" />
      <path d="m13.5 9 3 3-3 3" />
    </>
  ),
  inbox: (
    <>
      <path d="M4 13.5 6.5 5h11L20 13.5V19H4z" />
      <path d="M4 13.5h4.2l1.3 2.5h5l1.3-2.5H20" />
    </>
  ),
  flag: (
    <>
      <path d="M6 20.5v-16" />
      <path d="M6 5h11l-2.5 4L17 13H6" />
    </>
  ),
  star: <path d="m12 4 2.45 5.1 5.55.8-4 3.95.95 5.55L12 16.8 7.05 19.4 8 13.85 4 9.9l5.55-.8z" />,
  chart: (
    <>
      <path d="M4 19.5h16" />
      <path d="M7.5 19.5v-5M12 19.5V7.5M16.5 19.5v-8" />
    </>
  ),
  users: (
    <>
      <circle cx="9" cy="8.5" r="3.2" />
      <path d="M3.5 19.5c0-3.2 2.5-5.2 5.5-5.2s5.5 2 5.5 5.2" />
      <path d="M15.5 5.6a3.1 3.1 0 0 1 0 5.9" />
      <path d="M17.2 14.6c2 .6 3.3 2.4 3.3 4.9" />
    </>
  ),
  briefcase: (
    <>
      <rect x="3.5" y="7.5" width="17" height="11.5" rx="2" />
      <path d="M9 7.5V6a1.5 1.5 0 0 1 1.5-1.5h3A1.5 1.5 0 0 1 15 6v1.5" />
      <path d="M3.5 12.5h17" />
    </>
  ),
  wrench:
    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.3-3.3a6 6 0 0 1-7.6 7.6l-6.7 6.7a2.1 2.1 0 0 1-3-3l6.7-6.7a6 6 0 0 1 7.6-7.6z" />,
  bug: (
    <>
      <rect x="7.5" y="7.5" width="9" height="12" rx="4.5" />
      <path d="M9.5 7.5V6a2.5 2.5 0 0 1 5 0v1.5" />
      <path d="M3.5 11.5h4M16.5 11.5h4M3.5 16.5h4M16.5 16.5h4M5.5 6.5 8 8.5M18.5 6.5 16 8.5" />
    </>
  ),
  rocket: (
    <>
      <path d="M12 3.5c2.8 1.7 4.5 4.6 4.5 8 0 1.5-.3 2.8-.9 4h-7.2c-.6-1.2-.9-2.5-.9-4 0-3.4 1.7-6.3 4.5-8z" />
      <circle cx="12" cy="10" r="1.6" />
      <path d="M9 15.5c-1.5.9-2.5 2.3-2.5 4 1.6 0 3-.5 4.2-1.4M15 15.5c1.5.9 2.5 2.3 2.5 4-1.6 0-3-.5-4.2-1.4" />
    </>
  ),
  folder:
    <path d="M3.5 7a1.5 1.5 0 0 1 1.5-1.5h4.2l2 2.2H19a1.5 1.5 0 0 1 1.5 1.5v8.3A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z" />,
  tag: (
    <>
      <path d="M4.5 4.5h6.8l8.2 8.2-6.8 6.8-8.2-8.2z" />
      <circle cx="8.2" cy="8.2" r="1.2" />
    </>
  ),
  heart:
    <path d="M12 19.5s-7.5-4.4-7.5-9.7A4.2 4.2 0 0 1 12 7a4.2 4.2 0 0 1 7.5 2.8c0 5.3-7.5 9.7-7.5 9.7z" />,
  shield: <path d="M12 3.8 5 6.3v5.3c0 4.2 2.8 7.4 7 8.8 4.2-1.4 7-4.6 7-8.8V6.3z" />,
  globe: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17" />
      <path d="M12 3.5c2.4 2.3 3.6 5.1 3.6 8.5s-1.2 6.2-3.6 8.5c-2.4-2.3-3.6-5.1-3.6-8.5S9.6 5.8 12 3.5z" />
    </>
  ),
  headset: (
    <>
      <path d="M4.5 13v-1.5a7.5 7.5 0 0 1 15 0V13" />
      <rect x="3.5" y="12.5" width="3.5" height="5.5" rx="1.5" />
      <rect x="17" y="12.5" width="3.5" height="5.5" rx="1.5" />
      <path d="M19 18v.8a2.2 2.2 0 0 1-2.2 2.2H13" />
    </>
  ),
  home: (
    <>
      <path d="m3.5 11.5 8.5-7 8.5 7" />
      <path d="M5.5 10v9.5h13V10" />
      <path d="M10 19.5v-5h4v5" />
    </>
  ),
  layers: (
    <>
      <path d="m12 4 8.5 4.5L12 13 3.5 8.5z" />
      <path d="m3.5 12.2 8.5 4.5 8.5-4.5" />
      <path d="m3.5 15.8 8.5 4.5 8.5-4.5" />
    </>
  ),
  target: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="12" r="4.5" />
      <circle cx="12" cy="12" r="1" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof ICONS;

export function Icon({ name }: { name: IconName }) {
  return (
    <svg className="ico" viewBox="0 0 24 24" aria-hidden="true">
      {ICONS[name]}
    </svg>
  );
}

/**
 * `steady` is for controls whose results stream in: WebKit runs a normal
 * spinner outside the page and, while the page is busy drawing streamed text,
 * re-syncs it to the page's clock, so it jumps backwards. A steady spinner is
 * animated within the page instead.
 */
export function Spinner({ steady = false }: { steady?: boolean } = {}) {
  return <span className={steady ? "spin spin-steady" : "spin"} aria-hidden="true" />;
}
