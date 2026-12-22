import {
  useEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  commands,
  type QuickActionInput,
  type QuickActionPlan,
  type QuickActionPreset,
} from "../bindings";
import { commandErrorMessage, runCommand } from "../ticket/actions/errors";
import { Spinner } from "../ui/Icon";
import { spaceStyle } from "../ui/colour";
import { InputCollector, requiresInput } from "./InputCollector";
import { useOptionalToast } from "../shell/Toast";
import {
  describeChange,
  failedSummary,
  layoutDimensions,
  potsInOrder,
  runToastText,
  undoSummary,
} from "./model";
import { usePotsSettings } from "./usePotsSettings";
import { useQuickActions } from "./useQuickActions";
import type { PotTicket } from "./PotsHost";
import { cachedPlan, cachedSpaceBlock, forgetTicket, rememberPlan } from "./planCache";
import type { ActionNotice } from "./ActionNoticeDialog";
import "../styles/quickActions.css";

type PlanEntry = {
  loading: boolean;
  plan?: QuickActionPlan;
  error?: string;
  /** Blocked for another ticket in this Space; shown until this ticket's plan arrives. */
  provisional?: string;
  /**
   * Checked against Jira since the overlay opened. Remembered plans are only
   * shown until then; a drop always acts on a fresh one, so a Space that gains
   * the missing status or field is noticed at once.
   */
  fresh?: boolean;
};


type Collecting = {
  preset: QuickActionPreset;
  plan: QuickActionPlan;
  anchor: HTMLElement | null;
};

export type PotsOverlayProps = {
  ticket: PotTicket;
  mode: "drag" | "keyboard";
  onClose: () => void;
  /** Lets the drag source's dragend know the drop was handled. */
  onDropHandled: () => void;
  /** A drop that couldn't run: the overlay closes and the host explains why. */
  onNotice?: (notice: ActionNotice) => void;
  onOpenSettings?: (section: "actions" | "pots") => void;
};

