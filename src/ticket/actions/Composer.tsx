import { imageLimitProblem } from "../editor/imageLimits";
import {
  useEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
} from "react";
import type { Node as PMNode } from "prosemirror-model";
import {
  commands,
  type ImageUpload,
  type QuickActionInput,
  type QuickActionPlan,
  type QuickActionPreset,
  type ReplyType,
  type Ticket,
  type UploadedImage,
} from "../../bindings";
import { useOptionalToast } from "../../shell/Toast";
import { Icon, Spinner, type IconName } from "../../ui/Icon";
import { InputCollector, requiresInput, SpinnerButtonContent } from "../../actions/InputCollector";
import { NewPresetDialog } from "../../actions/NewPresetDialog";
import {
  appliedSummary,
  describePreset,
  failedSummary,
  presetAppliesToSpace,
  runToastText,
  undoSummary,
} from "../../actions/model";
import { usePotsSettings } from "../../actions/usePotsSettings";
import { useQuickActions } from "../../actions/useQuickActions";
import { useUiState } from "../../data/hooks";
import { Menu } from "./Menu";
import type { ActionProps } from "./types";
import { usePlatform } from "../../ui/usePlatform";
import { shortcutLabel } from "../../ui/format";
import { TidyButton, TidyPanel } from "../../ai/TidyUp";
import { commandErrorMessage, runCommand } from "./errors";
import { forgetTicket } from "../../actions/planCache";
import { ActionNoticeDialog, type ActionNotice } from "../../actions/ActionNoticeDialog";
import {
  EMPTY_FORMATTING_STATE,
  RichTextEditor,
  type FormattingState,
  type LocalImageAdd,
  type OwnedImage,
  type RichTextEditorHandle,
} from "../editor/RichTextEditor";
import { EmojiPicker } from "../editor/EmojiPicker";
import {
  docFromJson,
  docStateFromDoc,
  docStateFromPlainText,
  docToAdf,
  documentText,
  emptyDocState,
  localImagesInDoc,
  stripEmptyCodeBlocks,
  type EditorDocState,
} from "../editor/convert";
import { filesFromTransfer, hasFileTransfer } from "../editor/fileTransfer";
import { useEmojiSkinTone } from "../editor/skinTone";

type Mode = "reply" | "note";
type DraftImage = { blob: Blob; url: string; uploaded?: UploadedImage };
type DraftEntry = { json: string; images: Map<string, DraftImage> };
const drafts = new Map<string, DraftEntry>();
const RECENT_EMOJI_KEY = "composerRecentEmoji";
const MAX_RECENT_EMOJI = 24;
let copiedImageCount = 0;
const SEND_IMAGES_WITH_PRESET = "Send images with Send, then run the preset";

function ensureDraft(key: string): DraftEntry {
  let entry = drafts.get(key);
  if (!entry) {
    entry = { json: emptyDocState().json, images: new Map() };
    drafts.set(key, entry);
  }
  return entry;
}

function rehydrateDraftDoc(node: PMNode, entry: DraftEntry): PMNode {
  if (node.type.name === "localImage") {
    const key = typeof node.attrs.key === "string" ? node.attrs.key : "";
    const image = entry.images.get(key);
    if (!image) return node;
    if (image.url === "") image.url = URL.createObjectURL(image.blob);
    return node.type.create({ ...node.attrs, url: image.url }, null, node.marks);
  }
  if (node.isText || node.content.size === 0) return node;
  const children: PMNode[] = [];
  node.forEach((child) => children.push(rehydrateDraftDoc(child, entry)));
  return node.type.create(node.attrs, children, node.marks);
}

function draftDocState(key: string): EditorDocState {
  const entry = drafts.get(key);
  if (!entry) return emptyDocState();
  const doc = docFromJson(entry.json);
  const rehydrated = rehydrateDraftDoc(doc, entry);
  const json = JSON.stringify(rehydrated.toJSON());
  entry.json = json;
  return docStateFromDoc(rehydrated);
}

function revokeDraftImages(entry: DraftEntry | undefined): void {
  if (!entry) return;
  for (const image of entry.images.values()) if (image.url !== "") URL.revokeObjectURL(image.url);
  entry.images.clear();
}

/**
 * Releases images the draft's document no longer contains. Only safe once
 * the editor (and its undo history) for that draft is gone.
 */
