import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  commands,
  type Platform,
  type QuickActionInput,
  type QuickActionPlan,
  type QuickActionPreset,
  type Ticket,
} from "../bindings";
import { Menu } from "../ticket/actions/Menu";
import { commandErrorMessage, runCommand } from "../ticket/actions/errors";
import { useOptionalToast } from "../shell/Toast";
import { Icon, Spinner } from "../ui/Icon";
import { shortcutLabel } from "../ui/format";
import { InputCollector, requiresInput, type CollectedInput } from "./InputCollector";
import { NewPresetDialog } from "./NewPresetDialog";
import {
  describePreset,
  failedSummary,
  presetAppliesToSpace,
  runToastText,
  undoSummary,
} from "./model";
import { cachedPlan, forgetTicket, rememberPlan } from "./planCache";
import { ActionNoticeDialog, type ActionNotice } from "./ActionNoticeDialog";
import { usePotsSettings } from "./usePotsSettings";
import { useQuickActions } from "./useQuickActions";
import "../styles/quickActions.css";

export type QuickActionsMenuProps = {
  ticket: Ticket;
  onTicket: (ticket: Ticket) => void;
  onOpenSettings?: (section: "actions" | "pots") => void;
};

type Pending = {
  preset: QuickActionPreset;
  plan: QuickActionPlan;
  anchor: HTMLElement | null;
};

/** `fresh: false` marks a remembered plan shown while Jira is asked again. */
type PlanEntry = { loading: boolean; plan?: QuickActionPlan; error?: string; fresh?: boolean };

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return target.closest('[contenteditable]:not([contenteditable="false"])') !== null;
}

function hasOpenOverlay(): boolean {
  return (
    document.querySelector(
      'dialog[open], [role="dialog"], [role="menu"], .menu.on, .ctx.on, .pop.on',
    ) !== null
  );
}

