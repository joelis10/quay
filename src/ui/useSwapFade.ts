import { useEffect, useState } from "react";
import { prefersReducedMotion } from "./motion";

/** How long the old content takes to fade out, then the new one to fade in. */
export const SWAP_OUT_MS = 120;
export const SWAP_IN_MS = 180;

export type SwapPhase = "" | "out" | "in";

type SwapState<T> = {
  signature: string;
  /** The value when the signature last changed. */
  value: T;
  /** What was on screen before the change; shown while it fades out. */
  previous: T;
  phase: SwapPhase;
};

/**
 * Cross-fades a piece of a row when its content changes (a new status after a
 * quick action, say): the old content fades out, then the new one fades in.
 * `signature` decides what counts as a change. The first render never
 * animates, and reduced motion swaps at once.
 *
 * Put `swapClass(phase)` on the element whose children should fade.
 */
export function useSwapFade<T>(value: T, signature: string): { shown: T; phase: SwapPhase } {
  const [state, setState] = useState<SwapState<T>>(() => ({
    signature,
    value,
    previous: value,
    phase: "",
  }));

  let current = state;
  if (signature !== state.signature) {
    // Adjusting state during render (React's pattern for derived state).
    const onScreen = state.phase === "out" ? state.previous : state.value;
    current = {
      signature,
      value,
      previous: onScreen,
      phase: prefersReducedMotion() ? "" : "out",
    };
    setState(current);
  }

  const phase = current.phase;
  useEffect(() => {
    if (phase === "") return;
    const timer = setTimeout(
      () => setState((previous) => ({ ...previous, phase: previous.phase === "out" ? "in" : "" })),
      phase === "out" ? SWAP_OUT_MS : SWAP_IN_MS,
    );
    return () => clearTimeout(timer);
  }, [phase, current.signature]);

  return { shown: phase === "out" ? current.previous : value, phase };
}

/** Class for the element whose children fade. */
export function swapClass(phase: SwapPhase): string {
  return phase === "" ? "" : ` swap-${phase}`;
}
