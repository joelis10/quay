import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { FloatingPanel } from "./FloatingPanel";
import { PotsOverlay } from "./PotsOverlay";
import { ActionNoticeDialog, type ActionNotice } from "./ActionNoticeDialog";
import { spaceStyle } from "../ui/colour";

/** What the pots overlay needs to know about a ticket being carried. */
export type PotTicket = {
  key: string;
  summary: string;
  spaceKey: string;
  spaceName?: string;
  colour?: string;
};

export type PotRowProps = {
  draggable: true;
  onDragStart: (event: ReactDragEvent<HTMLElement>) => void;
  onDragEnd: () => void;
  onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
};

type PotDragContextValue = {
  draggingKey: string | null;
  startDrag: (ticket: PotTicket) => void;
  endDrag: () => void;
  openMenu: (
    ticket: PotTicket,
    anchor: HTMLElement,
    at?: { x: number; y: number },
  ) => void;
  openKeyboard: (ticket: PotTicket, anchor: HTMLElement | null) => void;
};

const PotDragContext = createContext<PotDragContextValue | null>(null);

/** Where the pointer sits on the drag chip. */
const CHIP_GRAB = { x: 14, y: 16 };

/**
 * Drags a compact chip (key and summary) instead of a snapshot of the whole
 * row. WebKit only snapshots elements that are rendered, so the chip is
 * placed under the pointer for the moment the drag image is taken, then
 * removed.
 */
function showDragChip(
  transfer: DataTransfer,
  ticket: PotTicket,
  x: number,
  y: number,
) {
  if (typeof transfer.setDragImage !== "function") return;
  const chip = document.createElement("div");
  chip.className = "drag-chip";
  chip.setAttribute("aria-hidden", "true");
  chip.style.left = `${x - CHIP_GRAB.x}px`;
  chip.style.top = `${y - CHIP_GRAB.y}px`;
  if (ticket.colour) {
    const vars = spaceStyle(ticket.colour) as Record<string, string>;
    for (const [name, value] of Object.entries(vars)) {
      if (value !== undefined) chip.style.setProperty(name, value);
    }
  }
  const key = document.createElement("span");
  key.className = "key";
  key.textContent = ticket.key;
  const summary = document.createElement("span");
  summary.className = "drag-chip-t";
  summary.textContent = ticket.summary;
  chip.append(key, summary);
  document.body.appendChild(chip);
  transfer.setDragImage(chip, CHIP_GRAB.x, CHIP_GRAB.y);
  setTimeout(() => chip.remove(), 0);
}

export type PotDragResult = {
  /** Spread onto the ticket row element: drag, context menu and keyboard menu key. */
  rowProps: PotRowProps;
  isDragging: boolean;
  /** Opens the pots overlay in keyboard mode directly. */
  openPots: () => void;
};

/**
 * Makes a ticket row a pot drag source and adds the row context menu item
 * "Move to pot" (right-click, the Menu key or Shift+F10). Spread `rowProps`
 * onto the row and mount `<PotsHost>` once in the shell or view.
 */
export function usePotDrag(ticket: PotTicket): PotDragResult {
  const ctx = useContext(PotDragContext);
  const isDragging = ctx?.draggingKey === ticket.key;
  const openPots = () => {
    ctx?.openKeyboard(ticket, null);
  };
  return {
    isDragging,
    openPots,
    rowProps: {
      draggable: true,
      onDragStart: (event) => {
        if (!ctx) return;
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", ticket.key);
          showDragChip(
            event.dataTransfer,
            ticket,
            event.clientX,
            event.clientY,
          );
        }
        ctx.startDrag(ticket);
      },
      onDragEnd: () => {
        ctx?.endDrag();
      },
      onContextMenu: (event) => {
        if (!ctx) return;
        event.preventDefault();
        // A right-click opens the menu at the pointer.
        ctx.openMenu(ticket, event.currentTarget, {
          x: event.clientX,
          y: event.clientY,
        });
      },
      onKeyDown: (event) => {
        if (!ctx) return;
        const menuKey =
          event.key === "ContextMenu" ||
          (event.shiftKey && event.key === "F10");
        if (!menuKey) return;
        event.preventDefault();
        event.stopPropagation();
        ctx.openMenu(ticket, event.currentTarget);
      },
    },
  };
}

type PotSession = {
  ticket: PotTicket;
  mode: "drag" | "keyboard";
};

export type PotsHostProps = {
  children?: ReactNode;
  onOpenSettings?: (section: "actions" | "pots") => void;
};

/**
 * Mount once (shell or view). It owns the pots overlay, the row context menu
 * and the drag state so any list can add pots with `usePotDrag`.
 */
export function PotsHost({ children, onOpenSettings }: PotsHostProps) {
  const [session, setSession] = useState<PotSession | null>(null);
  const [menu, setMenu] = useState<{
    ticket: PotTicket;
    anchor: HTMLElement;
    at: { x: number; y: number } | null;
  } | null>(null);
  const [notice, setNotice] = useState<ActionNotice | null>(null);
  const dropHandled = useRef(false);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelOpen = () => {
    if (openTimer.current !== null) {
      clearTimeout(openTimer.current);
      openTimer.current = null;
    }
  };

  useEffect(() => cancelOpen, []);

  const startDrag = (ticket: PotTicket) => {
    dropHandled.current = false;
    setMenu(null);
    // Covering the page while dragstart runs makes WebKit cancel the drag at
    // once, so the overlay opens just after the drag has begun.
    cancelOpen();
    openTimer.current = setTimeout(() => {
      openTimer.current = null;
      setSession({ ticket, mode: "drag" });
    }, 0);
  };

  const endDrag = () => {
    cancelOpen();
    if (dropHandled.current) {
      dropHandled.current = false;
      return;
    }
    setSession((current) => (current?.mode === "drag" ? null : current));
  };

  const openMenu = (
    ticket: PotTicket,
    anchor: HTMLElement,
    at?: { x: number; y: number },
  ) => {
    setMenu({ ticket, anchor, at: at ?? null });
  };

  const openKeyboard = (ticket: PotTicket, anchor: HTMLElement | null) => {
    setMenu(null);
    if (anchor) anchor.focus();
    setSession({ ticket, mode: "keyboard" });
  };

  const closeSession = () => {
    setSession(null);
  };

  const value: PotDragContextValue = {
    draggingKey: session?.mode === "drag" ? session.ticket.key : null,
    startDrag,
    endDrag,
    openMenu,
    openKeyboard,
  };

  return (
    <PotDragContext.Provider value={value}>
      {children}
      {menu ? (
        <FloatingPanel
          anchor={menu.anchor}
          at={menu.at}
          label="Ticket actions"
          onClose={() => setMenu(null)}
          className="row-menu-pop"
        >
          <button
            type="button"
            className="row-menu-item"
            autoFocus
            onClick={() => {
              const ticket = menu.ticket;
              const anchor = menu.anchor;
              setMenu(null);
              openKeyboard(ticket, anchor);
            }}
          >
            Move to pot
          </button>
        </FloatingPanel>
      ) : null}
      {session ? (
        <PotsOverlay
          key={session.ticket.key}
          ticket={session.ticket}
          mode={session.mode}
          onClose={closeSession}
          onDropHandled={() => {
            dropHandled.current = true;
          }}
          onNotice={setNotice}
          onOpenSettings={onOpenSettings}
        />
      ) : null}
      {notice ? (
        <ActionNoticeDialog notice={notice} onClose={() => setNotice(null)} />
      ) : null}
    </PotDragContext.Provider>
  );
}
