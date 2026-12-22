import { Fragment, type MouseEvent, type ReactNode } from "react";
import { commands } from "../../bindings";
import { formatUtcDate } from "../format";
import { useAdfEnv, type AdfEnv } from "./context";
import { emojiFor } from "./emoji";
import { TicketCard, TicketLink } from "./TicketCard";
import { ticketKeyFromUrl } from "./ticketKey";
import { MediaNode } from "./Media";
import { AdfCode } from "./CodeBlock";

export const MAX_ADF_DEPTH = 64;
export const MAX_ADF_NODES = 20_000;

type AdfNode = {
  type?: unknown;
  text?: unknown;
  attrs?: Record<string, unknown>;
  marks?: unknown;
  content?: unknown;
};

type RenderContext = { nodes: number; truncated: boolean; env: AdfEnv; at?: number };

type AdfProps = { json: string | null | undefined; at?: number };

function isNode(value: unknown): value is AdfNode {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function childrenOf(node: AdfNode): unknown[] {
  return Array.isArray(node.content) ? node.content : [];
}

function attrsOf(node: AdfNode): Record<string, unknown> {
  return node.attrs && typeof node.attrs === "object" && !Array.isArray(node.attrs)
    ? node.attrs
    : {};
}

function textValue(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

/** ADF codeBlock content is text nodes only; null means keep the generic renderer. */
function codeBlockText(node: AdfNode): string | null {
  let out = "";
  for (const child of childrenOf(node)) {
    if (!isNode(child)) return null;
    const type = textValue(child.type);
    if (type === "text") out += textValue(child.text);
    else if (type === "hardBreak") out += "\n";
    else return null;
  }
  return out;
}

function openLink(event: MouseEvent<HTMLAnchorElement>, href: string): void {
  event.preventDefault();
  void commands.openExternal(href).catch(() => {});
}

/** Only http(s) links become links; anything else renders as plain text. */
export function safeHref(href: string): string | null {
  try {
    const url = new URL(href);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function ExternalLink({ href: raw, children }: { href: string; children?: ReactNode }) {
  const href = safeHref(raw);
  if (href === null) return <span className="adf-link-text">{children ?? raw}</span>;
  return (
    <a
      href={href}
      onClick={(event) => openLink(event, href)}
      onAuxClick={(event) => event.preventDefault()}
    >
      {children ?? href}
    </a>
  );
}

function renderChildren(nodes: unknown[], depth: number, ctx: RenderContext): ReactNode[] {
  const out: ReactNode[] = [];
  for (let index = 0; index < nodes.length; index += 1) {
    if (ctx.truncated) break;
    out.push(<Fragment key={index}>{renderNode(nodes[index], depth, ctx)}</Fragment>);
  }
  return out;
}

function isCardLabel(text: string, href: string, ticketKey: string): boolean {
  if (!text) return false;
  if (text.toUpperCase() === ticketKey) return true;
  const trimmed = href.trim();
  if (text === trimmed) return true;
  try {
    return text === new URL(trimmed).href;
  } catch {
    return false;
  }
}

function applyMark(node: AdfNode, inner: ReactNode, ctx: RenderContext): ReactNode {
  const marks = Array.isArray(node.marks) ? node.marks : [];
  let out = inner;
  for (const raw of marks) {
    if (!isNode(raw)) continue;
    const type = textValue(raw.type);
    const attrs = attrsOf(raw);
    switch (type) {
      case "strong":
        out = <strong>{out}</strong>;
        break;
      case "em":
        out = <em>{out}</em>;
        break;
      case "underline":
        out = <u>{out}</u>;
        break;
      case "strike":
        out = <s>{out}</s>;
        break;
      case "code":
        out = <code className="adf-inline-code">{out}</code>;
        break;
      case "link": {
        const href = textValue(attrs.href);
        const ticketKey = href ? ticketKeyFromUrl(href, ctx.env.siteOrigin) : null;
        if (href && ticketKey) {
          const text = textValue(node.text).trim();
          out = isCardLabel(text, href, ticketKey) ? (
            <TicketCard ticketKey={ticketKey} href={href} />
          ) : (
            <TicketLink ticketKey={ticketKey} href={href}>
              {out}
            </TicketLink>
          );
        } else if (href) {
          out = <ExternalLink href={href}>{out}</ExternalLink>;
        }
        break;
      }
      case "subsup": {
        const kind = textValue(attrs.type);
        out = kind === "sup" ? <sup>{out}</sup> : <sub>{out}</sub>;
        break;
      }
      default:
        // textColor and unknown marks leave formatting alone.
        break;
    }
  }
  return out;
}

function renderNode(raw: unknown, depth: number, ctx: RenderContext): ReactNode {
  if (!isNode(raw)) return null;
  if (depth > MAX_ADF_DEPTH) {
    ctx.truncated = true;
    return null;
  }
  if (ctx.nodes >= MAX_ADF_NODES) {
    ctx.truncated = true;
    return null;
  }
  ctx.nodes += 1;

  const node = raw;
  const type = textValue(node.type);
  const attrs = attrsOf(node);

  const nested = (childDepth = depth + 1): ReactNode[] =>
    renderChildren(childrenOf(node), childDepth, ctx);

  switch (type) {
    case "doc":
      return <Fragment>{nested()}</Fragment>;
    case "paragraph":
      return <p>{nested()}</p>;
    case "text":
      return <>{applyMark(node, textValue(node.text), ctx)}</>;
    case "hardBreak":
      return <br />;
    case "heading": {
      const rawLevel = typeof attrs.level === "number" ? attrs.level : Number(attrs.level);
      const level = Number.isFinite(rawLevel) ? Math.min(6, Math.max(1, Math.trunc(rawLevel))) : 1;
      return <p className={`adf-h adf-h${level}`}>{nested()}</p>;
    }
    case "bulletList":
      return <ul className="adf-list">{nested()}</ul>;
    case "orderedList":
      return <ol className="adf-list">{nested()}</ol>;
    case "listItem":
      return <li>{nested()}</li>;
    case "codeBlock": {
      const fallback = nested();
      const code = codeBlockText(node);
      const language = textValue(attrs.language) || null;
      return (
        <pre className="adf-scroll adf-code">
          <code>
            {code === null ? fallback : <AdfCode code={code} language={language} fallback={fallback} />}
          </code>
        </pre>
      );
    }
    case "blockquote":
      return <blockquote className="adf-quote">{nested()}</blockquote>;
    case "rule":
      return <hr className="adf-rule" />;
    case "panel": {
      const panelType = textValue(attrs.panelType);
      return (
        <div className="adf-panel">
          {panelType ? <span className="adf-panel-type">{panelType}</span> : null}
          {nested()}
        </div>
      );
    }
    case "table":
      return (
        <div className="adf-scroll adf-table-wrap">
          <table className="adf-table">
            <tbody>{nested()}</tbody>
          </table>
        </div>
      );
    case "tableRow":
      return <tr>{nested()}</tr>;
    case "tableHeader":
      return <th>{nested()}</th>;
    case "tableCell":
      return <td>{nested()}</td>;
    case "mention": {
      const rawName = textValue(attrs.text) || textValue(attrs.displayName) || textValue(attrs.id);
      const name = rawName ? (rawName.startsWith("@") ? rawName : `@${rawName}`) : "@";
      return <span className="adf-mention">{name}</span>;
    }
    case "emoji": {
      const emoji = emojiFor(attrs);
      return emoji.char ? (
        <span className="adf-emoji" role="img" aria-label={emoji.label} title={emoji.label}>
          {emoji.char}
        </span>
      ) : (
        // A site's own uploaded emoji: only an image exists, which needs a signed-in fetch.
        <span className="adf-emoji named" title={emoji.label}>
          {emoji.label}
        </span>
      );
    }
    case "date": {
      const timestamp = Number(attrs.timestamp);
      if (!Number.isFinite(timestamp)) return null;
      const date = new Date(timestamp);
      if (Number.isNaN(date.getTime())) return null;
      return (
        <time className="adf-date" dateTime={date.toISOString()}>
          {formatUtcDate(timestamp)}
        </time>
      );
    }
    case "status": {
      const colour = textValue(attrs.colour);
      const label = textValue(attrs.text) || colour;
      return (
        <span className="tag adf-status" data-colour={colour || undefined}>
          {label}
        </span>
      );
    }
    case "inlineCard": {
      const href = textValue(attrs.url);
      if (!href) return null;
      const ticketKey = ticketKeyFromUrl(href, ctx.env.siteOrigin);
      return ticketKey ? <TicketCard ticketKey={ticketKey} href={href} /> : <ExternalLink href={href} />;
    }
    case "blockCard": {
      const href = textValue(attrs.url);
      if (!href) return null;
      const ticketKey = ticketKeyFromUrl(href, ctx.env.siteOrigin);
      return (
        // A span styled as a block: Jira sometimes nests block cards in paragraphs.
        <span className="adf-blockcard">
          {ticketKey ? <TicketCard ticketKey={ticketKey} href={href} /> : <ExternalLink href={href} />}
        </span>
      );
    }
    case "mediaSingle":
    case "mediaGroup":
    case "media":
      return <MediaNode node={node} at={ctx.at} />;
    case "expand": {
      const title = textValue(attrs.title);
      return (
        <details className="adf-expand">
          {title ? <summary>{title}</summary> : null}
          {nested()}
        </details>
      );
    }
    default: {
      const children = childrenOf(node);
      if (children.length > 0) return <Fragment>{nested()}</Fragment>;
      if (typeof node.text === "string") return <>{node.text}</>;
      return null;
    }
  }
}

export function Adf({ json, at }: AdfProps) {
  const env = useAdfEnv();
  if (json == null || json === "") return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return <div className="adf adf-raw">{json}</div>;
  }
  if (!isNode(parsed)) {
    return <div className="adf adf-raw">{json}</div>;
  }

  const ctx: RenderContext = { nodes: 0, truncated: false, env, at };
  const content = renderNode(parsed, 0, ctx);
  return (
    <div className="adf">
      {content}
      {ctx.truncated ? <p className="adf-truncated">Content truncated</p> : null}
    </div>
  );
}
