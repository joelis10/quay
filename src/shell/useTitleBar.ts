import { useEffect, useState } from "react";
import { commands, events, type HeaderClick, type TitleBar } from "../bindings";

/** Title bar styles and button insets from the app, kept live. */
export function useTitleBar(): [TitleBar | null, (next: TitleBar) => void] {
  const [info, setInfo] = useState<TitleBar | null>(null);
  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | undefined;
    events.titleBar
      .listen((event) => {
        if (live) setInfo(event.payload);
      })
      .then((un) => {
        if (live) unlisten = un;
        else un();
      })
      .catch(() => {});
    commands
      .titleBar()
      .then((result) => {
        if (live && result.status === "ok") setInfo(result.data);
      })
      .catch(() => {});
    return () => {
      live = false;
      if (unlisten) {
        unlisten();
        unlisten = undefined;
      }
    };
  }, []);
  return [info, setInfo];
}

// Same rules as Tauri's drag-region script, so exactly the areas that drag
// the window take the desktop's title bar clicks.
const CLICKABLE_TAGS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "LABEL", "SUMMARY"]);
const INTERACTIVE_ROLES = new Set(["button", "link", "menuitem", "tab", "checkbox", "radio", "switch", "option"]);
const DRAG_ATTR = "data-tauri-drag-region";

function isClickable(el: HTMLElement): boolean {
  const editable = el.getAttribute("contenteditable");
  const tabindex = el.getAttribute("tabindex");
  return (
    CLICKABLE_TAGS.has(el.tagName) ||
    (editable !== null && editable !== "false") ||
    (tabindex !== null && tabindex !== "-1") ||
    INTERACTIVE_ROLES.has(el.getAttribute("role") ?? "")
  );
}

export function isDragRegion(path: EventTarget[]): boolean {
  for (const el of path) {
    if (!(el instanceof HTMLElement)) continue;
    const attr = el.getAttribute(DRAG_ATTR);
    if (isClickable(el) && attr === null) return false;
    if (attr === null) continue;
    if (attr === "false") return false;
    if (attr === "deep") return true;
    if (attr === "" || attr === "true") return el === path[0];
  }
  return false;
}

function headerClick(event: MouseEvent): HeaderClick | null {
  if (event.button === 0 && event.detail === 2) return "double";
  if (event.button === 1 && event.detail === 1) return "middle";
  if (event.button === 2 && event.detail === 1) return "secondary";
  return null;
}

/**
 * Applies the combined title bar on Linux: marks the document, reserves room
 * for the window buttons, and hands double, middle and secondary clicks on
 * drag areas to the desktop's title bar actions instead of Tauri's
 * maximise-on-double-click.
 */
export function useAppliedTitleBar(): void {
  const [info] = useTitleBar();
  const combined = info?.active === "combined";
  const left = combined ? info.insetLeft : 0;
  const right = combined ? info.insetRight : 0;

  useEffect(() => {
    if (!combined) return;
    const root = document.documentElement;
    root.dataset.titlebar = "combined";
    return () => {
      delete root.dataset.titlebar;
    };
  }, [combined]);

  useEffect(() => {
    if (!combined) return;
    const root = document.documentElement;
    root.style.setProperty("--wb-left", `${left}px`);
    root.style.setProperty("--wb-right", `${right}px`);
    return () => {
      root.style.removeProperty("--wb-left");
      root.style.removeProperty("--wb-right");
    };
  }, [combined, left, right]);

  // The window buttons need to stay readable on whichever theme is showing.
  useEffect(() => {
    if (!combined) return;
    const root = document.documentElement;
    let sent: boolean | undefined;
    const send = () => {
      const dark = root.dataset.theme === "dark";
      if (dark === sent) return;
      sent = dark;
      void commands.titleBarScheme(dark).catch(() => {});
    };
    send();
    const observer = new MutationObserver(send);
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, [combined]);

  useEffect(() => {
    if (!combined) return;
    const onMouseDown = (event: MouseEvent) => {
      const click = headerClick(event);
      if (!click || !isDragRegion(event.composedPath())) return;
      // Runs in the capture phase, before Tauri's own document listener.
      event.preventDefault();
      event.stopImmediatePropagation();
      void commands.titleBarClick(click).catch(() => {});
    };
    const onContextMenu = (event: MouseEvent) => {
      if (isDragRegion(event.composedPath())) event.preventDefault();
    };
    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("contextmenu", onContextMenu, true);
    return () => {
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("contextmenu", onContextMenu, true);
    };
  }, [combined]);
}