export function QuickActionsMenu({ ticket, onTicket, onOpenSettings }: QuickActionsMenuProps) {
  const ticketKey = ticket.issue.key;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [newPresetOpen, setNewPresetOpen] = useState(false);
  const [plans, setPlans] = useState<Record<string, PlanEntry>>({});
  const [notice, setNotice] = useState<ActionNotice | null>(null);
  const [platform, setPlatform] = useState<Platform>("macos");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const alive = useRef(true);
  const loadedPlans = useRef(new Set<string>());
  const quickActions = useQuickActions();
  const { settings } = usePotsSettings();
  const toast = useOptionalToast();

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    commands
      .appInfo()
      .then((result) => {
        if (live && alive.current && result.status === "ok") setPlatform(result.data.platform);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  const actionPresets = quickActions.presets.filter(
    (preset) => preset.showIn.actions && presetAppliesToSpace(preset, ticket.issue.spaceKey),
  );
  const actionIds = actionPresets.map((preset) => preset.id).join(",");
  const spaceKey = ticket.issue.spaceKey;
  const planKey = (presetId: string) => `${ticketKey}:${presetId}`;

  useEffect(() => {
    if (!open) return;
    const ids = actionIds === "" ? [] : actionIds.split(",");
    if (ids.length === 0) return;
    let live = true;
    for (const id of ids) {
      const key = `${ticketKey}:${id}`;
      if (loadedPlans.current.has(key)) continue;
      loadedPlans.current.add(key);
      const preset = actionPresets.find((candidate) => candidate.id === id);
      commands
        .planQuickAction(ticketKey, id)
        .then((result) => {
          if (!alive.current || !live) return;
          if (result.status === "ok") {
            if (preset) rememberPlan(ticketKey, spaceKey, preset, result.data);
            setPlans((previous) => ({
              ...previous,
              [key]: { loading: false, plan: result.data, fresh: true },
            }));
          } else {
            loadedPlans.current.delete(key);
            setPlans((previous) => ({
              ...previous,
              [key]: { loading: false, error: commandErrorMessage(result.error) },
            }));
          }
        })
        .catch((reason: unknown) => {
          if (!alive.current || !live) return;
          loadedPlans.current.delete(key);
          setPlans((previous) => ({
            ...previous,
            [key]: {
              loading: false,
              error: reason instanceof Error ? reason.message : "Something went wrong",
            },
          }));
        });
    }
    return () => {
      live = false;
    };
    // `actionPresets` follows `actionIds`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, actionIds, ticketKey]);

  const shortcut = shortcutLabel(platform, ".");
  const skipMissingFields = settings.ifMoreFields === "skip";

  const undoLast = async (key: string, undoToken: string) => {
    const result = await runCommand(() => commands.undoQuickAction(key, undoToken));
    forgetTicket(key);
    if (result.status === "ok") {
      if (result.data.ticket && alive.current) onTicket(result.data.ticket);
      toast?.show(undoSummary(result.data));
    } else {
      toast?.show(`Couldn't undo: ${commandErrorMessage(result.error)}`);
    }
  };

  const runInput = async (preset: QuickActionPreset, collected: CollectedInput) => {
    const key = ticketKey;
    setPending(null);
    setBusy(true);
    const input: QuickActionInput = {
      comment: null,
      replyType: null,
      fromSend: false,
      asks: collected.asks,
      fields: collected.fields,
      skipMissingFields,
    };
    setOpen(false);
    const result = await runCommand(() => commands.runQuickAction(key, preset.id, input));
    forgetTicket(key);
    if (!alive.current) return;
    setBusy(false);
    if (result.status !== "ok") {
      toast?.show(`Couldn't run ${preset.name}: ${commandErrorMessage(result.error)}`);
      return;
    }
    const data = result.data;
    if (data.ticket) onTicket(data.ticket);
    const undo = data.undoToken ? () => void undoLast(key, data.undoToken as string) : undefined;
    if (data.failed) {
      toast?.show(failedSummary(data), undo);
    } else {
      toast?.show(runToastText(data), undo);
    }
  };

  const choosePreset = async (preset: QuickActionPreset) => {
    if (busy) return;
    const key = ticketKey;
    const anchor = triggerRef.current;
    setOpen(false);
    setBusy(true);
    let entry = plans[planKey(preset.id)];
    // Only act on a plan checked since the menu opened.
    if (!entry?.plan || entry.fresh === false) {
      const planned = await runCommand(() => commands.planQuickAction(key, preset.id));
      if (!alive.current) return;
      if (planned.status !== "ok") {
        setBusy(false);
        toast?.show(`Couldn't check ${preset.name}: ${commandErrorMessage(planned.error)}`);
        return;
      }
      const plan = planned.data;
      const storeKey = planKey(preset.id);
      loadedPlans.current.add(storeKey);
      rememberPlan(key, spaceKey, preset, plan);
      setPlans((previous) => ({
        ...previous,
        [storeKey]: { loading: false, plan, fresh: true },
      }));
      entry = { loading: false, plan, fresh: true };
    }
    const plan = entry.plan;
    if (!plan) {
      setBusy(false);
      return;
    }
    if (settings.ifSpaceCant === "grey" && plan.blockedReason) {
      // Chosen before it was known to be unavailable: say why instead of doing nothing.
      setBusy(false);
      setNotice({
        presetName: preset.name,
        ticketKey: key,
        reason: plan.blockedReason,
        hint: "Choose a different quick action.",
      });
      return;
    }
    if (requiresInput(plan, skipMissingFields)) {
      setPending({ preset, plan, anchor });
      return;
    }
    await runInput(preset, { asks: {}, fields: {} });
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.shiftKey) return;
      if (event.key !== ".") return;
      const modifier = platform === "macos" ? event.metaKey : event.ctrlKey;
      if (!modifier) return;
      if (platform === "macos" ? event.ctrlKey : event.metaKey) return;
      if (isEditableTarget(event.target)) return;
      if (busy || hasOpenOverlay()) return;
      event.preventDefault();
      setOpen(true);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [platform, busy]);

  const closeMenu = () => setOpen(false);

  const onButtonKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowDown") return;
    event.preventDefault();
    if (!busy) setOpen(true);
  };

  return (
    <div className="qa-ctl">
      <button
        ref={triggerRef}
        type="button"
        className="fbtn qa-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-busy={busy || undefined}
        disabled={busy}
        title={`Quick actions (${shortcut})`}
        onClick={() => {
          if (busy) return;
          setOpen((current) => !current);
        }}
        onKeyDown={onButtonKeyDown}
      >
        {busy ? <Spinner /> : <Icon name="bolt" />}
        <span className="qa-label">Quick actions</span>
      </button>
      {open ? (
        <Menu
          key={quickActions.data === undefined ? "loading" : "ready"}
          open={open}
          onClose={closeMenu}
          triggerRef={triggerRef}
          label="Quick actions"
          className="qa-menu"
        >
          {quickActions.data === undefined ? (
            <div className="qa-state" aria-busy={quickActions.loading || undefined}>
              {quickActions.loading ? <Spinner /> : null}
              <span>{quickActions.error ?? "Loading presets"}</span>
            </div>
          ) : actionPresets.length === 0 ? (
            <button type="button" role="menuitem" disabled>
              No presets for this Space
            </button>
          ) : (
            actionPresets.map((preset) => {
              // Until Jira answers, show what this preset did last time.
              const remembered = cachedPlan(ticketKey, preset);
              const entry: PlanEntry | undefined =
                plans[planKey(preset.id)] ??
                (remembered ? { loading: true, plan: remembered, fresh: false } : undefined);
              const blocked = entry?.plan?.blockedReason ?? null;
              const greyed = blocked !== null && settings.ifSpaceCant === "grey";
              const planning = entry === undefined || entry.loading;
              const description = describePreset(preset, { omitReplyType: true });
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="menuitem"
                  className="qa-item"
                  disabled={greyed || busy}
                  title={entry?.error}
                  onClick={() => void choosePreset(preset)}
                >
                  <span className="qa-name">{preset.name}</span>
                  {planning ? <Spinner /> : <span aria-hidden="true" />}
                  {description !== "" ? <small>{description}</small> : null}
                  {greyed && blocked !== null ? <span className="qa-why">{blocked}</span> : null}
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
              setOpen(false);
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
              setOpen(false);
              onOpenSettings?.("actions");
            }}
          >
            Manage presets
          </button>
        </Menu>
      ) : null}
      {pending ? (
        <InputCollector
          plan={pending.plan}
          spaceKeys={[ticket.issue.spaceKey]}
          anchor={pending.anchor}
          skipMissingFields={skipMissingFields}
          onCancel={() => {
            setPending(null);
            setBusy(false);
          }}
          onSubmit={(collected) => void runInput(pending.preset, collected)}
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
            triggerRef.current?.focus();
          }}
        />
      ) : null}
    </div>
  );
}
