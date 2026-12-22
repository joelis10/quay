import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { commands, type Platform } from "../bindings";
import { Icon } from "../ui/Icon";
import { PAGE_IN_MS, usePageLayer } from "../ui/PageTransition";
import { prefersReducedMotion } from "../ui/motion";
import { shortcutLabel } from "../ui/format";
import { Sidebar } from "./Sidebar";
import type { DashboardSidebarAction, SidebarAction, SidebarSection } from "./sidebarModel";

export type HeaderNav = {
  canBack: boolean;
  canForward: boolean;
  onBack: () => void;
  onForward: () => void;
  backLabel?: string;
  forwardLabel?: string;
};

type AppShellProps = {
  sections: SidebarSection[];
  activeId: string;
  onSelect: (id: string) => void;
  onAction: (action: SidebarAction) => void;
  onDashboardAction?: (action: DashboardSidebarAction) => void;
  onSearch?: () => void;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  showSpaceLogos?: boolean;
  tools?: ReactNode;
  nav?: HeaderNav;
  /** Changes when the page changes, so the title can fade in with it. */
  pageKey?: string;
  children?: ReactNode;
};

type HeaderContextValue = {
  slot: HTMLElement | null;
  setTint: (colour: string | null) => void;
};

/** How long the header takes to slide to a new height. */
const HEAD_RESIZE_MS = 190;
const HEAD_RESIZE_EASING = "cubic-bezier(.65, 0, .35, 1)";
/** Header rows that start below this offset slide in when the header grows. */
const HEAD_ROW_PX = 40;

const HeaderContext = createContext<HeaderContextValue | null>(null);

type PageHeaderProps = {
  tint?: string;
  children?: ReactNode;
};

export function PageHeader({ tint, children }: PageHeaderProps) {
  const ctx = useContext(HeaderContext);
  const layer = usePageLayer();
  const outgoing = layer === "outgoing";

  useLayoutEffect(() => {
    if (!ctx || outgoing) return;
    ctx.setTint(tint ?? null);
    return () => ctx.setTint(null);
  }, [ctx, tint, outgoing]);

  if (!ctx) {
    return (
      <header
        className={"apphead" + (tint ? " tinted" : "")}
        style={tint ? ({ "--c": tint } as CSSProperties) : undefined}
        data-tauri-drag-region="deep"
      >
        {children}
      </header>
    );
  }

  // The outgoing page keeps its body while it fades out, but not the shared header.
  if (outgoing) return null;
  if (!ctx.slot) return null;
  return createPortal(children, ctx.slot);
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  const editable = target.getAttribute("contenteditable");
  if (editable !== null && editable !== "false") return true;
  return target.closest('[contenteditable]:not([contenteditable="false"])') !== null;
}

function hasOpenOverlay(): boolean {
  return (
    document.querySelector(
      'dialog[open], [role="dialog"], [role="menu"], .menu.on, .ctx.on, .pop.on',
    ) !== null
  );
}

