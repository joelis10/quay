import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { convertFileSrc } from "@tauri-apps/api/core";
import { commands } from "../../bindings";
import { useAdfEnv, type AdfAttachment, type AdfEnv } from "./context";

/** A URL for an attachment's bytes, served by the app's quay-media protocol. */
export function mediaUrl(id: string): string {
  return convertFileSrc(`attachment/${id}`, "quay-media");
}

type AdfNode = {
  type?: unknown;
  attrs?: Record<string, unknown>;
  content?: unknown;
};

function isNode(value: unknown): value is AdfNode {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function attrsOf(node: AdfNode): Record<string, unknown> {
  return node.attrs && typeof node.attrs === "object" && !Array.isArray(node.attrs)
    ? node.attrs
    : {};
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

function positiveNumber(value: unknown): number | undefined {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function mediaName(attrs: Record<string, unknown>): string {
  return textOf(attrs.alt) || textOf(attrs.fileName) || textOf(attrs.name);
}

/** Case-insensitive, exact match first; ties go to the attachment created
 * closest to the content's time. */
export function matchAttachment(
  attachments: readonly AdfAttachment[],
  name: string,
  at?: number,
): AdfAttachment | undefined {
  if (!name) return undefined;
  const exact = attachments.filter((attachment) => attachment.filename === name);
  const candidates =
    exact.length > 0
      ? exact
      : attachments.filter(
          (attachment) => attachment.filename.toLowerCase() === name.toLowerCase(),
        );
  if (candidates.length === 0) return undefined;
  let best = candidates[0];
  if (best === undefined) return undefined;
  if (at === undefined) return best;
  for (const candidate of candidates.slice(1)) {
    if (Math.abs(candidate.created - at) < Math.abs(best.created - at)) best = candidate;
  }
  return best;
}

function isImageAttachment(attachment: AdfAttachment): boolean {
  const mime = attachment.mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return mime.startsWith("image/") && mime !== "image/svg+xml";
}

function safeHttpsUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** Human-readable file size, e.g. "84 KB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${units[index] ?? "KB"}`;
}

function downloadAttachment(env: AdfEnv, attachment: AdfAttachment): (() => void) | undefined {
  const origin = env.siteOrigin?.replace(/\/+$/, "");
  if (!origin) return undefined;
  return () => {
    void commands
      .openExternal(`${origin}/rest/api/3/attachment/content/${attachment.id}`)
      .catch(() => {});
  };
}

function FileIcon() {
  return (
    <svg
      className="adf-file-icon"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6.5 3.5h7l4.5 4.5v12.5h-11.5z" />
      <path d="M13.5 3.5v4.5h4.5" />
    </svg>
  );
}

function FileChip({
  label,
  size,
  note,
  onOpen,
}: {
  label: string;
  size?: number;
  note?: string;
  onOpen?: () => void;
}) {
  const body = (
    <>
      <FileIcon />
      <span className="adf-file-name">{label}</span>
      {size !== undefined ? <span className="adf-file-size">{formatBytes(size)}</span> : null}
      {note ? <span className="adf-file-note">{note}</span> : null}
    </>
  );
  const title = note ? `${label} (${note})` : label;
  if (onOpen) {
    return (
      <button type="button" className="adf-attachment adf-file" title={title} onClick={onOpen}>
        {body}
      </button>
    );
  }
  return (
    <span className="adf-attachment adf-file" title={title}>
      {body}
    </span>
  );
}

const GROW_MS = 220;

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * An image in content. While it loads (or while the ticket's attachments are
 * still being fetched, `src` null) a frame holds its place: at its exact size
 * when the content gives the dimensions, otherwise at a default size that
 * then grows to the image's real size once it has loaded.
 */
function MediaImage({
  src,
  alt,
  width,
  height,
  widthPct,
  thumb,
  fallback,
}: {
  src: string | null;
  alt: string;
  width?: number;
  height?: number;
  widthPct?: number;
  thumb?: boolean;
  fallback: ReactNode;
}) {
  const [status, setStatus] = useState<"loading" | "loaded" | "error">("loading");
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const frameRef = useRef<HTMLSpanElement>(null);
  // The placeholder's size just before the image replaced it.
  const grownFrom = useRef<{ width: number; height: number } | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    closeRef.current?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  useEffect(() => {
    if (wasOpen.current && !open) triggerRef.current?.focus();
    wasOpen.current = open;
  }, [open]);

  // Grow from the placeholder's size to the loaded image's size.
  useLayoutEffect(() => {
    const from = grownFrom.current;
    grownFrom.current = null;
    const trigger = triggerRef.current;
    const frame = frameRef.current;
    if (status !== "loaded" || !from || !trigger || !frame || prefersReducedMotion()) return;
    const to = frame.getBoundingClientRect();
    if (Math.abs(to.width - from.width) < 2 && Math.abs(to.height - from.height) < 2) return;
    trigger.style.width = `${from.width}px`;
    frame.style.height = `${from.height}px`;
    void frame.offsetHeight;
    const easing = "cubic-bezier(.2, 0, 0, 1)";
    trigger.style.transition = `width ${GROW_MS}ms ${easing}`;
    frame.style.transition = `height ${GROW_MS}ms ${easing}`;
    trigger.style.width = `${to.width}px`;
    frame.style.height = `${to.height}px`;
    const done = window.setTimeout(() => {
      trigger.style.removeProperty("width");
      trigger.style.removeProperty("transition");
      frame.style.removeProperty("height");
      frame.style.removeProperty("transition");
    }, GROW_MS + 30);
    return () => window.clearTimeout(done);
  }, [status]);

  if (status === "error") return <>{fallback}</>;

  const ratio = width && height ? `${width} / ${height}` : undefined;
  const frameStyle: CSSProperties = {};
  if (thumb) {
    frameStyle.aspectRatio = ratio ?? "4 / 3";
  } else if (ratio) {
    frameStyle.aspectRatio = ratio;
  }

  let triggerWidth: string;
  let triggerMaxWidth = "100%";
  if (thumb) {
    triggerWidth = "100%";
    triggerMaxWidth = "min(180px, 100%)";
  } else if (widthPct !== undefined) {
    triggerWidth = `${Math.min(100, Math.max(10, widthPct))}%`;
    triggerMaxWidth = width !== undefined ? `min(${width}px, 100%)` : "100%";
  } else if (width !== undefined) {
    triggerWidth = "100%";
    triggerMaxWidth = `min(${width}px, 100%)`;
  } else if (status === "loaded") {
    triggerWidth = "fit-content";
  } else {
    // Nothing says how big it is yet: hold a modest frame, then grow.
    triggerWidth = "min(320px, 100%)";
  }
  const triggerStyle: CSSProperties = { width: triggerWidth, maxWidth: triggerMaxWidth };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={"adf-img-trigger" + (thumb ? " thumb" : "")}
        style={triggerStyle}
        aria-label={src === null ? `Loading ${alt}` : `View ${alt} full size`}
        disabled={status !== "loaded"}
        onClick={() => setOpen(true)}
      >
        <span
          ref={frameRef}
          className={
            "adf-img-frame" +
            (thumb ? " thumb" : "") +
            (ratio ? " has-ratio" : "") +
            (status === "loaded" ? " ready" : " loading")
          }
          style={frameStyle}
        >
          {status !== "loaded" ? (
            <span className="adf-img-placeholder tk-o" aria-hidden="true" />
          ) : null}
          {src !== null ? (
            <img
              className="adf-img"
              src={src}
              alt={alt}
              loading="lazy"
              draggable={false}
              onLoad={() => {
                if (!ratio && !thumb && frameRef.current) {
                  const rect = frameRef.current.getBoundingClientRect();
                  grownFrom.current = { width: rect.width, height: rect.height };
                }
                setStatus("loaded");
              }}
              onError={() => setStatus("error")}
            />
          ) : null}
        </span>
      </button>
      {open && src !== null
        ? createPortal(
            <div
              className="adf-lightbox"
              role="dialog"
              aria-modal="true"
              aria-label={alt}
              onClick={() => setOpen(false)}
            >
              <button
                ref={closeRef}
                type="button"
                className="adf-lightbox-close"
                aria-label="Close image"
                onClick={(event) => {
                  event.stopPropagation();
                  setOpen(false);
                }}
              >
                Close
              </button>
              <img className="adf-lightbox-img" src={src} alt={alt} />
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

function MediaItem({
  attrs,
  at,
  env,
  thumb,
  widthPct,
}: {
  attrs: Record<string, unknown>;
  at?: number;
  env: AdfEnv;
  thumb: boolean;
  widthPct?: number;
}) {
  const kind = textOf(attrs.type);
  const name = mediaName(attrs);
  const width = positiveNumber(attrs.width);
  const height = positiveNumber(attrs.height);

  if (kind === "external") {
    const raw = textOf(attrs.url);
    const href = safeHttpsUrl(raw);
    if (!href) return <FileChip label={name || raw || "Attachment"} />;
    const label = name || "Image";
    return (
      <MediaImage
        src={href}
        alt={label}
        width={width}
        height={height}
        widthPct={widthPct}
        thumb={thumb}
        fallback={<FileChip label={label} note="Image unavailable" />}
      />
    );
  }

  const attachment = matchAttachment(env.attachments ?? [], name, at);
  if (!attachment && env.attachmentsPending) {
    // Attachments arrive with the full ticket fetch; hold the image's place.
    return (
      <MediaImage
        src={null}
        alt={name || "Attachment"}
        width={width}
        height={height}
        widthPct={widthPct}
        thumb={thumb}
        fallback={<FileChip label={name || "Attachment"} />}
      />
    );
  }
  if (!attachment) return <FileChip label={name || "Attachment"} />;

  if (isImageAttachment(attachment)) {
    const open = downloadAttachment(env, attachment);
    return (
      <MediaImage
        src={mediaUrl(attachment.id)}
        alt={attachment.filename}
        width={width}
        height={height}
        widthPct={widthPct}
        thumb={thumb}
        fallback={
          <FileChip
            label={attachment.filename}
            size={attachment.size}
            note="Image unavailable"
            onOpen={open}
          />
        }
      />
    );
  }

  return (
    <FileChip
      label={attachment.filename}
      size={attachment.size}
      onOpen={downloadAttachment(env, attachment)}
    />
  );
}

/** Renders `mediaSingle`, `mediaGroup` and `media` ADF nodes. */
export function MediaNode({ node, at }: { node: unknown; at?: number }) {
  const env = useAdfEnv();
  if (!isNode(node)) return null;
  const type = textOf(node.type);
  const attrs = attrsOf(node);
  const children = Array.isArray(node.content) ? node.content.filter(isNode) : [];
  const media = children.filter((child) => textOf(child.type) === "media");

  if (type === "mediaSingle" || type === "mediaGroup") {
    if (media.length === 0) {
      return (
        <div className="adf-media">
          <MediaItem attrs={attrs} at={at} env={env} thumb={false} />
        </div>
      );
    }
    if (type === "mediaSingle" && media.length === 1) {
      const only = media[0];
      const widthPct = positiveNumber(attrs.width);
      return (
        <div className="adf-media">
          <MediaItem
            attrs={only ? attrsOf(only) : {}}
            at={at}
            env={env}
            thumb={false}
            widthPct={widthPct}
          />
        </div>
      );
    }
    const grouped = media.length === 1 && type === "mediaGroup" ? 1 : media.length;
    return (
      <div className="adf-media">
        <div className={"adf-media-row" + (grouped > 1 ? " group" : "")}>
          {media.map((child, index) => (
            <MediaItem
              key={index}
              attrs={attrsOf(child)}
              at={at}
              env={env}
              thumb={media.length > 1 || type === "mediaGroup"}
            />
          ))}
        </div>
      </div>
    );
  }

  if (type === "media") {
    return (
      <div className="adf-media">
        <MediaItem attrs={attrs} at={at} env={env} thumb={false} />
      </div>
    );
  }

  return null;
}
