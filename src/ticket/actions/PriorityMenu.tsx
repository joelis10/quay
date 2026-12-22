import { useEffect, useRef, useState } from "react";
import { commands, type Priority } from "../../bindings";
import { Icon, Spinner } from "../../ui/Icon";
import { Menu } from "./Menu";
import type { ActionProps } from "./types";
import { commandErrorMessage, runCommand } from "./errors";

export function PriorityMenu({ ticket, onTicket }: ActionProps) {
  const key = ticket.issue.key;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const aliveRef = useRef(true);
  const loadSeq = useRef(0);
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<Priority[] | null>(null);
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
    void runCommand(() => commands.ticketPriorities(key)).then((result) => {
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

  const choose = async (priority: Priority) => {
    if (busy || loading) return;
    loadSeq.current += 1;
    setOpen(false);
    setOptions(null);
    setError(null);
    triggerRef.current?.focus();
    setBusy(true);
    const result = await runCommand(() => commands.setTicketPriority(key, priority.id));
    if (!aliveRef.current) return;
    setBusy(false);
    if (result.status === "ok") onTicket(result.data);
    else setError(commandErrorMessage(result.error));
  };

  const current = ticket.issue.priority ?? null;
  const pending = loading || busy;

  return (
    <div className="ta-ctl">
      <button
        ref={triggerRef}
        type="button"
        className="fbtn"
        aria-haspopup="menu"
        aria-expanded={open && options !== null}
        aria-busy={pending || undefined}
        disabled={pending}
        onClick={toggle}
      >
        <small>Priority</small>
        <span className={current ? "v" : "v muted"}>{current ? current.name : "None"}</span>
        {pending ? <Spinner /> : <Icon name="down" />}
      </button>
      {open && options !== null ? (
        <Menu open={open} onClose={closeMenu} triggerRef={triggerRef} label="Priority">
          {options.length === 0 ? (
            <button type="button" role="menuitem" disabled>
              Can't change priority
            </button>
          ) : (
            options.map((priority) => (
              <button
                key={priority.id}
                type="button"
                role="menuitem"
                onClick={() => void choose(priority)}
              >
                <span className="ta-opt-main">{priority.name}</span>
                {current?.id === priority.id ? (
                  <span className="ta-check" aria-hidden="true">
                    <Icon name="check" />
                  </span>
                ) : null}
              </button>
            ))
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
