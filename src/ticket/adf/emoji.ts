// Turns a Jira ADF emoji node into the character to show.
//
// Jira sends three kinds:
// - Standard emoji: `id` is the hex code point sequence ("1f642", "1f44d-1f3fb")
//   and `text` is usually the character itself.
// - Atlassian's own set: `id` is "atlassian-{name}" and `text` is just the
//   shortcode (":grin_squint:"), because there is no Unicode character.
// - A site's custom uploads: `id` is an opaque id; only an image exists.
// We show a Unicode character wherever one exists or is a close match, and
// otherwise the name as a small label (custom images need a signed-in fetch).

export type EmojiDisplay = { char: string; label: string } | { char: null; label: string };

const HEX_SEQUENCE = /^[0-9a-f]{2,6}(?:-[0-9a-f]{2,6})*$/i;

/** Shortcode names (without colons) to characters: Atlassian's set and the common ones. */
const NAMES: Record<string, string> = {
  // Atlassian's own emoji ("atlassian-" ids)
  check_mark: "✅",
  cross_mark: "❌",
  question_mark: "❓",
  info: "ℹ️",
  warning: "⚠️",
  plus: "➕",
  minus: "➖",
  light_bulb_on: "💡",
  light_bulb_off: "💡",
  yellow_star: "⭐",
  red_star: "⭐",
  green_star: "⭐",
  blue_star: "⭐",
  flag_on: "🚩",
  flag_off: "🏳️",
  thumbs_up: "👍",
  thumbs_down: "👎",
  smile: "🙂",
  sad: "🙁",
  wink: "😉",
  tongue: "😛",
  cheeky: "😛",
  laughing: "😆",
  big_smile: "😃",
  heart: "❤️",
  broken_heart: "💔",
  grin_squint: "😆",
  grin_sweat: "😅",
  grin_hearts: "😍",
  grin_stars: "🤩",
  grin_tears: "😂",
  grin_wink: "😜",
  grin_tongue: "😛",
  grin_tongue_squint: "😝",
  grin_tongue_wink: "😜",
  grin_beam: "😁",
  grin_beam_sweat: "😅",
  sad_cry: "😢",
  sad_tear: "😢",
  angry: "😠",
  surprise: "😮",
  meh: "😐",
  meh_rolling_eyes: "🙄",
  meh_blank: "😶",
  frown: "🙁",
  frown_open: "😦",
  dizzy: "😵",
  flushed: "😳",
  kiss: "😗",
  kiss_beam: "😙",
  kiss_wink_heart: "😘",
  laugh: "😄",
  laugh_beam: "😁",
  laugh_squint: "😆",
  laugh_wink: "😉",
  smile_beam: "😊",
  smile_wink: "😉",
  tired: "😫",
  // Common shortcodes
  slightly_smiling_face: "🙂",
  slight_smile: "🙂",
  smiley: "😃",
  grinning: "😀",
  grin: "😁",
  joy: "😂",
  rofl: "🤣",
  sweat_smile: "😅",
  blush: "😊",
  innocent: "😇",
  upside_down: "🙃",
  heart_eyes: "😍",
  star_struck: "🤩",
  thinking: "🤔",
  thinking_face: "🤔",
  neutral_face: "😐",
  expressionless: "😑",
  no_mouth: "😶",
  rolling_eyes: "🙄",
  smirk: "😏",
  relieved: "😌",
  pensive: "😔",
  confused: "😕",
  worried: "😟",
  slightly_frowning_face: "🙁",
  frowning: "😦",
  open_mouth: "😮",
  astonished: "😲",
  cry: "😢",
  sob: "😭",
  scream: "😱",
  rage: "😡",
  sunglasses: "😎",
  nerd: "🤓",
  nerd_face: "🤓",
  sleeping: "😴",
  sweat: "😓",
  stuck_out_tongue: "😛",
  stuck_out_tongue_winking_eye: "😜",
  zipper_mouth: "🤐",
  shrug: "🤷",
  facepalm: "🤦",
  wave: "👋",
  clap: "👏",
  pray: "🙏",
  raised_hands: "🙌",
  muscle: "💪",
  ok_hand: "👌",
  point_up: "☝️",
  point_right: "👉",
  point_left: "👈",
  point_down: "👇",
  thumbsup: "👍",
  "+1": "👍",
  thumbsdown: "👎",
  "-1": "👎",
  fingers_crossed: "🤞",
  eyes: "👀",
  tada: "🎉",
  confetti_ball: "🎊",
  fire: "🔥",
  rocket: "🚀",
  star: "⭐",
  sparkles: "✨",
  zap: "⚡",
  boom: "💥",
  "100": "💯",
  white_check_mark: "✅",
  heavy_check_mark: "✔️",
  x: "❌",
  exclamation: "❗",
  question: "❓",
  bulb: "💡",
  bug: "🐛",
  lock: "🔒",
  key: "🔑",
  bell: "🔔",
  calendar: "📅",
  memo: "📝",
  pencil: "✏️",
  pushpin: "📌",
  link: "🔗",
  hourglass: "⌛",
  stopwatch: "⏱️",
  coffee: "☕",
  beers: "🍻",
  cake: "🍰",
  gift: "🎁",
  trophy: "🏆",
  sun: "☀️",
  sunny: "☀️",
  cloud: "☁️",
  umbrella: "☔",
  snowflake: "❄️",
  christmas_tree: "🎄",
  santa: "🎅",
  red_heart: "❤️",
  blue_heart: "💙",
  green_heart: "💚",
  yellow_heart: "💛",
  purple_heart: "💜",
  orange_heart: "🧡",
  black_heart: "🖤",
  heart_exclamation: "❣️",
  money_with_wings: "💸",
  moneybag: "💰",
  chart_with_upwards_trend: "📈",
  chart_with_downwards_trend: "📉",
  warning_sign: "⚠️",
  no_entry: "⛔",
  stop_sign: "🛑",
  construction: "🚧",
  white_circle: "⚪",
  red_circle: "🔴",
  large_blue_circle: "🔵",
  green_circle: "🟢",
  yellow_circle: "🟡",
};