export function PotsOverlay({
  ticket,
  mode,
  onClose,
  onDropHandled,
  onNotice,
  onOpenSettings,
}: PotsOverlayProps) {
  const quickActions = useQuickActions();
  const { settings } = usePotsSettings();
  const toast = useOptionalToast();
  const [plans, setPlans] = useState<Record<string, PlanEntry>>({});
  const [overId, setOverId] = useState<string | null>(null);
  const [collecting, setCollecting] = useState<Collecting | null>(null);
  const [runningId, setRunningId] = useState<string | null>(null);
  const alive = useRef(true);
  const gridRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  const collectingRef = useRef<Collecting | null>(null);

  const pots = potsInOrder(quickActions.presets, settings.order);
  /** This overlay's answer from Jira, or until then what was remembered. */
  const entryFor = (preset: QuickActionPreset): PlanEntry | undefined => {
    const own = plans[preset.id];
    if (own) return own;
    const plan = cachedPlan(ticket.key, preset);
    if (plan) return { loading: true, plan, fresh: false };
    const block = cachedSpaceBlock(ticket.spaceKey, preset);
    return block ? { loading: true, provisional: block } : undefined;
  };
  const potIds = pots.map((preset) => preset.id).join(",");
  const { rows, cols } = layoutDimensions(settings.layout);
  const skipMissingFields = settings.ifMoreFields === "skip";

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    closeRef.current = onClose;
  });

  useEffect(() => {
    collectingRef.current = collecting;
  });

  useEffect(() => {
    if (pots.length === 0) return;
    let live = true;
    for (const preset of pots) {
      const id = preset.id;
      commands
        .planQuickAction(ticket.key, id)
        .then((result) => {
          if (!alive.current || !live) return;
          if (result.status === "ok") {
            rememberPlan(ticket.key, ticket.spaceKey, preset, result.data);
            setPlans((previous) => ({
              ...previous,
              [id]: { loading: false, plan: result.data, fresh: true },
            }));
          } else {
            setPlans((previous) => ({
              ...previous,
              [id]: { loading: false, error: commandErrorMessage(result.error) },
            }));
          }
        })
        .catch((reason: unknown) => {
          if (!alive.current || !live) return;
          setPlans((previous) => ({
            ...previous,
            [id]: {
              loading: false,
              error: reason instanceof Error ? reason.message : "Something went wrong",
            },
          }));
        });
    }
    return () => {
      live = false;
    };
    // `pots` follows `potIds`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticket.key, ticket.spaceKey, potIds]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (collectingRef.current !== null) return;
      event.preventDefault();
      closeRef.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (mode !== "keyboard" || collecting) return;
    const grid = gridRef.current;
    if (!grid) return;
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      grid.contains(active) &&
      active.getAttribute("aria-disabled") !== "true"
    ) {
      return;
    }
    grid.querySelector<HTMLElement>(".pot:not(.off)")?.focus();
  }, [mode, pots.length, plans, collecting]);

  const undoLast = async (ticketKey: string, undoToken: string) => {
    const result = await runCommand(() => commands.undoQuickAction(ticketKey, undoToken));
    forgetTicket(ticketKey);
    if (result.status === "ok") {
      toast?.show(undoSummary(result.data));
    } else {
      toast?.show(`Couldn't undo: ${commandErrorMessage(result.error)}`);
    }
  };

  const runPreset = async (preset: QuickActionPreset, input: QuickActionInput) => {
    const ticketKey = ticket.key;
    setCollecting(null);
    setRunningId(preset.id);
    setOverId(null);
    const result = await runCommand(() => commands.runQuickAction(ticketKey, preset.id, input));
    forgetTicket(ticketKey);
    if (result.status === "ok") {
      const data = result.data;
      const undo = data.undoToken
        ? () => void undoLast(ticketKey, data.undoToken as string)
        : undefined;
      if (data.failed) {
        toast?.show(failedSummary(data), undo);
      } else {
        toast?.show(runToastText(data), undo);
      }
    } else {
      toast?.show(`Couldn't run ${preset.name}: ${commandErrorMessage(result.error)}`);
    }
    if (alive.current) {
      setRunningId(null);
      closeRef.current();
    }
  };

  const proceed = (preset: QuickActionPreset, plan: QuickActionPlan, anchor: HTMLElement | null) => {
    if (settings.ifSpaceCant === "grey" && plan.blockedReason) {
      // Dropped before the pot was known to be unavailable: close and say why.
      onClose();
      onNotice?.({
        presetName: preset.name,
        ticketKey: ticket.key,
        reason: plan.blockedReason,
        hint: "Try dragging the ticket again, into a different pot.",
      });
      return;
    }
    if (requiresInput(plan, skipMissingFields)) {
      setCollecting({ preset, plan, anchor });
      return;
    }
    void runPreset(preset, {
      comment: null,
      replyType: null,
      fromSend: false,
      asks: {},
      fields: {},
      skipMissingFields,
    });
  };

  const activatePot = async (preset: QuickActionPreset, anchor: HTMLElement | null) => {
    if (runningId !== null || collecting !== null) return;
    const entry = plans[preset.id];
    if (entry?.plan && entry.fresh) {
      proceed(preset, entry.plan, anchor);
      return;
    }
    // Dropped while the pot was still being worked out: wait for it here.
    setRunningId(preset.id);
    try {
      const result = await commands.planQuickAction(ticket.key, preset.id);
      if (!alive.current) return;
      setRunningId(null);
      if (result.status !== "ok") {
        onClose();
        toast?.show(`Couldn't use ${preset.name}: ${commandErrorMessage(result.error)}`);
        return;
      }
      const plan = result.data;
      rememberPlan(ticket.key, ticket.spaceKey, preset, plan);
      setPlans((previous) => ({
        ...previous,
        [preset.id]: { loading: false, plan, fresh: true },
      }));
      proceed(preset, plan, anchor);
    } catch (reason: unknown) {
      if (!alive.current) return;
      setRunningId(null);
      onClose();
      toast?.show(reason instanceof Error ? reason.message : "Something went wrong");
    }
  };

  const onRootKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (mode !== "keyboard" || collecting !== null || runningId !== null) return;
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    const potEls = Array.from(gridRef.current?.querySelectorAll<HTMLElement>(".pot:not(.off)") ?? []);
    if (potEls.length === 0) return;
    event.preventDefault();
    const current = potEls.indexOf(document.activeElement as HTMLElement);
    const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
    let next: number;
    if (forward) next = current < 0 ? 0 : (current + 1) % potEls.length;
    else next = current <= 0 ? potEls.length - 1 : current - 1;
    potEls[next]?.focus();
  };

  const onPotDragOver = (event: ReactDragEvent<HTMLDivElement>, preset: QuickActionPreset, greyed: boolean) => {
    if (runningId !== null || collecting !== null) return;
    // Greyed pots take drops too: the drop waits for a fresh check, then
    // runs or explains why it can't, instead of the overlay just closing.
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    const over = greyed ? null : preset.id;
    if (overId !== over) setOverId(over);
  };

  const onPotDrop = (event: ReactDragEvent<HTMLDivElement>, preset: QuickActionPreset) => {
    if (runningId !== null || collecting !== null) return;
    event.preventDefault();
    event.stopPropagation();
    const anchor = event.currentTarget;
    setOverId(null);
    onDropHandled();
    void activatePot(preset, anchor);
  };

  const editPots = () => {
    onClose();
    onOpenSettings?.("pots");
  };

  return (
    <div
      className="pots on"
      role="dialog"
      aria-modal="true"
      aria-label="Drop to update"
      onKeyDown={onRootKeyDown}
    >
      <div className="pots-head">
        <h2>Drop to update</h2>
        <span className="carry">
          <span className="key" style={spaceStyle(ticket.colour ?? "#6b7480")}>
            {ticket.key}
          </span>
          <span>{ticket.summary}</span>
        </span>
        <button
          type="button"
          className="linkbtn pots-edit"
          disabled={!onOpenSettings}
          onClick={editPots}
        >
          Edit pots
        </button>
      </div>

      <div
        className="pots-grid"
        ref={gridRef}
        style={{
          gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
          gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
        }}
      >
        {pots.length === 0 ? <p className="pots-empty">No pots yet</p> : null}
        {pots.map((preset) => {
          const entry = entryFor(preset);
          const plan = entry?.plan;
          const blocked = plan?.blockedReason ?? entry?.provisional ?? null;
          const greyed = blocked !== null && settings.ifSpaceCant === "grey";
          const running = runningId === preset.id;
          const planning = entry === undefined || entry.loading;
          const busy = running || runningId !== null;
          const changes = preset.changes.filter((change) => change.kind !== "replyType");
          const className =
            "pot" +
            (greyed ? " off" : "") +
            (overId === preset.id && !greyed ? " over" : "") +
            (running ? " running" : "");
          return (
            <div
              key={preset.id}
              className={className}
              data-pot={preset.id}
              role="button"
              tabIndex={mode === "keyboard" && !greyed && runningId === null ? 0 : -1}
              aria-disabled={greyed || busy || undefined}
              title={entry?.error ?? undefined}
              onDragOver={(event) => onPotDragOver(event, preset, greyed)}
              onDragLeave={() => {
                if (overId === preset.id) setOverId(null);
              }}
              onDrop={(event) => onPotDrop(event, preset)}
              onClick={(event) => {
                if (mode !== "keyboard" || greyed || busy || collecting !== null) return;
                void activatePot(preset, event.currentTarget);
              }}
              onKeyDown={(event) => {
                if (mode !== "keyboard" || greyed || busy || collecting !== null) return;
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                void activatePot(preset, event.currentTarget);
              }}
            >
              {planning || running ? (
                <span className="pot-spin" aria-hidden="true">
                  <Spinner />
                </span>
              ) : null}
              <h3 title={preset.name}>{preset.name}</h3>
              <ul>
                {changes.map((change, index) => (
                  <li key={index} title={describeChange(change)}>
                    {describeChange(change)}
                  </li>
                ))}
              </ul>
              {greyed && blocked !== null ? <span className="why">{blocked}</span> : null}
            </div>
          );
        })}
      </div>

      <p className="pots-foot">
        <kbd>Esc</kbd> to cancel
      </p>

      {collecting ? (
        <InputCollector
          plan={collecting.plan}
          spaceKeys={[ticket.spaceKey]}
          anchor={collecting.anchor}
          skipMissingFields={skipMissingFields}
          onCancel={() => {
            setCollecting(null);
            onClose();
          }}
          onSubmit={(collected) => {
            const current = collecting;
            setCollecting(null);
            void runPreset(current.preset, {
              comment: null,
              replyType: null,
              fromSend: false,
              asks: collected.asks,
              fields: collected.fields,
              skipMissingFields,
            });
          }}
        />
      ) : null}
    </div>
  );
}
