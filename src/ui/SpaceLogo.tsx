import { useState } from "react";
import { useSpaceLogos } from "./spaceLogos";

type SpaceLogoProps = {
  /** The Space whose logo to show; `null` keeps the letter tile. */
  spaceKey?: string | null;
  /** The letter(s) shown on the coloured tile until or instead of a logo. */
  fallback: string;
  /** The existing tile class that sets the size, colour and shape. */
  className?: string;
};

/**
 * A Space's coloured letter tile with its logo image laid over it once it has
 * loaded. The image fills the tile's box and border radius, so nothing shifts;
 * if there is no logo, it is still loading, or it fails, the letter stays.
 */
export function SpaceLogo({ spaceKey, fallback, className }: SpaceLogoProps) {
  const logos = useSpaceLogos();
  const src = spaceKey ? logos[spaceKey] : undefined;
  return (
    <span
      className={"space-logo" + (className ? ` ${className}` : "")}
      aria-hidden="true"
    >
      {fallback}
      {src ? <SpaceLogoImage key={src} src={src} /> : null}
    </span>
  );
}

function SpaceLogoImage({ src }: { src: string }) {
  const [state, setState] = useState<"loading" | "on" | "failed">("loading");
  if (state === "failed") return null;
  return (
    <img
      src={src}
      alt=""
      decoding="async"
      draggable={false}
      referrerPolicy="no-referrer"
      className={state === "on" ? "on" : undefined}
      onLoad={() => setState("on")}
      onError={() => setState("failed")}
    />
  );
}