function pruneDraftImages(entry: DraftEntry): void {
  if (entry.images.size === 0) return;
  let used: Set<string>;
  try {
    used = new Set(localImagesInDoc(docFromJson(entry.json)).map((image) => image.key));
  } catch {
    return;
  }
  for (const [imageKey, image] of entry.images) {
    if (used.has(imageKey)) continue;
    if (image.url !== "") URL.revokeObjectURL(image.url);
    entry.images.delete(imageKey);
  }
}

/**
 * Sends in flight, by ticket key. Kept outside the component so a send that
 * outlives the composer (the person navigates away) still clears its draft or
 * keeps its uploaded ids, and a remounted composer can't send the same draft
 * twice while the first send is running.
 */
const sendsInFlight = new Set<string>();
type SendOutcome = { ticketKey: string; ticket: Ticket | null; error: string | null };
const sendListeners = new Set<(outcome: SendOutcome) => void>();

function finishSend(outcome: SendOutcome): void {
  sendsInFlight.delete(outcome.ticketKey);
  for (const listener of sendListeners) listener(outcome);
}

type PendingRevocation = { image: DraftImage; url: string };
const pendingDraftRevocations = new Map<string, PendingRevocation[]>();

function cancelPendingDraftRevocations(key: string): void {
  pendingDraftRevocations.delete(key);
}

type FormatAction = {
  id: string;
  label: string;
  icon: IconName;
  shortcut: string;
  active: boolean;
  disabled?: boolean;
  primary: boolean;
};

export type ComposerProps = ActionProps & {
  onOpenSettings?: (section: "actions" | "pots") => void;
};

type PendingPreset = {
  preset: QuickActionPreset;
  plan: QuickActionPlan;
  commentAdf: string;
  replyType: ReplyType;
  skipMissingFields: boolean;
  anchor: HTMLElement | null;
};

