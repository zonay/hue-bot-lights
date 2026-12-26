/** Shared types between the plugin's worker (all I/O) and its panel (pure render). */

/** What the deck shows for a bot. The light states are the ones that light a bulb. */
export type BotState =
  /** An agent of the bot is running. */
  | 'working'
  /** Blocked or waiting on a person (permission, prompt). The loudest state. */
  | 'attention'
  /** Finished a stretch of work within the last two minutes. */
  | 'done'
  /** Was working, and its server stopped answering. */
  | 'lost'
  /** Nothing running; the bot is at its prompt. */
  | 'idle'
  /** The bot is paused by its owner. */
  | 'paused'
  /** The bot lives on a paired server we could not reach. */
  | 'offline'

/** A bulb's identity hue, picked by the person from this list. Never amber, green or red:
 *  those three are reserved for states so the eye can learn them. */
export type HueName = 'azure' | 'blue' | 'violet' | 'magenta' | 'pink' | 'cyan'

export const IDENTITY_HUES: Record<HueName, { hue: number; label: string }> = {
  azure: { hue: 46920, label: 'Azure' },
  blue: { hue: 40000, label: 'Blue' },
  violet: { hue: 48000, label: 'Violet' },
  magenta: { hue: 54000, label: 'Magenta' },
  pink: { hue: 58000, label: 'Pink' },
  cyan: { hue: 37000, label: 'Cyan' },
}

/**
 * The nearest tone the UI kit offers to each identity hue, measured in CIE-Lab against the theme's
 * tone colours. There is no blue tone in the kit, so blues land on success and warm hues on danger;
 * it is only a tint, and the row border and label still carry the exact state.
 */
const NEAREST_TONE: Record<HueName, 'success' | 'warning' | 'danger'> = {
  cyan: 'success',
  blue: 'success',
  azure: 'danger',
  violet: 'danger',
  magenta: 'danger',
  pink: 'danger',
}

export function toneForHue(hue: HueName): 'success' | 'warning' | 'danger' {
  return NEAREST_TONE[hue]
}

/** How a status moves on the bulb. Each is cancelled the moment the status changes. */
export type Motion =
  /** Light up at the chosen brightness and stay there. */
  | 'steady'
  /** Rise from off to the chosen brightness once, then stay. */
  | 'fade'
  /** Slow rise and fall between the brightness and a dim low point, forever. */
  | 'breathe'
  /** Hard on/off flashes at the chosen speed, for the chosen duration, then steady. */
  | 'strobe'
  /** Like breathe, but bounded by the duration, then steady. */
  | 'pulse'

export const MOTIONS: Record<Motion, { label: string; hint: string }> = {
  steady: { label: 'Steady', hint: 'Lit and still' },
  fade: { label: 'Fade in', hint: 'Rises once, then stays' },
  breathe: { label: 'Breathe', hint: 'Slow rise and fall, never stops' },
  pulse: { label: 'Pulse', hint: 'Breathe for a while, then stays' },
  strobe: { label: 'Strobe', hint: 'Hard flashes, then stays' },
}

/** A named colour a status can be set to. `hue` is the bridge v1 hue (0-65535). */
export type ColorName =
  | 'off'
  | 'red'
  | 'orange'
  | 'amber'
  | 'yellow'
  | 'lime'
  | 'green'
  | 'teal'
  | 'cyan'
  | 'blue'
  | 'violet'
  | 'magenta'
  | 'pink'
  | 'white'

/** Preset colours, spread around the bridge's hue wheel with a readable label each. */
export const COLORS: Record<ColorName, { hue: number; sat: number; label: string }> = {
  off: { hue: 0, sat: 0, label: 'Off' },
  red: { hue: 0, sat: 254, label: 'Red' },
  orange: { hue: 6375, sat: 254, label: 'Orange' },
  amber: { hue: 10000, sat: 254, label: 'Amber' },
  yellow: { hue: 14000, sat: 254, label: 'Yellow' },
  lime: { hue: 20000, sat: 254, label: 'Lime' },
  green: { hue: 25500, sat: 220, label: 'Green' },
  teal: { hue: 30000, sat: 230, label: 'Teal' },
  cyan: { hue: 37000, sat: 230, label: 'Cyan' },
  blue: { hue: 44000, sat: 230, label: 'Blue' },
  violet: { hue: 49000, sat: 230, label: 'Violet' },
  magenta: { hue: 54000, sat: 230, label: 'Magenta' },
  pink: { hue: 58000, sat: 200, label: 'Pink' },
  white: { hue: 0, sat: 0, label: 'White' },
}

/** Everything a person can change about how one status looks. */
export type StatusStyle = {
  color: ColorName
  /** 0-100, as a percentage of full brightness. */
  brightness: number
  motion: Motion
  /** For strobe and pulse: how long the motion runs before the bulb holds steady, in seconds. */
  duration: number
}

/** A bridge bulb, plus how this row may use it. */
export type Light = {
  id: string
  /** Bridge name, or the person's nickname for it. */
  name: string
  /** Name shown in the picker. */
  label: string
  /** The other bot driving this bulb, or `null` when the bulb is free for this row. */
  claimedBy: string | null
}

/** One Orca bot as the deck sees it. */
export type BotRow = {
  bot: string
  state: BotState
  /** How long the bot has been in this state, in whole seconds (0 when unknown). */
  since: number
  /** Bulb this bot drives; empty when unmapped. */
  lightId: string
  enabled: boolean
  /** Another bot that already drives this row's bulb, or `null`. */
  takenBy: string | null
  /** The bot's identity hue, so the row can tint itself in the nearest available tone. */
  hue: HueName
  /** Every bulb, with the ones another bot drives marked as claimed. */
  lights: Light[]
}

export type DeckSnapshot = {
  /** Bridge we talk to (stored setting). */
  bridgeIp: string
  paired: boolean
  /** Last bridge error, cleared on the next successful call. */
  error: string | null
  rows: BotRow[]
  /** Lights from the last successful listing; empty until paired. */
  lights: Light[]
  /** How each status looks on the bulb, after the person's customisation. */
  styles: Record<BotState, StatusStyle>
}

/** Every status, in the order the config screen lists them. */
export const BOT_STATES: BotState[] = ['attention', 'working', 'done', 'lost', 'idle', 'paused', 'offline']

/** The shipped look of every status: dim orange working, a hard orange strobe when it needs you. */
export const DEFAULT_STYLES: Record<BotState, StatusStyle> = {
  working: { color: 'orange', brightness: 25, motion: 'fade', duration: 0 },
  attention: { color: 'orange', brightness: 100, motion: 'strobe', duration: 30 },
  done: { color: 'green', brightness: 70, motion: 'fade', duration: 120 },
  lost: { color: 'red', brightness: 15, motion: 'steady', duration: 300 },
  idle: { color: 'off', brightness: 0, motion: 'steady', duration: 0 },
  paused: { color: 'off', brightness: 0, motion: 'steady', duration: 0 },
  offline: { color: 'off', brightness: 0, motion: 'steady', duration: 0 },
}

/** Pairing asks the person to press the bridge's link button within ~30 s. */
export type PairResult = { ok: boolean; detail: string }

export type ActionResult = { ok: boolean; detail?: string }
