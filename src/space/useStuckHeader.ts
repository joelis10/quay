import { useEffect, useRef, useState } from "react";

/**
 * Whether a sticky table header is currently stuck to the top of its scroll
 * area. Place the returned ref on a zero-height marker just above the card:
 * once the marker scrolls past the top of the nearest `.content` scroller,
 * the header is stuck, so its top corners can flatten to meet the app header.
 */
export function useStuckHeader<T extends HTMLElement>() {
  const markerRef = useRef<T>(null);
  const [stuck, setStuck] = useState(false);

  useEffect(() => {
    const marker = markerRef.current;
    if (!marker || typeof IntersectionObserver === "undefined") return;
    const root = marker.closest<HTMLElement>(".content");
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry) return;
        const top = entry.rootBounds?.top ?? 0;
        setStuck(!entry.isIntersecting && entry.boundingClientRect.top < top);
      },
      { root, threshold: 0 },
    );
    observer.observe(marker);
    return () => observer.disconnect();
  }, []);

  return [markerRef, stuck] as const;
}
