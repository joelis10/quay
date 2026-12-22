import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  commands,
  type JumpSearchResult,
  type JumpSearchSpace,
  type JumpSearchTicket,
  type Platform,
} from "../bindings";
import { Icon, Spinner } from "../ui/Icon";
import { SpaceLogo } from "../ui/SpaceLogo";
import { useSpaceLogos } from "../ui/spaceLogos";
import { spaceStyle } from "../ui/colour";
import { shortcutLabel } from "../ui/format";
import {
  buildJumpOptions,
  optionIdentity,
  type JumpOption,
  type JumpOptions,
} from "./jump";
import "../styles/jumpSearch.css";

const TICKET_LIMIT = 8;
const SPACE_LIMIT = 4;
const REMOTE_DEBOUNCE_MS = 250;

type JumpSearchProps = {
  activeId: string;
  platform: Platform;
  collapsed?: boolean;
  onSelect: (id: string) => void;
  onSearch?: () => void;
};

type ResultsState = {
  query: string;
  data: JumpSearchResult;
};

type RemoteState = {
  query: string;
  tickets: JumpSearchTicket[];
};

function insideRichTextEditor(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.closest(
      '[contenteditable]:not([contenteditable="false"]), .ProseMirror, .composer-input',
    ) !== null
  );
}

function hasOpenOverlay(): boolean {
  return (
    document.querySelector(
      'dialog[open], [role="dialog"], .menu.on, .ctx.on, .pop.on',
    ) !== null
  );
}

function currentSpaceOf(activeId: string): string | null {
  if (activeId.startsWith("space:")) {
    const key = activeId.slice("space:".length).trim();
    return key || null;
  }
  if (activeId.startsWith("ticket:")) {
    const key = activeId.slice("ticket:".length);
    const dash = key.lastIndexOf("-");
    if (dash > 0) return key.slice(0, dash);
  }
  return null;
}

function JumpSpaceRow({ space }: { space: JumpSearchSpace }) {
  const logos = useSpaceLogos();
  const style = spaceStyle(space.colour ?? "var(--text-3)");
  const letter = space.name.trim().slice(0, 1).toUpperCase() || "?";
  return (
    <>
      <span className="jump-lead" style={style}>
        {logos[space.key] ? (
          <SpaceLogo
            className="side-logo jump-space-logo"
            spaceKey={space.key}
            fallback={letter}
          />
        ) : (
          <span className="swatch jump-space-dot" />
        )}
      </span>
      <span className="jump-space-name" title={space.name}>
        {space.name}
      </span>
    </>
  );
}

function JumpOptionContent({ option }: { option: JumpOption }) {
  if (option.kind === "open") {
    return (
      <span className="jump-open-label">
        Open <span className="key">{option.key}</span>
      </span>
    );
  }
  if (option.kind === "space") {
    return <JumpSpaceRow space={option.space} />;
  }
  const ticket: JumpSearchTicket = option.ticket;
  return (
    <>
      <span className="key jump-key" style={spaceStyle(ticket.spaceColour ?? "var(--text-3)")}>
        {ticket.key}
      </span>
      <span className="jump-summary" title={ticket.summary}>
        {ticket.summary}
      </span>
      <span className="jump-status" title={ticket.status.name}>
        {ticket.status.name}
      </span>
    </>
  );
}

function JumpOptionRow({
  option,
  index,
  active,
  onHover,
  onChoose,
}: {
  option: JumpOption;
  index: number;
  active: boolean;
  onHover: (index: number) => void;
  onChoose: (option: JumpOption) => void;
}) {
  return (
    <div
      id={option.id}
      role="option"
      aria-selected={active}
      className={
        "jump-opt" +
        (option.kind === "open" ? " open" : "") +
        (option.kind === "space" ? " space" : "") +
        (active ? " active" : "")
      }
      onMouseDown={(event) => event.preventDefault()}
      onMouseEnter={() => onHover(index)}
      onClick={() => onChoose(option)}
    >
      <JumpOptionContent option={option} />
    </div>
  );
}