export function Composer({ ticket, onTicket, onOpenSettings }: ComposerProps) {
  const key = ticket.issue.key;
  const platform = usePlatform();
  const editorRef = useRef<RichTextEditorHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const fileDropDepthRef = useRef(0);
  const sendMoreRef = useRef<HTMLButtonElement>(null);
  const moreFormatRef = useRef<HTMLButtonElement>(null);
  const aliveRef = useRef(true);
  const activeKeyRef = useRef(key);
  const [activeKey, setActiveKey] = useState(key);
  const [docState, setDocState] = useState<EditorDocState>(() => draftDocState(key));
  const [mode, setMode] = useState<Mode>("reply");
  const [sending, setSending] = useState(() => sendsInFlight.has(key));
  const [error, setError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [formatMenuOpen, setFormatMenuOpen] = useState(false);
  const [formatting, setFormatting] = useState<FormattingState>(EMPTY_FORMATTING_STATE);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [fileDragOver, setFileDragOver] = useState(false);
  const [runningPreset, setRunningPreset] = useState(false);
  const [pending, setPending] = useState<PendingPreset | null>(null);
  const [notice, setNotice] = useState<ActionNotice | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [newPresetOpen, setNewPresetOpen] = useState(false);
  const toast = useOptionalToast();
  const quickActions = useQuickActions();
  const { settings: potsSettings } = usePotsSettings();
  const [skinTone] = useEmojiSkinTone();
  const [storedRecentEmoji, setStoredRecentEmoji] = useUiState<string[]>(
    RECENT_EMOJI_KEY,
    [],
  );
  const recentEmoji = Array.isArray(storedRecentEmoji)
    ? storedRecentEmoji.filter((id): id is string => typeof id === "string")
    : [];

  if (activeKey !== key) {
    setActiveKey(key);
    setDocState(draftDocState(key));
    setMode("reply");
    setSending(sendsInFlight.has(key));
    setError(null);
    setMenuOpen(false);
    setFormatMenuOpen(false);
    setFormatting(EMPTY_FORMATTING_STATE);
    setEmojiOpen(false);
    setFileDragOver(false);
    setRunningPreset(false);
    setPending(null);
    setRunError(null);
    setNewPresetOpen(false);
  }

  useEffect(() => {
    aliveRef.current = true;
    activeKeyRef.current = key;
    fileDropDepthRef.current = 0;
    return () => {
      aliveRef.current = false;
    };
  }, [key]);

  // Revoke every remaining object URL when the composer unmounts. The Blobs
  // and uploaded ids stay in the in-memory drafts map; restoring the ticket
  // creates fresh object URLs from the same Blobs. Deferring one microtask
  // lets React StrictMode's simulated unmount/remount cancel itself so a
  // restored preview isn't revoked while still on screen.
  const keyAtMountRef = useRef(key);
  useEffect(() => {
    cancelPendingDraftRevocations(keyAtMountRef.current);
    return () => {
      const grouped = new Map<string, PendingRevocation[]>();
      for (const [entryKey, entry] of drafts) {
        // The editor and its undo history are gone, so images the draft no
        // longer contains can't come back.
        if (!sendsInFlight.has(entryKey)) pruneDraftImages(entry);
        const revocations: PendingRevocation[] = [];
        for (const image of entry.images.values()) {
          if (image.url !== "") revocations.push({ image, url: image.url });
        }
        if (revocations.length > 0) grouped.set(entryKey, revocations);
      }
      if (grouped.size === 0) return;
      for (const [entryKey, revocations] of grouped) {
        pendingDraftRevocations.set(entryKey, revocations);
      }
      queueMicrotask(() => {
        for (const [entryKey, revocations] of grouped) {
          if (pendingDraftRevocations.get(entryKey) !== revocations) continue;
          pendingDraftRevocations.delete(entryKey);
          for (const { image, url } of revocations) {
            if (image.url === url) {
              URL.revokeObjectURL(url);
              image.url = "";
            }
          }
        }
      });
    };
  }, []);

  const effectiveMode = ticket.isRequest ? mode : "comment";
  const internal = effectiveMode === "note";
  const label = internal ? "Add note" : ticket.isRequest ? "Send" : "Comment";
  const busy = sending || runningPreset || pending !== null;
  const buttonBusy = sending || runningPreset;
  const currentDoc = docFromJson(docState.json);
  const sendDoc = stripEmptyCodeBlocks(currentDoc);
  const hasText = documentText(sendDoc).trim() !== "";
  const localImages = localImagesInDoc(sendDoc);
  const hasImages = localImages.length > 0;
  const hasContent = hasText || hasImages;
  // Over Jira's image limits (a draft from before they were checked on
  // insert, for example): Send waits until enough images are removed.
  const limitProblem = imageLimitProblem(localImages);
  const canSend = hasContent && !busy && limitProblem === null;
  const inlineError = limitProblem ?? error ?? runError;
  const [shownAlert, setShownAlert] = useState<string | null>(null);
  if (inlineError !== null && inlineError !== shownAlert) setShownAlert(inlineError);
  const alertOpen = inlineError !== null;
  const alertText = inlineError ?? shownAlert;

  const recordEmoji = (id: string) => {
    setStoredRecentEmoji((previous) => {
      const list = Array.isArray(previous)
        ? previous.filter((item): item is string => typeof item === "string")
        : [];
      return [id, ...list.filter((item) => item !== id)].slice(0, MAX_RECENT_EMOJI);
    });
  };

  const onDocChange = (next: EditorDocState, byUser: boolean) => {
    setDocState(next);
    ensureDraft(key).json = next.json;
    // Only the user's own edits dismiss a message, not the editor re-fitting
    // an image's width (for example when a scrollbar appears).
    if (!byUser) return;
    setError(null);
    setRunError(null);
  };

  const onImageAdded = (image: LocalImageAdd) => {
    const entry = ensureDraft(key);
    entry.images.set(image.key, { blob: image.blob, url: image.url });
  };

  const resolveLocalImage = (imageKey: string, copy: boolean): OwnedImage | null => {
    const entry = drafts.get(key);
    const image = entry?.images.get(imageKey);
    if (!entry || !image) return null;
    if (copy) {
      // Same Blob under a new key: each upload placeholder appears once.
      copiedImageCount += 1;
      const copyKey = `img-copy-${copiedImageCount}`;
      const url = URL.createObjectURL(image.blob);
      entry.images.set(copyKey, { blob: image.blob, url });
      return { key: copyKey, url };
    }
    if (image.url === "") image.url = URL.createObjectURL(image.blob);
    return { key: imageKey, url: image.url };
  };

  // Send results arrive here, for whichever composer is showing that ticket
  // when the send finishes (the one that sent it may have unmounted).
  const onTicketRef = useRef(onTicket);
  useEffect(() => {
    onTicketRef.current = onTicket;
  });
  useEffect(() => {
    const listener = (outcome: SendOutcome) => {
      if (activeKeyRef.current !== outcome.ticketKey) return;
      setSending(false);
      if (outcome.error !== null) setError(outcome.error);
      if (outcome.ticket !== null) {
        setDocState(draftDocState(outcome.ticketKey));
        onTicketRef.current(outcome.ticket);
      }
    };
    sendListeners.add(listener);
    return () => {
      sendListeners.delete(listener);
    };
  }, []);

  const undoLast = async (undoToken: string, ticketKey: string) => {
    const result = await runCommand(() => commands.undoQuickAction(ticketKey, undoToken));
    forgetTicket(ticketKey);
    if (!aliveRef.current) return;
    if (result.status === "ok") {
      const data = result.data;
      if (data.ticket && activeKeyRef.current === ticketKey) onTicket(data.ticket);
      toast?.show(undoSummary(data));
    } else {
      toast?.show(`Couldn't undo: ${commandErrorMessage(result.error)}`);
    }
  };

  const runInput = async (preset: QuickActionPreset, input: QuickActionInput) => {
    const ticketKey = key;
    setPending(null);
    setRunningPreset(true);
    setError(null);
    setRunError(null);
    setMenuOpen(false);
    const result = await runCommand(() => commands.runQuickAction(ticketKey, preset.id, input));
    forgetTicket(ticketKey);
    // Clear a sent draft even if the person has moved on, so it can't be sent twice.
    if (result.status === "ok" && result.data.comment?.added) {
      revokeDraftImages(drafts.get(ticketKey));
      drafts.delete(ticketKey);
    }
    if (!aliveRef.current || activeKeyRef.current !== ticketKey) return;
    setRunningPreset(false);
    if (result.status !== "ok") {
      setRunError(commandErrorMessage(result.error));
      return;
    }
    const data = result.data;
    if (data.comment?.added) setDocState(emptyDocState());
    if (data.ticket) onTicket(data.ticket);
    if (data.failed) {
      setRunError(failedSummary(data));
      if (data.undoToken) {
        toast?.show(
          `Partly done: ${appliedSummary(data) || "some changes applied"}`,
          () => void undoLast(data.undoToken as string, ticketKey),
        );
      }
    } else {
      const undoToken = data.undoToken;
      toast?.show(
        runToastText(data),
        undoToken ? () => void undoLast(undoToken, ticketKey) : undefined,
      );
    }
  };

  const choosePreset = async (preset: QuickActionPreset) => {
    const commentAdf = JSON.stringify(docToAdf(sendDoc));
    if (busy) return;
    if (hasImages) {
      setMenuOpen(false);
      setRunError(SEND_IMAGES_WITH_PRESET);
      return;
    }
    if (!hasText) return;
    const ticketKey = key;
    const replyType: ReplyType = internal ? "internalNote" : "replyToCustomer";
    const skipMissingFields = potsSettings.ifMoreFields === "skip";
    setMenuOpen(false);
    setError(null);
    setRunError(null);
    setRunningPreset(true);
    const planned = await runCommand(() => commands.planQuickAction(ticketKey, preset.id));
    if (!aliveRef.current || activeKeyRef.current !== ticketKey) return;
    if (planned.status !== "ok") {
      setRunningPreset(false);
      setRunError(commandErrorMessage(planned.error));
      return;
    }
    const plan = planned.data;
    setRunningPreset(false);
    if (potsSettings.ifSpaceCant === "grey" && plan.blockedReason) {
      // Nothing is sent; the draft stays so it can go with another preset or on its own.
      setNotice({
        presetName: preset.name,
        ticketKey,
        reason: plan.blockedReason,
        hint: "Your reply hasn't been sent. Choose a different quick action, or send it on its own.",
      });
      return;
    }
    if (requiresInput(plan, skipMissingFields)) {
      setPending({
        preset,
        plan,
        commentAdf,
        replyType,
        skipMissingFields,
        anchor: sendMoreRef.current,
      });
      return;
    }
    await runInput(preset, {
      commentAdf,
      replyType,
      fromSend: true,
      asks: {},
      fields: {},
      skipMissingFields,
    });
  };

  const send = async () => {
    if (busy || !hasContent || limitProblem !== null || sendsInFlight.has(key)) return;
    const ticketKey = key;
    const draftJson = docState.json;
    const doc = stripEmptyCodeBlocks(docFromJson(draftJson));
    // A copied image appears more than once under the same key; upload it once.
    const images = localImagesInDoc(doc).filter(
      (image, index, all) => all.findIndex((other) => other.key === image.key) === index,
    );
    const entry = drafts.get(ticketKey);
    const resolveUploaded = (imageKey: string) => {
      const uploaded = entry?.images.get(imageKey)?.uploaded;
      return uploaded
        ? { mediaId: uploaded.mediaId, width: uploaded.width, height: uploaded.height }
        : undefined;
    };
    const outgoingAdf = JSON.stringify(docToAdf(doc, resolveUploaded));
    const isPublic = effectiveMode !== "note";
    sendsInFlight.add(ticketKey);
    setSending(true);
    setError(null);
    setRunError(null);
    setMenuOpen(false);
    setFormatMenuOpen(false);
    setEmojiOpen(false);
    setFormatting(EMPTY_FORMATTING_STATE);

    // Draft bookkeeping below never depends on this composer still being
    // mounted: a sent draft must be cleared, and uploaded ids kept, even if
    // the person has moved on, or going back and pressing Send would post it
    // (and upload its images) again.
    const sent = (ticket: Ticket) => {
      revokeDraftImages(drafts.get(ticketKey));
      drafts.delete(ticketKey);
      finishSend({ ticketKey, ticket, error: null });
    };
    const failed = (message: string) => finishSend({ ticketKey, ticket: null, error: message });

    if (images.length === 0) {
      const result = await runCommand(() => commands.addCommentAdf(ticketKey, outgoingAdf, isPublic));
      if (result.status === "ok") sent(result.data);
      else failed(commandErrorMessage(result.error));
      return;
    }

    const pending: ImageUpload[] = [];
    try {
      for (const image of images) {
        const stored = entry?.images.get(image.key);
        if (!stored) {
          failed("The image is no longer available. Remove it and paste it again.");
          return;
        }
        if (stored.uploaded) continue;
        const bytes = Array.from(new Uint8Array(await stored.blob.arrayBuffer()));
        pending.push({ placeholderKey: image.key, name: image.fileName, mime: image.mime, bytes });
      }
    } catch {
      failed("The image couldn't be read. Try pasting it again.");
      return;
    }
    const result = await runCommand(() =>
      commands.addCommentWithImages(ticketKey, outgoingAdf, isPublic, pending),
    );
    if (result.status !== "ok") {
      failed(commandErrorMessage(result.error));
      return;
    }
    const data = result.data;
    const draft = ensureDraft(ticketKey);
    draft.json = draftJson;
    for (const uploaded of data.uploaded) {
      const image = draft.images.get(uploaded.placeholderKey);
      if (image) image.uploaded = uploaded;
    }
    if (data.error != null || data.ticket == null) {
      failed(data.error != null ? commandErrorMessage(data.error) : "Couldn't send the reply");
      return;
    }
    sent(data.ticket);
  };

  const sendPresets = quickActions.presets.filter(
    (preset) => preset.showIn.send && presetAppliesToSpace(preset, ticket.issue.spaceKey),
  );

  const sendShortcut = shortcutLabel(platform, "Enter");

  const replaceDraft = (next: string) => {
    const state = docStateFromPlainText(next);
    setDocState(state);
    ensureDraft(key).json = state.json;
    setError(null);
    setRunError(null);
  };

  const mod = platform === "macos" ? "⌘" : "Ctrl+";
  const shift = platform === "macos" ? "⇧" : "Shift+";
  const shortcutKey = (letter: string) => `${mod}${letter}`;
  const formatActions: FormatAction[] = [
    {
      id: "bold",
      label: "Bold",
      icon: "bold",
      shortcut: shortcutKey("B"),
      active: formatting.bold,
      primary: true,
    },
    {
      id: "italic",
      label: "Italic",
      icon: "italic",
      shortcut: shortcutKey("I"),
      active: formatting.italic,
      primary: true,
    },
    {
      id: "underline",
      label: "Underline",
      icon: "underline",
      shortcut: shortcutKey("U"),
      active: formatting.underline,
      primary: false,
    },
    {
      id: "strike",
      label: "Strikethrough",
      icon: "strikethrough",
      shortcut: `${mod}${shift}S`,
      active: formatting.strike,
      primary: false,
    },
    {
      id: "code",
      label: "Code",
      icon: "code",
      shortcut: `${mod}${shift}M`,
      active: formatting.code,
      primary: false,
    },
    {
      id: "link",
      label: "Link",
      icon: "link",
      shortcut: shortcutKey("K"),
      active: formatting.link,
      primary: true,
    },
    {
      id: "bulletList",
      label: "Bullet list",
      icon: "bulletList",
      shortcut: `${mod}${shift}8`,
      active: formatting.bulletList,
      primary: false,
    },
    {
      id: "orderedList",
      label: "Numbered list",
      icon: "orderedList",
      shortcut: `${mod}${shift}7`,
      active: formatting.orderedList,
      primary: false,
    },
    {
      id: "quote",
      label: "Quote",
      icon: "quote",
      shortcut: `${mod}${shift}9`,
      active: formatting.quote,
      primary: false,
    },
    {
      id: "codeBlock",
      label: "Code block",
      icon: "codeBlock",
      // Jira's keyboard shortcut docs list none for code blocks.
      // https://support.atlassian.com/jira-software-cloud/docs/markdown-and-keyboard-shortcuts/
      shortcut: "",
      active: formatting.codeBlock,
      disabled: formatting.codeBlockDisabled,
      primary: false,
    },
  ];
  const runFormatAction = (action: FormatAction, fromMenu: boolean) => {
    if (action.disabled) return;
    switch (action.id) {
      case "bold":
        editorRef.current?.toggleBold();
        break;
      case "italic":
        editorRef.current?.toggleItalic();
        break;
      case "underline":
        editorRef.current?.toggleUnderline();
        break;
      case "strike":
        editorRef.current?.toggleStrike();
        break;
      case "code":
        editorRef.current?.toggleCode();
        break;
      case "link":
        editorRef.current?.openLink();
        break;
      case "bulletList":
        editorRef.current?.toggleBulletList();
        break;
      case "orderedList":
        editorRef.current?.toggleOrderedList();
        break;
      case "quote":
        editorRef.current?.toggleBlockquote();
        break;
      case "codeBlock":
        editorRef.current?.toggleCodeBlock();
        break;
    }
    if (fromMenu) {
      setFormatMenuOpen(false);
      editorRef.current?.focus();
    }
  };

  const resetFileDrag = () => {
    fileDropDepthRef.current = 0;
    setFileDragOver(false);
  };

  const onComposerDragEnter = (event: ReactDragEvent<HTMLElement>) => {
    if (!hasFileTransfer(event.dataTransfer)) return;
    event.preventDefault();
    if (busy) return;
    const related = event.relatedTarget as Node | null;
    if (related && event.currentTarget.contains(related)) return;
    fileDropDepthRef.current += 1;
    if (!fileDragOver) setFileDragOver(true);
  };

  const onComposerDragOver = (event: ReactDragEvent<HTMLElement>) => {
    if (!hasFileTransfer(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = busy ? "none" : "copy";
    if (busy) return;
    if (!fileDragOver) setFileDragOver(true);
  };

  const onComposerDragLeave = (event: ReactDragEvent<HTMLElement>) => {
    if (!hasFileTransfer(event.dataTransfer)) return;
    const related = event.relatedTarget as Node | null;
    if (related && event.currentTarget.contains(related)) return;
    fileDropDepthRef.current = Math.max(0, fileDropDepthRef.current - 1);
    if (fileDropDepthRef.current === 0) setFileDragOver(false);
  };

  const onComposerDrop = (event: ReactDragEvent<HTMLElement>) => {
    if (!hasFileTransfer(event.dataTransfer)) return;
    const handledByEditor = event.defaultPrevented;
    event.preventDefault();
    resetFileDrag();
    if (busy || handledByEditor) return;
    const files = filesFromTransfer(event.dataTransfer);
    if (files.length === 0) return;
    editorRef.current?.insertFiles(files);
    editorRef.current?.focus();
  };

  return (
    <>
      <section
        className={
          "composer" +
          (internal ? " internal" : "") +
          (hasText ? " has-text" : "") +
          (fileDragOver && !busy ? " is-file-drop" : "")
        }
        aria-label={internal ? "Internal note" : ticket.isRequest ? "Reply" : "Comment"}
        onDragEnter={onComposerDragEnter}
        onDragOver={onComposerDragOver}
        onDragLeave={onComposerDragLeave}
        onDrop={onComposerDrop}
      >
        <RichTextEditor
          key={activeKey}
          ref={editorRef}
          value={docState.json}
          onChange={onDocChange}
          onSend={() => void send()}
          readOnly={busy}
          placeholder={
            internal
              ? "Write an internal note"
              : ticket.isRequest
                ? "Write a reply"
                : "Write a comment"
          }
          recentEmoji={recentEmoji}
          onEmojiUsed={recordEmoji}
          skinTone={skinTone}
          platform={platform}
          onFormattingChange={setFormatting}
          onImageAdded={onImageAdded}
          resolveLocalImage={resolveLocalImage}
          onImageRejected={setError}
        />
        {/* Plain file input: wry 0.58.2 implements WKWebView's open panel for
            file inputs in wry_web_view_ui_delegate.rs (runOpenPanelWithParameters,
            line 100) with NSOpenPanel, so no tauri-plugin-dialog is needed. */}
        <input
          ref={fileInputRef}
          className="composer-file-input"
          type="file"
          multiple
          accept="image/png,image/jpeg,image/gif,image/webp"
          hidden
          onChange={(event) => {
            const input = event.currentTarget;
            const files = Array.from(input.files ?? []);
            input.value = "";
            if (busy || files.length === 0) return;
            editorRef.current?.insertFiles(files);
            editorRef.current?.focus();
          }}
        />
        <TidyPanel ticketKey={key} onReplace={replaceDraft} />
        <div
          className={"composer-alert" + (alertOpen ? " open" : "")}
          aria-hidden={alertOpen ? undefined : true}
        >
          <div className="composer-alert-inner">
            {alertText !== null ? (
              <span
                className="tag warn"
                role={alertOpen ? "alert" : undefined}
                title={alertOpen ? alertText : undefined}
              >
                {alertText}
              </span>
            ) : null}
          </div>
        </div>
        <div className="composer-f">
          {ticket.isRequest ? (
            <div className="seg composer-mode" role="group" aria-label="Reply type">
              <button type="button" aria-pressed={mode === "reply"} onClick={() => setMode("reply")}>
                Reply
              </button>
              <button type="button" aria-pressed={mode === "note"} onClick={() => setMode("note")}>
                Internal note
              </button>
            </div>
          ) : null}
          <div className="composer-fmt" role="group" aria-label="Formatting">
            {formatActions.map((action) => (
              <button
                key={action.id}
                type="button"
                className={
                  "btn ghost sm composer-fmt-btn " +
                  (action.primary ? "composer-fmt-primary" : "composer-fmt-secondary")
                }
                aria-label={action.shortcut ? `${action.label} ${action.shortcut}` : action.label}
                title={action.shortcut ? `${action.label} ${action.shortcut}` : action.label}
                aria-pressed={action.active}
                disabled={busy || action.disabled}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => runFormatAction(action, false)}
              >
                <Icon name={action.icon} />
              </button>
            ))}
            <button
              ref={moreFormatRef}
              type="button"
              className="btn ghost sm composer-fmt-btn composer-more-fmt"
              aria-label="More formatting"
              title="More formatting"
              aria-haspopup="menu"
              aria-expanded={formatMenuOpen}
              disabled={busy}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                // Closing from the button itself: focus goes back to the text,
                // not to the page (the button never takes focus on click).
                if (formatMenuOpen) editorRef.current?.focus();
                setFormatMenuOpen(!formatMenuOpen);
              }}
            >
              <Icon name="moreFormatting" />
            </button>
            {formatMenuOpen ? (
              <Menu
                open={formatMenuOpen}
                onClose={() => setFormatMenuOpen(false)}
                triggerRef={moreFormatRef}
                label="More formatting"
                className="format-menu"
              >
                {formatActions.map((action) => (
                  <button
                    key={action.id}
                    type="button"
                    role="menuitemcheckbox"
                    className={
                      (action.primary ? "format-menu-primary" : "") +
                      (action.disabled ? " format-menu-disabled" : "")
                    }
                    aria-checked={action.active}
                    aria-disabled={action.disabled || undefined}
                    disabled={action.disabled}
                    onClick={() => runFormatAction(action, true)}
                  >
                    <span className="format-menu-label">
                      <Icon name={action.icon} />
                      <span>{action.label}</span>
                    </span>
                    {action.shortcut ? <kbd>{action.shortcut}</kbd> : null}
                  </button>
                ))}
              </Menu>
            ) : null}
          </div>
          <button
            type="button"
            className="btn ghost sm composer-emoji-btn"
            aria-label="Emoji"
            title="Emoji"
            aria-haspopup="dialog"
            aria-expanded={emojiOpen}
            disabled={busy}
            onClick={() => {
              setRunError(null);
              setEmojiOpen((open) => !open);
            }}
          >
            <svg className="ico" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="8.5" />
              <path d="M8.8 14.2a4 4 0 0 0 6.4 0" />
              <circle cx="9" cy="10" r="1" fill="currentColor" stroke="none" />
              <circle cx="15" cy="10" r="1" fill="currentColor" stroke="none" />
            </svg>
          </button>
          <button
            type="button"
            className="btn ghost sm composer-attach-btn"
            aria-label="Attach image"
            title="Attach image"
            disabled={busy}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => fileInputRef.current?.click()}
          >
            <Icon name="attach" />
          </button>
          <span className="spacer" />
          <TidyButton ticketKey={key} draft={docState.plainText} />
          <div className="split">
            <button
              type="button"
              className="btn primary sm"
              title={`${label} ${sendShortcut}`}
              disabled={!canSend}
              aria-busy={buttonBusy || undefined}
              onClick={() => void send()}
            >
              {buttonBusy ? <SpinnerButtonContent label={label} /> : label}
            </button>
            <button
              ref={sendMoreRef}
              type="button"
              className="btn primary sm"
              aria-label="Send and more"
              title="Send and more"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              disabled={busy}
              onClick={() => {
                setRunError(null);
                setMenuOpen((open) => !open);
              }}
            >
              <svg className="ico" viewBox="0 0 24 24" aria-hidden="true">
                <path d="m6 9.5 6 6 6-6" />
              </svg>
            </button>
            {menuOpen ? (
              <Menu
                open={menuOpen}
                onClose={() => setMenuOpen(false)}
                triggerRef={sendMoreRef}
                label="Send and"
                className="send-menu"
              >
                <div className="mh">Send and</div>
                {quickActions.data === undefined ? (
                  <div className="send-menu-state" aria-busy="true">
                    {quickActions.loading ? <Spinner /> : null}
                    <span>{quickActions.error ?? "Loading presets"}</span>
                  </div>
                ) : sendPresets.length === 0 ? (
                  <button type="button" role="menuitem" disabled>
                    No presets for this Space
                  </button>
                ) : (
                  sendPresets.map((preset) => {
                    const empty = !hasContent;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        role="menuitem"
                        disabled={empty || busy}
                        title={empty ? "Write a reply first" : undefined}
                        onClick={() => void choosePreset(preset)}
                      >
                        {preset.name}
                        <small>{describePreset(preset)}</small>
                      </button>
                    );
                  })
                )}
                <hr />
                <button
                  type="button"
                  role="menuitem"
                  className="add"
                  onClick={() => {
                    setMenuOpen(false);
                    setNewPresetOpen(true);
                  }}
                >
                  New preset
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!onOpenSettings}
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenSettings?.("actions");
                  }}
                >
                  Manage presets
                </button>
              </Menu>
            ) : null}
          </div>
        </div>
        {emojiOpen ? (
          <EmojiPicker
            recentIds={recentEmoji}
            skinTone={skinTone}
            onClose={() => setEmojiOpen(false)}
            onPick={(entry) => {
              editorRef.current?.insertEmoji(entry);
              setEmojiOpen(false);
              editorRef.current?.focus();
            }}
          />
        ) : null}
      </section>
      {pending ? (
        <InputCollector
          plan={pending.plan}
          spaceKeys={[ticket.issue.spaceKey]}
          anchor={pending.anchor}
          skipMissingFields={pending.skipMissingFields}
          onCancel={() => setPending(null)}
          onSubmit={(collected) => {
            const current = pending;
            void runInput(current.preset, {
              commentAdf: current.commentAdf,
              replyType: current.replyType,
              fromSend: true,
              asks: collected.asks,
              fields: collected.fields,
              skipMissingFields: current.skipMissingFields,
            });
          }}
        />
      ) : null}
      {newPresetOpen ? (
        <NewPresetDialog
          onClose={() => setNewPresetOpen(false)}
          onSaved={() => quickActions.reload()}
        />
      ) : null}
      {notice ? (
        <ActionNoticeDialog
          notice={notice}
          onClose={() => {
            setNotice(null);
            sendMoreRef.current?.focus();
          }}
        />
      ) : null}
    </>
  );
}
