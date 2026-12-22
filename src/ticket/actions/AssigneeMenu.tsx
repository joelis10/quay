import { Avatar } from "../../ui/Avatar";
import { useEffect, useRef, useState } from "react";
import { commands, type UserRef } from "../../bindings";
import { Icon, Spinner } from "../../ui/Icon";
import { Menu } from "./Menu";
import type { ActionProps } from "./types";
import { initials } from "./display";
import { commandErrorMessage, runCommand } from "./errors";

type AssigneeMenuProps = ActionProps & { me: string };

const SEARCH_DEBOUNCE_MS = 250;

export function AssigneeMenu({ ticket, onTicket, me }: AssigneeMenuProps) {
  const key = ticket.issue.key;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const aliveRef = useRef(true);
  const searchSeq = useRef(0);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [users, setUsers] = useState<UserRef[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [opening, setOpening] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const seq = ++searchSeq.current;
    let live = true;
    const timer = setTimeout(() => {
      void runCommand(() => commands.assignableUsers(key, query)).then((result) => {
        if (!live || !aliveRef.current || seq !== searchSeq.current) return;
        setSearching(false);
        setOpening(false);
        if (result.status === "ok") {
          setUsers(result.data);
        } else {
          setUsers([]);
          setSearchError(commandErrorMessage(result.error));
        }
      });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [open, key, query]);

  const closeMenu = () => {
    searchSeq.current += 1;
    setOpen(false);
    setQuery("");
    setUsers(null);
    setSearching(false);
    setOpening(false);
    setSearchError(null);
  };

  const toggle = () => {
    if (busy || opening) return;
    setError(null);
    if (open) {
      closeMenu();
      return;
    }
    searchSeq.current += 1;
    setQuery("");
    setUsers(null);
    setSearching(true);
    setOpening(true);
    setSearchError(null);
    setOpen(true);
  };

  const assign = async (accountId: string | null) => {
    if (busy) return;
    closeMenu();
    setError(null);
    triggerRef.current?.focus();
    setBusy(true);
    const result = await runCommand(() => commands.assignTicket(key, accountId));
    if (!aliveRef.current) return;
    setBusy(false);
    if (result.status === "ok") onTicket(result.data);
    else setError(commandErrorMessage(result.error));
  };

  const assignee = ticket.issue.assignee ?? null;
  const value = !assignee
    ? "Unassigned"
    : assignee.accountId === me
      ? "You"
      : assignee.displayName;
  const pending = busy || opening;

  return (
    <div className="ta-ctl">
      <button
        ref={triggerRef}
        type="button"
        className="fbtn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-busy={pending || undefined}
        disabled={pending}
        onClick={toggle}
      >
        <small>Assignee</small>
        {!assignee ? (
          <span className="av empty" aria-hidden="true" />
        ) : assignee.accountId === me ? (
          <Avatar className="av me" label="ME" url={assignee.avatarUrl} />
        ) : (
          <Avatar label={initials(assignee.displayName)} url={assignee.avatarUrl} />
        )}
        <span className="v">{value}</span>
        {pending ? <Spinner /> : <Icon name="down" />}
      </button>
      {open ? (
        <Menu open={open} onClose={closeMenu} triggerRef={triggerRef} label="Assignee">
          <div className="ta-search-wrap">
            {searching ? <Spinner /> : <Icon name="search" />}
            <input
              className="inp ta-search"
              type="text"
              aria-label="Search people"
              placeholder="Search people"
              autoFocus
              data-autofocus="true"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setSearching(true);
                setSearchError(null);
              }}
            />
          </div>
          {searchError !== null ? (
            <span className="tag warn ta-search-error" role="alert">
              {searchError}
            </span>
          ) : null}
          {assignee?.accountId !== me ? (
            <button type="button" role="menuitem" onClick={() => void assign(me)}>
              <span className="ta-opt-main">Assign to me</span>
            </button>
          ) : null}
          {assignee ? (
            <button type="button" role="menuitem" onClick={() => void assign(null)}>
              <span className="ta-opt-main">Unassigned</span>
            </button>
          ) : null}
          {searching && users === null ? (
            <div className="ta-search-state">
              <Spinner />
              <span className="sr">Searching</span>
            </div>
          ) : null}
          {users?.map((user) => (
            <button
              key={user.accountId}
              type="button"
              role="menuitem"
              onClick={() => void assign(user.accountId)}
            >
              <span className="ta-opt-main">
                <Avatar
                  className={user.accountId === me ? "av me" : "av"}
                  label={user.accountId === me ? "ME" : initials(user.displayName)}
                  url={user.avatarUrl}
                />
                {user.displayName}
              </span>
            </button>
          ))}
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
