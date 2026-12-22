import type {
  CSSProperties,
  DragEvent as ReactDragEvent,
  ReactNode,
} from "react";
import type { Panel, PanelWidth } from "../bindings";

const WIDTH_CLASS: Record<PanelWidth, string> = {
  third: "span-4",
  half: "span-6",
  twoThirds: "span-8",
  full: "span-12",
};

export function widthClass(width: PanelWidth): string {
  return WIDTH_CLASS[width];
}

export function panelClassName(panel: Panel): string {
  const classes = ["panel", widthClass(panel.width)];
  if (panel.tall) classes.push("rows-2");
  if (panel.height != null) classes.push("fixed-height");
  return classes.join(" ");
}

export function panelHeadingId(panel: Panel): string {
  return `panel-${panel.id}-title`;
}

export function panelStyle(panel: Panel): CSSProperties {
  const style: Record<string, string | number> = { "--pc": panel.accent };
  if (panel.height != null) style.height = panel.height;
  return style as CSSProperties;
}

/** Extra hooks DashboardView adds while a panel is being edited or dragged. */
export type PanelFrame = {
  editBar?: ReactNode;
  resizeHandles?: ReactNode;
  extraClass?: string;
  panelId?: string;
  onDragOver?: (event: ReactDragEvent<HTMLElement>) => void;
  onDrop?: (event: ReactDragEvent<HTMLElement>) => void;
};

export function framedClassName(panel: Panel, frame?: PanelFrame): string {
  const base = panelClassName(panel);
  return frame?.extraClass ? `${base} ${frame.extraClass}` : base;
}
