import type { MouseEvent, ReactNode } from "react";
import { commands, type Platform } from "../../bindings";
import { spaceStyle } from "../../ui/colour";
import { Icon } from "../../ui/Icon";
import { SpaceLogo } from "../../ui/SpaceLogo";
import { usePlatform } from "../../ui/usePlatform";
import { useAdfEnv } from "./context";

function normalHref(href: string): string {
  try {
    return new URL(href).href;
  } catch {
    return href;
  }
}

function openExternal(href: string): void {
  void commands.openExternal(href).catch(() => {});
}

function usesModifier(event: MouseEvent, platform: Platform): boolean {
  return platform === "macos" ? event.metaKey : event.ctrlKey;
}

function openTicketTarget(
  event: MouseEvent,
  ticketKey: string,
  href: string,
  openTicket: ((key: string) => void) | undefined,
  platform: Platform,
): void {
  event.preventDefault();
  if (usesModifier(event, platform) || !openTicket) {
    openExternal(href);
    return;
  }
  openTicket(ticketKey);
}

function openInJiraOnMiddleClick(event: MouseEvent, href: string): void {
  if (event.button !== 1) return;
  event.preventDefault();
  openExternal(href);
}

type TicketCardProps = {
  ticketKey: string;
  href: string;
};

/** A compact card for a ticket on the connected Jira site. */
export function TicketCard({ ticketKey, href }: TicketCardProps) {
  const { openTicket, spaceFor } = useAdfEnv();
  const platform = usePlatform();
  const target = normalHref(href);
  const spaceKey = ticketKey.split("-")[0] ?? "";
  const summary = spaceFor?.(spaceKey);
  const colour = summary?.colour ?? summary?.space.colour ?? null;
  const spaceName = summary?.space.name?.trim() || spaceKey;
  const known = Boolean(summary && colour);
  const letter = (summary ? spaceName : spaceKey).slice(0, 1).toUpperCase() || "?";
  const title = known ? `${spaceName} · ${ticketKey}` : `${spaceKey} · ${ticketKey}`;

  return (
    <button
      type="button"
      className={known ? "adf-ticket known" : "adf-ticket"}
      style={known && colour ? spaceStyle(colour) : undefined}
      aria-label={`Open ${ticketKey}`}
      title={title}
      onClick={(event) => openTicketTarget(event, ticketKey, target, openTicket, platform)}
      onAuxClick={(event) => openInJiraOnMiddleClick(event, target)}
    >
      <SpaceLogo
        className={known ? "adf-ticket-tile" : "adf-ticket-tile neutral"}
        spaceKey={known ? spaceKey : null}
        fallback={letter}
      />
      <span className="adf-ticket-key">{ticketKey}</span>
      <Icon name="out" />
    </button>
  );
}

type TicketLinkProps = {
  ticketKey: string;
  href: string;
  children?: ReactNode;
};

/** A custom-text link that opens its ticket inside Quay. */
export function TicketLink({ ticketKey, href, children }: TicketLinkProps) {
  const { openTicket } = useAdfEnv();
  const platform = usePlatform();
  const target = normalHref(href);
  return (
    <a
      href={target}
      className="adf-ticket-link"
      title={`Open ${ticketKey}`}
      onClick={(event) => openTicketTarget(event, ticketKey, target, openTicket, platform)}
      onAuxClick={(event) => openInJiraOnMiddleClick(event, target)}
    >
      {children ?? target}
    </a>
  );
}
