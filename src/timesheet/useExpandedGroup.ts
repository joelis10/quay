import { useEffect, useRef, useState } from "react";

/** Expanded state for a group card; Escape or a pointer down elsewhere closes it. */
export function useExpandedGroup() {
  const [expanded, setExpanded] = useState(false);
  const cardRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!expanded) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setExpanded(false);
    };
    const onDown = (event: PointerEvent) => {
      if (!cardRef.current?.contains(event.target as Node)) setExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [expanded]);
  return { expanded, setExpanded, cardRef };
}
