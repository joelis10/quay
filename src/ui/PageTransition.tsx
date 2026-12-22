import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { prefersReducedMotion } from "./motion";

/** How long the old page takes to fade out. */
export const PAGE_OUT_MS = 140;
/** How long the new page takes to fade in and settle. */
export const PAGE_IN_MS = 330;

export type PageLayer = "live" | "outgoing";

const PageLayerContext = createContext<PageLayer>("live");

/** Lets a part of the page (such as a portalled header) know it is fading out. */
export function usePageLayer(): PageLayer {
  return useContext(PageLayerContext);
}

type PageState = {
  key: string;
  /** The latest element rendered for `key`, kept so it can fade out intact. */
  node: ReactNode;
  /** The page that is fading out; only one, never a queue. */
  outgoing: { key: string; node: ReactNode } | null;
  /** "in" while the current page is still playing its entrance. */
  phase: "" | "in";
};

type PageTransitionProps = {
  pageKey: string;
  children: ReactNode;
};

/**
 * Fades between pages in the main content area. The new page mounts at once
 * (so it loads and accepts input immediately); the previous one stays on top
 * for a short fade-out, inert and ignoring the pointer. Navigating again
 * mid-fade replaces the outgoing page instead of stacking animations.
 */
export function PageTransition({ pageKey, children }: PageTransitionProps) {
  const [state, setState] = useState<PageState>(() => ({
    key: pageKey,
    node: children,
    outgoing: null,
    phase: "",
  }));

  let current = state;
  if (pageKey !== state.key) {
    const animate = !prefersReducedMotion();
    // Only fade the old page out once the previous one has settled; during
    // rapid navigation the intermediate page is dropped rather than stacked.
    const settled = state.phase === "";
    current = {
      key: pageKey,
      node: children,
      outgoing: animate && settled ? { key: state.key, node: state.node } : null,
      phase: animate ? "in" : "",
    };
    setState(current);
  } else if (state.node !== children) {
    // Remember the latest element so it is the one that fades out later.
    current = { ...state, node: children };
    setState(current);
  }

  const phase = current.phase;
  const key = current.key;
  useEffect(() => {
    if (phase !== "in") return;
    const timer = setTimeout(() => {
      setState((previous) => (previous.key === key ? { ...previous, phase: "" } : previous));
    }, PAGE_IN_MS);
    return () => clearTimeout(timer);
  }, [phase, key]);

  const outgoing = current.outgoing;
  useEffect(() => {
    if (!outgoing) return;
    const timer = setTimeout(() => {
      setState((previous) =>
        previous.key === key && previous.outgoing !== null
          ? { ...previous, outgoing: null }
          : previous,
      );
    }, PAGE_OUT_MS);
    return () => clearTimeout(timer);
  }, [outgoing, key]);

  const layers = [];
  if (outgoing !== null) {
    layers.push(
      <div key={outgoing.key} className="page page-out" inert aria-hidden="true">
        <PageLayerContext.Provider value="outgoing">{outgoing.node}</PageLayerContext.Provider>
      </div>,
    );
  }
  layers.push(
    <div key={key} className={"page" + (phase === "in" ? " page-in" : "")}>
      <PageLayerContext.Provider value="live">{children}</PageLayerContext.Provider>
    </div>,
  );

  return <div className="page-stage">{layers}</div>;
}