export function AppShell({
  sections,
  activeId,
  onSelect,
  onAction,
  onDashboardAction,
  onSearch,
  collapsed = false,
  onToggleCollapsed,
  showSpaceLogos = true,
  tools,
  nav,
  pageKey,
  children,
}: AppShellProps) {
  const [platform, setPlatform] = useState<Platform>("macos");
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const [tint, setTint] = useState<string | null>(null);
  const [animateSidebar, setAnimateSidebar] = useState(false);
  const slotRef = useCallback((node: HTMLDivElement | null) => setSlot(node), []);
  const headerCtx = useMemo(() => ({ slot, setTint }), [slot]);
  const headRef = useRef<HTMLElement>(null);
  // The width transition starts with the first user toggle, so a remembered
  // collapsed sidebar doesn't slide in on startup.
  const toggleSidebar = useCallback(() => {
    setAnimateSidebar(true);
    onToggleCollapsed?.();
  }, [onToggleCollapsed]);
  // Slides the header to its new height (for example between a dashboard and
  // a Space list, whose header has a second row) instead of snapping. The
  // slot is top-aligned, so its height is the content's natural height.
  useEffect(() => {
    const head = headRef.current;
    if (!slot || !head || typeof ResizeObserver === "undefined") return;
    let last = slot.getBoundingClientRect().height;
    let running: Animation | null = null;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      const next = slot.getBoundingClientRect().height;
      const from = last;
      last = next;
      if (Math.abs(next - from) < 1 || prefersReducedMotion() || typeof head.animate !== "function") {
        return;
      }
      const border = parseFloat(getComputedStyle(head).borderBottomWidth) || 0;
      // Mid-slide, carry on from where the header is now.
      const start = running ? head.getBoundingClientRect().height : from + border;
      running?.cancel();
      cancelAnimationFrame(frame);
      running = head.animate(
        [
          { height: `${start}px`, overflow: "hidden" },
          { height: `${next + border}px`, overflow: "hidden" },
        ],
        { duration: HEAD_RESIZE_MS, easing: HEAD_RESIZE_EASING },
      );
      // Growing: rows below the first slide down from behind it as it opens.
      const rows: Animation[] = [];
      const grow = next - from;
      if (grow > 0) {
        const top = slot.getBoundingClientRect().top;
        for (const row of Array.from(slot.firstElementChild?.children ?? [])) {
          if (!(row instanceof HTMLElement) || typeof row.animate !== "function") continue;
          if (row.getBoundingClientRect().top - top < HEAD_ROW_PX) continue;
          rows.push(
            row.animate(
              [
                { transform: `translateY(${-grow}px)`, opacity: 0 },
                { transform: "none", opacity: 1 },
              ],
              { duration: HEAD_RESIZE_MS, easing: HEAD_RESIZE_EASING },
            ),
          );
        }
      }
      // A new page can hold up the next frame while it renders. Hold the slide
      // at its start until the browser is free, so none of it is skipped.
      const animation = running;
      animation.pause();
      for (const row of rows) row.pause();
      frame = requestAnimationFrame(() => {
        if (running !== animation) return;
        animation.play();
        for (const row of rows) row.play();
      });
      animation.onfinish = () => {
        if (running === animation) running = null;
      };
    });
    observer.observe(slot);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      running?.cancel();
    };
  }, [slot]);
  const lastPageKey = useRef(pageKey);
  // Replays the title fade when the page changes (not on first render).
  useLayoutEffect(() => {
    if (!slot || pageKey === undefined || lastPageKey.current === pageKey) return;
    lastPageKey.current = pageKey;
    if (prefersReducedMotion()) return;
    slot.classList.remove("head-in");
    void slot.offsetWidth;
    slot.classList.add("head-in");
    const timer = setTimeout(() => slot.classList.remove("head-in"), PAGE_IN_MS);
    return () => clearTimeout(timer);
  }, [slot, pageKey]);
  const navRef = useRef(nav);
  const platformRef = useRef(platform);
  const toggleSidebarRef = useRef(toggleSidebar);

  useEffect(() => {
    navRef.current = nav;
    platformRef.current = platform;
    toggleSidebarRef.current = toggleSidebar;
  });

  useEffect(() => {
    let live = true;
    commands
      .appInfo()
      .then((r) => {
        if (live && r.status === "ok") setPlatform(r.data.platform);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey) return;
      if (event.key !== "[" && event.key !== "]" && event.key !== "\\") return;
      const modifier = platformRef.current === "macos" ? event.metaKey : event.ctrlKey;
      if (!modifier) return;
      if (isEditableTarget(event.target)) return;
      if (hasOpenOverlay()) return;
      if (event.key === "\\") {
        const toggle = toggleSidebarRef.current;
        if (!toggle) return;
        event.preventDefault();
        toggle();
        return;
      }
      const current = navRef.current;
      if (!current) return;
      if (event.key === "[") {
        if (!current.canBack) return;
        event.preventDefault();
        current.onBack();
      } else {
        if (!current.canForward) return;
        event.preventDefault();
        current.onForward();
      }
    };
    const onMouseUp = (event: MouseEvent) => {
      if (event.button !== 3 && event.button !== 4) return;
      const current = navRef.current;
      if (!current) return;
      if (hasOpenOverlay()) return;
      if (event.button === 3) {
        if (!current.canBack) return;
        event.preventDefault();
        current.onBack();
      } else {
        if (!current.canForward) return;
        event.preventDefault();
        current.onForward();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, []);

  const toggleTitle = `${collapsed ? "Expand" : "Collapse"} sidebar (${shortcutLabel(platform, "\\")})`;
  const backShortcut = shortcutLabel(platform, "[");
  const forwardShortcut = shortcutLabel(platform, "]");
  const backTitle = nav?.backLabel
    ? `Back to ${nav.backLabel} (${backShortcut})`
    : `Back (${backShortcut})`;
  const forwardTitle = nav?.forwardLabel
    ? `Forward to ${nav.forwardLabel} (${forwardShortcut})`
    : `Forward (${forwardShortcut})`;

  return (
    <div
      className={
        "app platform-" +
        platform +
        (collapsed ? " side-collapsed" : "") +
        (animateSidebar ? " side-anim" : "")
      }
    >
      <header
        ref={headRef}
        className={
          "apphead" +
          (tint ? " tinted" : "") +
          (nav || onToggleCollapsed ? " has-nav" : "") +
          (onToggleCollapsed ? " has-toggle" : "")
        }
        style={tint ? ({ "--c": tint } as CSSProperties) : undefined}
        data-tauri-drag-region="deep"
      >
        {nav || onToggleCollapsed ? (
          <div
            className={"apphead-nav" + (onToggleCollapsed ? " with-toggle" : "")}
            data-tauri-drag-region="false"
          >
            {onToggleCollapsed ? (
              <button
                type="button"
                className="btn ghost icon sm"
                aria-label={toggleTitle}
                title={toggleTitle}
                aria-expanded={!collapsed}
                aria-controls="sidebar-nav"
                data-tauri-drag-region="false"
                onClick={toggleSidebar}
              >
                <Icon name={collapsed ? "sideExpand" : "sideCollapse"} />
              </button>
            ) : null}
            {nav ? (
              <>
                <button
                  type="button"
                  className="btn ghost icon sm"
                  aria-label={backTitle}
                  title={backTitle}
                  disabled={!nav.canBack}
                  data-tauri-drag-region="false"
                  onClick={nav.onBack}
                >
                  <Icon name="left" />
                </button>
                <button
                  type="button"
                  className="btn ghost icon sm"
                  aria-label={forwardTitle}
                  title={forwardTitle}
                  disabled={!nav.canForward}
                  data-tauri-drag-region="false"
                  onClick={nav.onForward}
                >
                  <Icon name="right" />
                </button>
              </>
            ) : null}
          </div>
        ) : null}
        <div className="apphead-slot" ref={slotRef} />
        <div className="apphead-tools" data-tauri-drag-region="false">
          <div className="apphead-cluster" data-tauri-drag-region="false">
            {tools}
          </div>
        </div>
      </header>
      <HeaderContext.Provider value={headerCtx}>
        <Sidebar
          sections={sections}
          activeId={activeId}
          platform={platform}
          collapsed={collapsed}
          onToggleCollapsed={toggleSidebar}
          showSpaceLogos={showSpaceLogos}
          onSelect={onSelect}
          onAction={onAction}
          onDashboardAction={onDashboardAction}
          onSearch={onSearch ?? (() => {})}
        />
        <main className="main">{children}</main>
      </HeaderContext.Provider>
    </div>
  );
}