function fromHex(id: string): string | null {
  if (!HEX_SEQUENCE.test(id)) return null;
  try {
    const points = id.split("-").map((part) => Number.parseInt(part, 16));
    if (points.some((p) => !Number.isFinite(p) || p < 0x20 || p > 0x10ffff)) return null;
    return String.fromCodePoint(...points);
  } catch {
    return null;
  }
}

function stripColons(value: string): string {
  return value.replace(/^:+|:+$/g, "");
}

/** True when `text` is a shortcode like ":grin_squint:" rather than a character. */
function isShortcode(text: string): boolean {
  return /^:[^\s:]+:$/.test(text);
}

export function emojiFor(attrs: { id?: unknown; shortName?: unknown; text?: unknown }): EmojiDisplay {
  const id = typeof attrs.id === "string" ? attrs.id.trim() : "";
  const shortName = typeof attrs.shortName === "string" ? attrs.shortName.trim() : "";
  const text = typeof attrs.text === "string" ? attrs.text.trim() : "";
  const name = stripColons(shortName || (isShortcode(text) ? text : "")) || stripColons(id.replace(/^atlassian-/, ""));
  const label = name ? `:${name}:` : "emoji";

  if (text && !isShortcode(text)) return { char: text, label };
  const hex = fromHex(id);
  if (hex) return { char: hex, label };
  const candidates = [id.startsWith("atlassian-") ? id.slice("atlassian-".length) : "", name];
  for (const candidate of candidates) {
    const key = candidate.toLowerCase();
    if (key && Object.prototype.hasOwnProperty.call(NAMES, key)) return { char: NAMES[key] ?? "", label };
  }
  return { char: null, label: name || "emoji" };
}
