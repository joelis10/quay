import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { commands, type UserRef } from "../bindings";
import { errorText } from "../data/hooks";
import { initials } from "../ticket/actions/display";
import { Icon, Spinner } from "../ui/Icon";

const SEARCH_DEBOUNCE_MS = 250;

export type PeoplePickerProps = {
  spaceKeys: string[];
  onPick: (user: UserRef) => void;
  onCancel?: () => void;
  placeholder?: string;
  autoFocus?: boolean;
  selectedIds?: string[];
  className?: string;
};

/** People search as you type. A spinner replaces the search icon while loading. */
export function PeoplePicker({
  spaceKeys,
  onPick,
  onCancel,
  placeholder = "Search people",
  autoFocus = true,
  selectedIds = [],
  className,
}: PeoplePickerProps) {
  const [query, setQuery] = useState("");
  const [users, setUsers] = useState<UserRef[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const seq = useRef(0);
  const alive = useRef(true);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const keyString = spaceKeys.join(",");
  const selectedString = selectedIds.join(",");

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      seq.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!autoFocus) return;
    inputRef.current?.focus();
  }, [autoFocus]);

  useEffect(() => {
    const current = ++seq.current;
    let live = true;
    const keys = keyString === "" ? [] : keyString.split(",");
    const excluded = new Set(
      selectedString === "" ? [] : selectedString.split(","),
    );
    const timer = setTimeout(
      () => {
        setLoading(true);
        setError(null);
        commands
          .quickActionPeople(query.trim(), keys)
          .then((result) => {
            if (!alive.current || !live || current !== seq.current) return;
            setLoading(false);
            if (result.status === "ok") {
              const list = result.data.filter(
                (user) => !excluded.has(user.accountId),
              );
              setUsers(list);
              setActive(0);
              setError(null);
            } else {
              setUsers([]);
              setError(errorText(result.error));
            }
          })
          .catch((reason: unknown) => {
            if (!alive.current || !live || current !== seq.current) return;
            setLoading(false);
            setUsers([]);
            setError(
              reason instanceof Error ? reason.message : "Something went wrong",
            );
          });
      },
      query.trim() === "" ? 0 : SEARCH_DEBOUNCE_MS,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, keyString, selectedString]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!users || users.length === 0) return;
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setActive((index) => (index + delta + users.length) % users.length);
      return;
    }
    if (event.key === "Enter") {
      const user = users?.[active];
      if (user) {
        event.preventDefault();
        onPick(user);
      }
      return;
    }
    if (event.key === "Escape") {
      if (onCancel) {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }
    }
  };

  return (
    <div className={"people-picker" + (className ? ` ${className}` : "")}>
      <div className="people-search">
        {loading ? <Spinner /> : <Icon name="search" />}
        <input
          ref={inputRef}
          className="inp people-input"
          type="search"
          aria-label={placeholder}
          placeholder={placeholder}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          aria-busy={loading || undefined}
          aria-controls={listId}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setLoading(true);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      {error !== null ? (
        <span className="tag warn people-error" role="alert">
          {error}
        </span>
      ) : null}
      <ul
        className="people-list"
        id={listId}
        role="listbox"
        aria-label="People"
      >
        {users?.map((user, index) => (
          <li key={user.accountId}>
            <button
              type="button"
              role="option"
              aria-selected={index === active}
              className={index === active ? "people-opt on" : "people-opt"}
              onMouseEnter={() => setActive(index)}
              onClick={() => onPick(user)}
            >
              {user.avatarUrl ? (
                <img className="av" src={user.avatarUrl} alt="" />
              ) : (
                <span className="av" aria-hidden="true">
                  {initials(user.displayName)}
                </span>
              )}
              <span className="people-name">{user.displayName}</span>
            </button>
          </li>
        ))}
        {users !== null && users.length === 0 && !loading ? (
          <li className="people-empty" role="presentation">
            {query.trim() === "" ? "Type a name to search" : "No people found"}
          </li>
        ) : null}
      </ul>
    </div>
  );
}

export type PeoplePickerDialogProps = {
  title: string;
  spaceKeys: string[];
  selectedIds?: string[];
  /** Control that opened the dialog; focus returns here when it closes. */
  returnFocusTo?: HTMLElement | null;
  onPick: (user: UserRef) => void;
  onCancel: () => void;
};

/**
 * A small modal stacked above the preset editor. Esc, a backdrop press or
 * Cancel closes only this dialog and returns focus to the control that opened it.
 */
export function PeoplePickerDialog({
  title,
  spaceKeys,
  selectedIds = [],
  returnFocusTo = null,
  onPick,
  onCancel,
}: PeoplePickerDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const [fallbackOpener] = useState<HTMLElement | null>(() =>
    typeof document !== "undefined" &&
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  const opener = returnFocusTo ?? fallbackOpener;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") {
      try {
        if (!dialog.open) dialog.showModal();
      } catch {
        dialog.setAttribute("open", "");
      }
    }
    if (!dialog.open) dialog.setAttribute("open", "");
    return () => {
      try {
        if (dialog.open && typeof dialog.close === "function") dialog.close();
      } catch {
        // Already closed.
      }
      dialog.removeAttribute("open");
      if (opener && opener.isConnected) {
        try {
          opener.focus();
        } catch {
          // The opener may have been removed while the dialog was open.
        }
      }
    };
  }, [opener]);

  return (
    <dialog
      ref={dialogRef}
      className="dlg people-dlg"
      aria-labelledby={headingId}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) event.preventDefault();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <div className="dlg-h">
        <h2 id={headingId}>{title}</h2>
      </div>
      <div className="dlg-b people-dlg-body">
        <PeoplePicker
          spaceKeys={spaceKeys}
          selectedIds={selectedIds}
          onPick={onPick}
          onCancel={onCancel}
        />
      </div>
      <div className="dlg-f">
        <p />
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </dialog>
  );
}
