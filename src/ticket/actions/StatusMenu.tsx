import { useEffect, useRef, useState, type CSSProperties } from "react";
import { commands, type Transition } from "../../bindings";
import { Icon, Spinner } from "../../ui/Icon";
import { Menu } from "./Menu";
import type { ActionProps } from "./types";
import { categoryColour } from "./display";
import { commandErrorMessage, runCommand } from "./errors";
import { sortByName } from "../../ui/format";

export function StatusMenu({ ticket, onTicket }: ActionProps) {
  const key = ticket.issue.key;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const aliveRef = useRef(true);
  const loadSeq = useRef(0);
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<Transition[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const closeMenu = () => {
    loadSeq.current += 1;
    setOpen(false);
    setLoading(false);
    setOptions(null);
  };

  const toggle = () => {
    if (loading || busy) return;
    setError(null);
    if (open) {
      closeMenu();
      return;
    }
    setOpen(true);
    setLoading(true);
    setOptions(null);
    const seq = ++loadSeq.current;
    void runCommand(() => commands.ticketTransitions(key)).then((result) => {
      if (!aliveRef.current || seq !== loadSeq.current) return;
      setLoading(false);
      if (result.status === "ok") {
        setOptions(result.data);
      } else {
        setOpen(false);
        setOptions(null);
        setError(commandErrorMessage(result.error));
      }
    });
  };

  const choose = async (transition: Transition) => {
    if (busy || loading) return;
    loadSeq.current += 1;
    setOpen(false);
    setOptions(null);
    setError(null);
    triggerRef.current?.focus();
    setBusy(true);
    if (transition.hasScreen) {
      const result = await runCommand(() => commands.openInJira(key));
      if (!aliveRef.current) return;
      setBusy(false);
      if (result.status !== "ok") setError(commandErrorMessage(result.error));
      return;
    }
    const result = await runCommand(() => commands.transitionTicket(key, transition.id));
    if (!aliveRef.current) return;
    setBusy(false);
    if (result.status === "ok") onTicket(result.data);
    else setError(commandErrorMessage(result.error));
  };

  const pending = loading || busy;

  return (
    <div className="ta-ctl">
      <button
        ref={triggerRef}
        type="button"
        className="fbtn st"
        aria-haspopup="menu"
        aria-expanded={open && options !== null}
        aria-busy={pending || undefined}
        disabled={pending}
        onClick={toggle}
      >
        <span className="v">{ticket.issue.status.name}</span>
        {pending ? <Spinner /> : <Icon name="down" />}
      </button>
      {open && options !== null ? (
        <Menu open={open} onClose={closeMenu} triggerRef={triggerRef} label="Status">
          {options.length === 0 ? (
            <button type="button" role="menuitem" disabled>
              No transitions
            </button>
          ) : (
            sortByName(options, (transition) => transition.to.name).map((transition) => {
              const current =
                transition.to.id === ticket.issue.status.id ||
                transition.to.name === ticket.issue.status.name;
              return (
                <button
                  key={transition.id}
                  type="button"
                  role="menuitem"
                  className={`ta-opt ta-cat-${transition.to.category.toLowerCase()}`}
                  style={{ "--sc": categoryColour(transition.to.category) } as CSSProperties}
                  aria-current={current ? "true" : undefined}
                  onClick={() => void choose(transition)}
                >
                  <span className="ta-opt-main">
                    <span>{transition.to.name}</span>
                    {current ? (
                      <span className="ta-check" aria-hidden="true">
                        <Icon name="check" />
                      </span>
                    ) : null}
                  </span>
                  {transition.hasScreen ? <span className="ta-hint">Open in Jira</span> : null}
                  {transition.name !== transition.to.name ? (
                    <small className="muted">{transition.name}</small>
                  ) : null}
                </button>
              );
            })
          )}
        </Menu>
      ) : null}
      {error !== null ? (
        <span className="tag warn" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}