export function JumpSearch({
  activeId,
  platform,
  collapsed = false,
  onSelect,
  onSearch,
}: JumpSearchProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<ResultsState | null>(null);
  const [remote, setRemote] = useState<RemoteState | null>(null);
  const [remotePending, setRemotePending] = useState(false);
  const [activeKey, setActiveKey] = useState<string | null>(null);

  const anchorRef = useRef<HTMLDivElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const aliveRef = useRef(true);
  const seqRef = useRef(0);
  const remoteSeqRef = useRef(0);
  const remoteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restoreFocusRef = useRef(false);
  const wasOpenRef = useRef(false);

  const currentSpace = useMemo(() => currentSpaceOf(activeId), [activeId]);
  const trimmed = query.trim();
  const listboxId = `jump-list-${useId().replace(/:/g, "")}`;
  const searchShortcut = shortcutLabel(platform, "K");
  const searchTitle = `Jump to ticket or Space (${searchShortcut})`;

  const options: JumpOptions | null = useMemo(() => {
    const local = results && results.query === trimmed ? results.data : null;
    const remoteList = remote && remote.query === trimmed ? remote.tickets : null;
    if (!local && !remoteList) return null;
    return buildJumpOptions(
      trimmed,
      local ?? { tickets: [], spaces: [] },
      remoteList ?? [],
    );
  }, [results, remote, trimmed]);
  const activeOption = options
    ? (options.flat.find((option) => optionIdentity(option) === activeKey) ??
      (activeKey === null ? (options.flat[0] ?? null) : null))
    : null;
  const showPanel = open && trimmed.length > 0 && options !== null;
  const empty = options !== null && options.flat.length === 0;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      seqRef.current += 1;
      remoteSeqRef.current += 1;
      if (remoteTimerRef.current !== null) {
        clearTimeout(remoteTimerRef.current);
        remoteTimerRef.current = null;
      }
    };
  }, []);

  // Position the fixed layer over the sidebar slot. It only changes when the
  // window or the shared header height changes.
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const layer = layerRef.current;
    if (!anchor || !layer) return;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) {
        layer.style.left = `${rect.left}px`;
        layer.style.top = `${rect.top}px`;
      }
    };
    place();
    window.addEventListener("resize", place);
    let observer: ResizeObserver | null = null;
    const header = document.querySelector(".apphead");
    if (typeof ResizeObserver !== "undefined" && header) {
      observer = new ResizeObserver(place);
      observer.observe(header);
    }
    return () => {
      window.removeEventListener("resize", place);
      observer?.disconnect();
    };
  }, []);

  const clearRemote = useCallback(() => {
    if (remoteTimerRef.current !== null) {
      clearTimeout(remoteTimerRef.current);
      remoteTimerRef.current = null;
    }
    remoteSeqRef.current += 1;
    setRemote(null);
    setRemotePending(false);
  }, []);

  const close = useCallback(
    (restoreFocus: boolean) => {
      restoreFocusRef.current = restoreFocus;
      seqRef.current += 1;
      clearRemote();
      setOpen(false);
      setQuery("");
      setResults(null);
      setActiveKey(null);
    },
    [clearRemote],
  );

  // Focus the field when it opens and return focus to the closed search
  // trigger when asked (Escape or choosing a result), never on Tab or clicks.
  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      inputRef.current?.focus();
      return;
    }
    if (!wasOpenRef.current) return;
    wasOpenRef.current = false;
    if (restoreFocusRef.current) {
      restoreFocusRef.current = false;
      searchRef.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && layerRef.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [open, close]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "k") return;
      const modifier =
        platform === "macos"
          ? event.metaKey && !event.ctrlKey
          : event.ctrlKey && !event.metaKey;
      if (!modifier) return;
      if (insideRichTextEditor(event.target)) return;
      if (hasOpenOverlay()) return;
      event.preventDefault();
      if (open) {
        inputRef.current?.focus();
        inputRef.current?.select();
      } else {
        setOpen(true);
        onSearch?.();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [platform, open, onSearch]);

  const openSearch = useCallback(() => {
    if (open) {
      inputRef.current?.focus();
      inputRef.current?.select();
      return;
    }
    setOpen(true);
    onSearch?.();
  }, [open, onSearch]);

  const runSearch = (value: string) => {
    const term = value.trim();
    const seq = ++seqRef.current;
    if (!term) {
      setResults(null);
      setActiveKey(null);
      return;
    }
    commands
      .searchJump(term, TICKET_LIMIT, SPACE_LIMIT, currentSpace)
      .then((result) => {
        if (!aliveRef.current || seq !== seqRef.current) return;
        const data: JumpSearchResult =
          result.status === "ok" ? result.data : { tickets: [], spaces: [] };
        setResults({ query: term, data });
        const first = buildJumpOptions(term, data).flat[0];
        setActiveKey((current) => current ?? (first ? optionIdentity(first) : null));
      })
      .catch(() => {
        if (!aliveRef.current || seq !== seqRef.current) return;
        setResults({ query: term, data: { tickets: [], spaces: [] } });
        setActiveKey(null);
      });
  };

  const scheduleRemote = (term: string) => {
    if (remoteTimerRef.current !== null) {
      clearTimeout(remoteTimerRef.current);
      remoteTimerRef.current = null;
    }
    const seq = ++remoteSeqRef.current;
    remoteTimerRef.current = setTimeout(() => {
      remoteTimerRef.current = null;
      if (!aliveRef.current || seq !== remoteSeqRef.current) return;
      setRemotePending(true);
      commands
        .searchJumpRemote(term)
        .then((result) => {
          if (!aliveRef.current || seq !== remoteSeqRef.current) return;
          setRemotePending(false);
          if (result.status === "ok" && result.data.length > 0) {
            setRemote({ query: term, tickets: result.data });
            const first = result.data[0];
            setActiveKey(
              (current) => current ?? (first ? `ticket:${first.key.toUpperCase()}` : null),
            );
          }
        })
        .catch(() => {
          if (!aliveRef.current || seq !== remoteSeqRef.current) return;
          setRemotePending(false);
        });
    }, REMOTE_DEBOUNCE_MS);
  };

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const value = event.target.value;
    setQuery(value);
    setResults(null);
    setActiveKey(null);
    clearRemote();
    runSearch(value);
    const term = value.trim();
    if (term) scheduleRemote(term);
  };

  const choose = (option: JumpOption) => {
    restoreFocusRef.current = true;
    close(true);
    onSelect(
      option.kind === "space" ? `space:${option.key}` : `ticket:${option.key}`,
    );
  };

  const moveActive = (delta: number) => {
    if (!options || options.flat.length === 0) return;
    const total = options.flat.length;
    const current = activeOption
      ? options.flat.findIndex(
          (option) => optionIdentity(option) === optionIdentity(activeOption),
        )
      : -1;
    const nextIndex =
      current < 0 ? (delta > 0 ? 0 : total - 1) : (current + delta + total) % total;
    const next = options.flat[nextIndex];
    if (next) setActiveKey(optionIdentity(next));
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveActive(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveActive(-1);
      return;
    }
    if (event.key === "Enter") {
      if (!activeOption || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
        return;
      }
      event.preventDefault();
      choose(activeOption);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (query.length > 0) {
        seqRef.current += 1;
        clearRemote();
        setQuery("");
        setResults(null);
        setActiveKey(null);
        inputRef.current?.focus();
      } else {
        close(true);
      }
    }
  };

  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null;
    if (next && layerRef.current?.contains(next)) return;
    if (next) close(false);
  };

  const renderRow = (option: JumpOption, index: number) => (
    <JumpOptionRow
      key={option.id}
      option={option}
      index={index}
      active={activeOption ? optionIdentity(activeOption) === optionIdentity(option) : false}
      onHover={() => setActiveKey(optionIdentity(option))}
      onChoose={choose}
    />
  );

  return (
    <div className="side-top" ref={anchorRef}>
      <div className={"jump-layer" + (open ? " open" : "")} ref={layerRef} onBlur={handleBlur}>
        <div
          ref={searchRef}
          className={"side-search" + (open ? " open" : "")}
          role={open ? undefined : "button"}
          tabIndex={open ? undefined : 0}
          title={!open && collapsed ? searchTitle : undefined}
          aria-label={!open && collapsed ? searchTitle : undefined}
          onClick={() => {
            if (open) inputRef.current?.focus();
            else openSearch();
          }}
          onKeyDown={(event) => {
            if (open) return;
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            openSearch();
          }}
        >
          {remotePending ? <Spinner /> : <Icon name="search" />}
          {open ? (
            <input
              ref={inputRef}
              className="jump-input"
              type="text"
              role="combobox"
              aria-label="Jump to ticket or Space"
              aria-autocomplete="list"
              aria-busy={remotePending ? "true" : undefined}
              aria-expanded={showPanel}
              aria-controls={showPanel ? listboxId : undefined}
              aria-activedescendant={showPanel && activeOption ? activeOption.id : undefined}
              placeholder="Jump to ticket or Space"
              value={query}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              onChange={handleChange}
              onKeyDown={handleKeyDown}
            />
          ) : (
            <>
              <span className="side-search-text">Jump to ticket or Space</span>
              <kbd>{searchShortcut}</kbd>
            </>
          )}
        </div>
        {open && showPanel && options ? (
          <div
            className="jump-panel"
            id={listboxId}
            role="listbox"
            aria-label="Search results"
          >
            {options.tickets.length > 0 ? (
              <div
                className="jump-group"
                role="group"
                aria-labelledby="jump-tickets-heading"
              >
                <div
                  className="jump-group-title"
                  id="jump-tickets-heading"
                  role="presentation"
                >
                  Tickets
                </div>
                {options.tickets.map((option, index) => renderRow(option, index))}
              </div>
            ) : null}
            {options.spaces.length > 0 ? (
              <div
                className="jump-group"
                role="group"
                aria-labelledby="jump-spaces-heading"
              >
                <div
                  className="jump-group-title"
                  id="jump-spaces-heading"
                  role="presentation"
                >
                  Spaces
                </div>
                {options.spaces.map((option, index) =>
                  renderRow(option, options.tickets.length + index),
                )}
              </div>
            ) : null}
            {empty ? (
              <div className="jump-empty" role="status">
                No matches
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
