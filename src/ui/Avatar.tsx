import { useState } from "react";

type AvatarProps = {
  /** Initials (or "ME") shown until the photo loads, and if it can't. */
  label: string;
  /** Jira's avatar address. Only https is used. */
  url?: string | null;
  className?: string;
  title?: string;
  /** When the avatar is the only thing naming the person, it carries `title` as its accessible name. */
  named?: boolean;
};

/**
 * A person's avatar: the initials circle, with their profile photo laid over
 * it once it has loaded. The circle has a fixed size, so nothing shifts.
 */
export function Avatar({ label, url, className = "av", title, named = false }: AvatarProps) {
  const src = url && url.startsWith("https://") ? url : null;
  // Keyed on the address so a new person starts fresh.
  return (
    <span
      className={className}
      title={title}
      {...(named && title ? { role: "img", "aria-label": title } : { "aria-hidden": true })}
    >
      {label}
      {src ? <AvatarImage key={src} src={src} /> : null}
    </span>
  );
}

function AvatarImage({ src }: { src: string }) {
  const [state, setState] = useState<"loading" | "on" | "failed">("loading");
  if (state === "failed") return null;
  return (
    <img
      src={src}
      alt=""
      decoding="async"
      referrerPolicy="no-referrer"
      draggable={false}
      className={state === "on" ? "on" : undefined}
      onLoad={() => setState("on")}
      onError={() => setState("failed")}
    />
  );
}
