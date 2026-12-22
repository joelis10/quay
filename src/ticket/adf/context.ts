import { createContext, useContext } from "react";
import type { SpaceSummary } from "../../bindings";

/** An issue attachment, as the renderer needs it. */
export type AdfAttachment = {
  /** Jira's attachment id. */
  id: string;
  filename: string;
  mimeType: string;
  /** Bytes. */
  size: number;
  /** Epoch milliseconds. */
  created: number;
};

/** What the content renderer knows about the ticket it is showing. */
export type AdfEnv = {
  /** The connected Jira site's origin, such as `https://example.atlassian.net`, for spotting ticket links. */
  siteOrigin?: string;
  /** Opens another ticket inside Quay. */
  openTicket?: (key: string) => void;
  /** The Space with this key, for ticket link cards. */
  spaceFor?: (spaceKey: string) => SpaceSummary | undefined;
  /** The issue's attachments, for images and files in the content. */
  attachments?: readonly AdfAttachment[];
  /**
   * True while the ticket's attachments haven't been fetched yet (only a full
   * ticket fetch lists them), so an unmatched image shows its loading frame
   * rather than a file badge.
   */
  attachmentsPending?: boolean;
};

export const AdfContext = createContext<AdfEnv>({});

export function useAdfEnv(): AdfEnv {
  return useContext(AdfContext);
}
