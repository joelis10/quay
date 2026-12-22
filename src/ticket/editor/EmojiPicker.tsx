import { useEffect, useMemo, useRef, useState } from "react";
import {
  entriesByGroup,
  loadEmojiCatalog,
  recentEntries,
  searchPickerEmoji,
  variantFor,
  type EmojiCatalog,
  type EmojiCatalogEntry,
} from "./emojiCatalog";
import type { EmojiSkinTone } from "./skinTone";

type EmojiPickerProps = {
  onPick: (entry: EmojiCatalogEntry) => void;
  onClose: () => void;
  recentIds: readonly string[];
  skinTone: EmojiSkinTone;
};

function EmojiGrid({
  entries,
  label,
  skinTone,
  onPick,
}: {
  entries: readonly EmojiCatalogEntry[];
  label: string;
  skinTone: EmojiSkinTone;
  onPick: (entry: EmojiCatalogEntry) => void;
}) {
  return (
    <div className="emoji-section">
      <h4>{label}</h4>
      <div className="emoji-grid" role="group" aria-label={label}>
        {entries.map((entry) => {
          const variant = variantFor(entry, skinTone);
          return (
            <button
              key={entry.id}
              type="button"
              className="emoji-option"
              aria-label={`${variant.shortName} ${entry.label}`}
              title={`${variant.shortName} ${entry.label}`}
              onClick={() => onPick(entry)}
            >
              <span aria-hidden="true">{variant.text}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function EmojiPicker({ onPick, onClose, recentIds, skinTone }: EmojiPickerProps) {
  const [catalog, setCatalog] = useState<EmojiCatalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    let alive = true;
    loadEmojiCatalog()
      .then((loaded) => {
        if (alive) setCatalog(loaded);
      })
      .catch(() => {
        if (alive) setError("Couldn't load emoji");
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onCloseRef.current();
      }
    };
    const onOutside = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (rootRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest(".composer-emoji-btn")) return;
      onCloseRef.current();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onOutside, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onOutside, true);
    };
  }, []);

  const trimmed = query.trim();
  const results = useMemo(
    () => (catalog && trimmed !== "" ? searchPickerEmoji(catalog, trimmed, recentIds) : []),
    [catalog, trimmed, recentIds],
  );
  const recent = useMemo(
    () => (catalog ? recentEntries(catalog, recentIds) : []),
    [catalog, recentIds],
  );

  return (
    <div ref={rootRef} className="composer-emoji-pop" role="dialog" aria-label="Emoji">
      <div className="emoji-search">
        <input
          ref={searchRef}
          type="search"
          className="inp"
          placeholder="Search emoji"
          aria-label="Search emoji"
          value={query}
          data-autofocus=""
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      {error ? (
        <p className="emoji-state" role="alert">
          {error}
        </p>
      ) : catalog === null ? (
        <p className="emoji-state" role="status" aria-busy="true">
          Loading emoji
        </p>
      ) : trimmed !== "" ? (
        results.length === 0 ? (
          <p className="emoji-state">No emoji found</p>
        ) : (
          <div className="emoji-scroll">
            <EmojiGrid
              entries={results}
              label="Results"
              skinTone={skinTone}
              onPick={onPick}
            />
          </div>
        )
      ) : (
        <div className="emoji-scroll">
          {recent.length > 0 ? (
            <EmojiGrid entries={recent} label="Recent" skinTone={skinTone} onPick={onPick} />
          ) : null}
          {catalog.groups.map((group) => {
            const entries = entriesByGroup(catalog, group.group);
            return entries.length > 0 ? (
              <EmojiGrid
                key={group.group}
                entries={entries}
                label={group.label}
                skinTone={skinTone}
                onPick={onPick}
              />
            ) : null;
          })}
        </div>
      )}
    </div>
  );
}
