import {
  useEffect,
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";

type MenuProps = {
  open: boolean;
  onClose: () => void;
  triggerRef: RefObject<HTMLElement | null>;
  label: string;
  className?: string;
  children: ReactNode;
};

const ITEM_SELECTOR = '[role="menuitem"], [role="menuitemcheckbox"]';

function itemsIn(menu: HTMLElement | null): HTMLElement[] {
  if (!menu) return [];
  // Items hidden by CSS (for example container queries) are skipped.
  return Array.from(
    menu.querySelectorAll<HTMLElement>(
      '[role="menuitem"]:not([disabled]), [role="menuitemcheckbox"]:not([disabled])',
    ),
  ).filter((item) => getComputedStyle(item).display !== "none");
}

export function Menu({
  open,
  onClose,
  triggerRef,
  label,
  className,
  children,
}: MenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    if (!menu) return;
    const auto = menu.querySelector<HTMLElement>("[data-autofocus]");
    if (auto) {
      auto.focus();
      return;
    }
    itemsIn(menu)[0]?.focus();
  }, [open]);

  // An item can become disabled while focused (a preset found blocked after
  // the menu opened), which drops focus to the page. Keep it in the menu.
  useEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    if (!menu) return;
    const active = document.activeElement;
    if (active === null || active === document.body) itemsIn(menu)[0]?.focus();
  });

  // Escape closes the menu even when focus has left it.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const active = document.activeElement;
      if (
        active &&
        active !== document.body &&
        !menuRef.current?.contains(active)
      )
        return;
      event.preventDefault();
      onCloseRef.current();
      triggerRef.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, triggerRef]);

  useLayoutEffect(() => {
    if (!open) return;
    const onOutside = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      onCloseRef.current();
    };
    // Capture phase: the window's drag region stops mousedown on the title bar.
    document.addEventListener("mousedown", onOutside, true);
    document.addEventListener("click", onOutside);
    return () => {
      document.removeEventListener("mousedown", onOutside, true);
      document.removeEventListener("click", onOutside);
    };
  }, [open, triggerRef]);

  if (!open) return null;

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
      triggerRef.current?.focus();
      return;
    }
    if (
      event.key === "ArrowDown" ||
      event.key === "ArrowUp" ||
      event.key === "Home" ||
      event.key === "End"
    ) {
      const items = itemsIn(menuRef.current);
      if (items.length === 0) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const targetItem =
        target?.closest<HTMLElement>(ITEM_SELECTOR) ?? null;
      const active =
        targetItem ??
        (document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null);
      const index = active ? items.indexOf(active) : -1;
      let next: HTMLElement | undefined;
      if (event.key === "ArrowDown") {
        next = index < 0 ? items[0] : items[(index + 1) % items.length];
      } else if (event.key === "ArrowUp") {
        next = index <= 0 ? items[items.length - 1] : items[index - 1];
      } else if (event.key === "Home") {
        next = items[0];
      } else {
        next = items[items.length - 1];
      }
      event.preventDefault();
      next?.focus();
      return;
    }
    if (event.key === "Enter") {
      const target = event.target instanceof HTMLElement ? event.target : null;
      const active = document.activeElement;
      const focusedItem =
        active instanceof HTMLElement && active.matches(ITEM_SELECTOR)
          ? active
          : null;
      const item =
        target?.closest<HTMLElement>(ITEM_SELECTOR) ?? focusedItem;
      if (item && !item.hasAttribute("disabled")) {
        event.preventDefault();
        item.click();
      }
    }
  };

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={label}
      className={`menu on ta-menu${className ? ` ${className}` : ""}`}
      onKeyDown={onKeyDown}
    >
      {children}
    </div>
  );
}
