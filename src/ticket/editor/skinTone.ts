import { useUiState } from "../../data/hooks";

export const EMOJI_SKIN_TONE_KEY = "emojiSkinTone";

export type EmojiSkinTone = 0 | 1 | 2 | 3 | 4 | 5;

export const SKIN_TONE_OPTIONS: readonly {
  value: EmojiSkinTone;
  label: string;
  sample: string;
}[] = [
  { value: 0, label: "Default", sample: "👋" },
  { value: 1, label: "Light", sample: "👋🏻" },
  { value: 2, label: "Medium-light", sample: "👋🏼" },
  { value: 3, label: "Medium", sample: "👋🏽" },
  { value: 4, label: "Medium-dark", sample: "👋🏾" },
  { value: 5, label: "Dark", sample: "👋🏿" },
];

export function normaliseSkinTone(value: unknown): EmojiSkinTone {
  const tone = Number(value);
  return Number.isInteger(tone) && tone >= 0 && tone <= 5 ? (tone as EmojiSkinTone) : 0;
}

/** The default emoji skin tone from ui_state: 0 is yellow, 1 to 5 are tones. */
export function useEmojiSkinTone(): [
  EmojiSkinTone,
  (next: EmojiSkinTone) => void,
  boolean,
] {
  const [stored, setStored, ready] = useUiState<unknown>(EMOJI_SKIN_TONE_KEY, 0);
  const tone = normaliseSkinTone(stored);
  return [tone, (next) => setStored(normaliseSkinTone(next)), ready];
}
