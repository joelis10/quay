import { useEffect, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { commands, type ColourSource, type SpaceSummary, type TitleBarStyle } from "../bindings";
import { errorText, useSpaces } from "../data/hooks";
import { useAppliedAccent, useAppliedSidebarTint, useAppliedTheme } from "../shell/useAppearance";
import { useTitleBar } from "../shell/useTitleBar";
import type { ThemeMode } from "../shell/theme";
import { ColourPicker } from "../ui/ColourPicker";
import { spaceStyle } from "../ui/colour";
import { Icon, Spinner } from "../ui/Icon";
import { SpaceLogo } from "../ui/SpaceLogo";
import { SKIN_TONE_OPTIONS, useEmojiSkinTone } from "../ticket/editor/skinTone";
import "../styles/settingsAppearance.css";

export const ACCENT_PRESETS = [
  { name: "Pine", hex: "#1d6b57" },
  { name: "Teal", hex: "#0f7c86" },
  { name: "Cobalt", hex: "#2b59c3" },
  { name: "Indigo", hex: "#4b4fbf" },
  { name: "Plum", hex: "#7a3f8f" },
  { name: "Rose", hex: "#b8325a" },
  { name: "Orange", hex: "#c2410c" },
  { name: "Amber", hex: "#9a6a00" },
  { name: "Olive", hex: "#5d7a1f" },
  { name: "Cocoa", hex: "#6b4b3e" },
  { name: "Graphite", hex: "#4a525b" },
] as const;

const THEMES: { value: ThemeMode; label: string }[] = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

const TITLE_BARS: { value: TitleBarStyle; label: string }[] = [
  { value: "system", label: "System" },
  { value: "combined", label: "Combined" },
];

type PickerState =
  | { kind: "accent"; anchor: HTMLElement; value: string }
  | { kind: "space"; key: string; anchor: HTMLElement; value: string };

function sourceLabel(source: ColourSource): string {
  switch (source) {
    case "logo":
      return "From logo";
    case "custom":
      return "Custom";
    case "automatic":
      return "Automatic";
  }
}

function SpaceRow({
  summary,
  saving,
  onChange,
  onReset,
}: {
  summary: SpaceSummary;
  saving: boolean;
  onChange: (event: MouseEvent<HTMLButtonElement>) => void;
  onReset: () => void;
}) {
  const { space, colour, source } = summary;
  const rowStyle = spaceStyle(colour);
  const letter = space.name.trim().slice(0, 1).toUpperCase() || "?";
  return (
    <tr style={rowStyle} data-space={space.key}>
      <td>
        <div className="ap-space">
          <SpaceLogo
            className={"sp-logo" + (source === "automatic" ? " none" : "")}
            spaceKey={space.key}
            fallback={letter}
          />
          <span className="ap-space-name" title={space.name}>
            {space.name}
          </span>
        </div>
      </td>
      <td>
        <button
          type="button"
          className="hex"
          style={{ "--c": colour } as CSSProperties}
          title="Change colour"
          aria-label={`Change colour for ${space.name}, now ${colour.toUpperCase()}`}
          disabled={saving}
          onClick={onChange}
        >
          <i aria-hidden="true" />
          <span>{colour.toUpperCase()}</span>
        </button>
      </td>
      <td className={source === "custom" ? "ap-src" : "muted ap-src"}>{sourceLabel(source)}</td>
      <td>
        <div className="preview">
          <span className="key">{space.key}-482</span>
          <span className="client" title={space.name}>
            {space.name}
          </span>
        </div>
      </td>
      <td className="ap-actions">
        {source === "custom" ? (
          <button
            type="button"
            className="btn ghost sm"
            title="Use the logo colour, or an automatic one if the logo has none"
            disabled={saving}
            onClick={onReset}
          >
            Reset
          </button>
        ) : null}
      </td>
    </tr>
  );
}

export function AppearanceSettings() {
  const [theme, setTheme, themeReady] = useAppliedTheme();
  const [accent, setAccent, accentReady] = useAppliedAccent();
  const [sidebarTint, setSidebarTint, sidebarTintReady] = useAppliedSidebarTint();
  const [skinTone, setSkinTone] = useEmojiSkinTone();
  const [titleBar, setTitleBar] = useTitleBar();
  const [restarting, setRestarting] = useState(false);
  const [titleBarError, setTitleBarError] = useState<string | null>(null);
  const spaces = useSpaces();
  const [picker, setPicker] = useState<PickerState | null>(null);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const spaceData = spaces.data ?? [];
  const pending = !themeReady || !accentReady || (spaces.data === undefined && spaces.loading);
  const loadError =
    spaces.data === undefined && !spaces.loading && spaces.error ? errorText(spaces.error) : null;
  const isPreset = ACCENT_PRESETS.some((preset) => preset.hex === accent);

  const reportError = (message: string) => {
    if (alive.current) setActionError(message);
  };

  const openAccentPicker = (event: MouseEvent<HTMLButtonElement>) => {
    const anchor = event.currentTarget;
    setPicker((current) =>
      current?.kind === "accent" && current.anchor === anchor
        ? null
        : { kind: "accent", anchor, value: accent },
    );
  };

  const openSpacePicker = (summary: SpaceSummary, event: MouseEvent<HTMLButtonElement>) => {
    const anchor = event.currentTarget;
    setPicker((current) =>
      current?.kind === "space" && current.key === summary.space.key && current.anchor === anchor
        ? null
        : { kind: "space", key: summary.space.key, anchor, value: summary.colour },
    );
  };

  const saveSpaceColour = async (key: string, colour: string) => {
    setSavingKey(key);
    setActionError(null);
    const result = await commands
      .setSpaceColour(key, colour)
      .catch((reason: unknown) => {
        reportError(reason instanceof Error ? reason.message : "Could not save the colour");
        return null;
      });
    if (!alive.current) return;
    if (result && result.status === "ok") {
      spaces.reload();
    } else if (result && result.status === "error") {
      reportError(errorText(result.error));
    }
    if (alive.current) setSavingKey(null);
  };

  const resetSpaceColour = async (key: string) => {
    setSavingKey(key);
    setActionError(null);
    const result = await commands.resetSpaceColour(key).catch((reason: unknown) => {
      reportError(reason instanceof Error ? reason.message : "Could not reset the colour");
      return null;
    });
    if (!alive.current) return;
    if (result && result.status === "ok") {
      spaces.reload();
    } else if (result && result.status === "error") {
      reportError(errorText(result.error));
    }
    if (alive.current) setSavingKey(null);
  };

  const chooseTitleBar = async (style: TitleBarStyle) => {
    if (!titleBar || titleBar.saved === style) return;
    const before = titleBar;
    setTitleBar({ ...titleBar, saved: style });
    setTitleBarError(null);
    const result = await commands.setTitleBarStyle(style).catch(() => null);
    if (!alive.current) return;
    if (result && result.status === "ok") {
      setTitleBar(result.data);
    } else {
      setTitleBar(before);
      setTitleBarError(result ? errorText(result.error) : "Could not save the title bar setting");
    }
  };

  const restart = async () => {
    setRestarting(true);
    setTitleBarError(null);
    const result = await commands.restartApp().catch(() => null);
    if (!alive.current) return;
    if (!result || result.status === "error") {
      setRestarting(false);
      setTitleBarError(result ? errorText(result.error) : "Could not restart Quay");
    }
  };

  const onPick = (hex: string) => {
    if (!picker) return;
    if (picker.kind === "accent") {
      setAccent(hex);
    } else {
      void saveSpaceColour(picker.key, hex);
    }
    setPicker(null);
  };

  return (
    <>
      <header>
        <h2 id="appearance-title">Appearance</h2>
      </header>
      <div className="box">
        <div className="opt">
          <div className="txt">
            <b>Theme</b>
          </div>
          <div className="seg" role="group" aria-label="Theme">
            {THEMES.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={theme === option.value}
                onClick={() => setTheme(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
        {titleBar?.supported ? (
          <div className="opt">
            <div className="txt">
              <b>Title bar</b>
              <span>Combined puts the window buttons in Quay's header. Some desktops may not show it correctly.</span>
              {titleBarError ? (
                <span className="tag warn" role="alert">
                  {titleBarError}
                </span>
              ) : null}
            </div>
            <div className="ap-titlebar">
              {titleBar.saved !== titleBar.active ? (
                <button
                  type="button"
                  className="btn sm"
                  title="Restart Quay to use the new title bar"
                  disabled={restarting}
                  aria-busy={restarting || undefined}
                  onClick={() => void restart()}
                >
                  {restarting ? <Spinner /> : null}
                  Restart now
                </button>
              ) : null}
              <div className="seg" role="group" aria-label="Title bar">
                {TITLE_BARS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={titleBar.saved === option.value}
                    onClick={() => void chooseTitleBar(option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : null}
        {/* Tinting is part of the accent setting, so both share one row group. */}
        <div className="opt-group" role="group" aria-label="Accent colour">
          <div className="opt">
            <div className="txt">
              <b>Accent</b>
            </div>
            <div className="accents ap-accents" role="group" aria-label="Accent">
              {ACCENT_PRESETS.map((preset) => (
                <button
                  key={preset.hex}
                  type="button"
                  style={{ "--c": preset.hex } as CSSProperties}
                  title={preset.name}
                  aria-label={preset.name}
                  aria-pressed={accent === preset.hex}
                  onClick={() => setAccent(preset.hex)}
                />
              ))}
              <button
                type="button"
                className={isPreset ? "custom" : "custom set"}
                style={isPreset ? undefined : ({ "--c": accent } as CSSProperties)}
                title="Custom colour"
                aria-label="Custom colour"
                aria-pressed={!isPreset}
                onClick={openAccentPicker}
              >
                {isPreset ? <Icon name="plus" /> : null}
              </button>
            </div>
          </div>
          <div className="opt opt-joined">
            <div className="txt">
              <b>Tint the sidebar</b>
            </div>
            <label className="sw">
              <input
                type="checkbox"
                checked={sidebarTint}
                disabled={!sidebarTintReady}
                aria-label="Tint the sidebar"
                onChange={(event) => setSidebarTint(event.target.checked)}
              />
              <span />
            </label>
          </div>
        </div>
        <div className="opt">
          <div className="txt">
            <b>Emoji skin tone</b>
          </div>
          <div className="seg ap-skin-tones" role="group" aria-label="Emoji skin tone">
            {SKIN_TONE_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-label={option.label}
                title={option.label}
                aria-pressed={skinTone === option.value}
                onClick={() => setSkinTone(option.value)}
              >
                <span aria-hidden="true">{option.sample}</span>
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="block ap-spaces-block">
        <h3>Space colours</h3>
        {actionError ? (
          <span className="tag warn ap-error" role="alert" title={actionError}>
            {actionError}
          </span>
        ) : null}
        <div className="box ap-box">
          {pending ? (
            <div className="ap-loading" role="status" aria-busy="true">
              <Spinner />
              <span>Loading Spaces</span>
            </div>
          ) : loadError ? (
            <div className="empty-state" role="alert">
              {loadError}
            </div>
          ) : spaceData.length === 0 ? (
            <div className="empty-state">
              <b>No Spaces</b>
              There are no Spaces in this account.
            </div>
          ) : (
            <table className="ap-spaces">
              <thead>
                <tr>
                  <th>Space</th>
                  <th className="w-colour">Colour</th>
                  <th className="w-source">Source</th>
                  <th className="w-preview">Preview</th>
                  <th className="w-actions">
                    <span className="sr">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {spaceData.map((summary) => (
                  <SpaceRow
                    key={summary.space.key}
                    summary={summary}
                    saving={savingKey === summary.space.key}
                    onChange={(event) => openSpacePicker(summary, event)}
                    onReset={() => void resetSpaceColour(summary.space.key)}
                  />
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {picker ? (
        <ColourPicker
          anchor={picker.anchor}
          value={picker.value}
          onPick={onPick}
          onClose={() => setPicker(null)}
        />
      ) : null}
    </>
  );
}
