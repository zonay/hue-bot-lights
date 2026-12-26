// Hue Bot Lights worker. Holds everything the sandboxed panel cannot do: run the local `orca`
// CLI to learn each bot's state (roster from `bot list`, activity from `worktree ps` across the
// local host and every paired server), and talk to the Philips Hue bridge (legacy v1 HTTP API)
// to drive one bulb per bot. Effects fire only on a transition, so a bot that stays working
// never re-triggers. State (bridge IP + app key + bot→bulb map) lives in the plugin's own storage.
import type { OrcaWorkerApi } from 'orca/worker'
import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import type { ActionResult, BotState, DeckSnapshot, HueName, Light, PairResult, StatusStyle } from './protocol.ts'
import { BOT_STATES, COLORS, DEFAULT_STYLES, IDENTITY_HUES, MOTIONS } from './protocol.ts'

const POLL_MS = 5_000
const BRIDGE_DEFAULT = '192.168.1.10'
const STORE_KEY = 'deck'
const BRIDGE_TIMEOUT_MS = 3_000
const CLI_TIMEOUT_MS = 4_000

type BulbMap = Record<string, { lightId: string; enabled: boolean; hue?: HueName }>
type DeckStore = {
  bridgeIp: string
  appKey: string
  bots: BulbMap
  /** Person's names for bulbs, by bridge id ("hue color spot 2" tells nobody which lamp it is). */
  names: Record<string, string>
  /** How each status looks, after customisation. Missing statuses fall back to the defaults. */
  styles: Partial<Record<BotState, StatusStyle>>
}

const EMPTY: DeckStore = { bridgeIp: BRIDGE_DEFAULT, appKey: '', bots: {}, names: {}, styles: {} }

let orca: OrcaWorkerApi | undefined
let orcaBin = 'orca'
let spawnErrorLogged = false
let store: DeckStore = { ...EMPTY, bots: {} }
let rows: { bot: string; state: BotState }[] = []
let lights: Light[] = []
let bridgeError: string | null = null
/** Last state per bot; a Hue effect fires only when this changes. */
const lastState = new Map<string, BotState>()
/** When (ms) each bot entered its current state, for the panel's "Working · 4m". */
const stateSince = new Map<string, number>()

// --- orca CLI --------------------------------------------------------------------------------

// The worker may run under the GUI app's minimal PATH, where a bare `orca` does not resolve even
// though the CLI ships inside the app bundle. Pick the first executable candidate, else fall back
// to PATH.
const ORCA_CANDIDATES = [
  '/Applications/Orca.app/Contents/Resources/bin/orca',
  '/opt/homebrew/bin/orca',
  '/usr/local/bin/orca',
]

function resolveOrca(): string {
  for (const candidate of ORCA_CANDIDATES) {
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // not here, try the next
    }
  }
  return 'orca'
}

/** Runs one `orca` CLI command and resolves with its parsed JSON, or `null` on any failure. */
function runOrcaJson(args: string[]): Promise<any | null> {
  return new Promise((resolve) => {
    const child = spawn(orcaBin, args, { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    let settled = false
    const finish = (v: any | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(v)
    }
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      finish(null)
    }, CLI_TIMEOUT_MS)
    ;(timer as { unref?: () => void }).unref?.()
    child.stdout.on('data', (c: unknown) => (out += String(c)))
    child.on('error', (e: Error) => {
      if (!spawnErrorLogged) {
        spawnErrorLogged = true
        orca?.log(`hue-bot-lights: cannot run "${orcaBin}" (${e.message}); bot rows stay empty until it resolves`)
      }
      finish(null)
    })
    child.on('close', () => {
      try {
        finish(JSON.parse(out))
      } catch {
        finish(null)
      }
    })
  })
}

type RosterBot = { name: string; paused: boolean; server: string | null }

/** Every bot Orca knows, including ones that live on paired remote servers. */
async function readRoster(): Promise<RosterBot[] | null> {
  const j = await runOrcaJson(['bot', 'list', '--json'])
  const bots = (j?.result?.bots ?? j?.bots ?? []) as Record<string, any>[]
  if (!Array.isArray(bots) || !bots.length) return null
  return bots
    .filter((b) => typeof b?.name === 'string' && b.name)
    .map((b) => ({
      name: b.name as string,
      paused: b.paused === true,
      server: typeof b?.server?.name === 'string' ? b.server.name : null,
    }))
}

/** Per-worktree agent states folded per bot: worst state wins (working > attention > idle). */
type BotActivity = Map<string, { working: boolean; attention: boolean }>

function foldActivity(json: any, acc: BotActivity): void {
  const list = (json?.result?.worktrees ?? json?.worktrees ?? []) as Record<string, any>[]
  if (!Array.isArray(list)) return
  for (const w of list) {
    const bot = typeof w?.bot === 'string' ? w.bot : ''
    if (!bot) continue
    const agents = (Array.isArray(w?.agents) ? w.agents : []) as Record<string, any>[]
    const working =
      w?.status === 'working' ||
      w?.workspaceStatus === 'working' ||
      w?.managerState === 'working' ||
      agents.some((a) => a?.state === 'working')
    const attention =
      !working &&
      (w?.status === 'blocked' ||
        w?.status === 'waiting' ||
        w?.status === 'permission' ||
        agents.some((a) => a?.state === 'blocked' || a?.state === 'waiting' || a?.state === 'permission'))
    const cur = acc.get(bot) ?? { working: false, attention: false }
    acc.set(bot, { working: cur.working || working, attention: cur.attention || attention })
  }
}

/**
 * The full deck: roster first, then activity. Local `worktree ps` covers this machine; each
 * remote server named in the roster gets one `worktree ps --environment <server>` so remote bots
 * show live state too. A bot whose server cannot be reached is `offline`, not missing.
 */
export async function readBots(): Promise<{ bot: string; state: BotState }[]> {
  const roster = await readRoster()
  if (!roster) return []
  const activity: BotActivity = new Map()
  const answered = new Set<string>()
  const local = await runOrcaJson(['worktree', 'ps', '--json'])
  if (local) foldActivity(local, activity)
  const servers = [...new Set(roster.map((b) => b.server).filter((s): s is string => !!s))]
  await Promise.all(
    servers.map(async (server) => {
      const j = await runOrcaJson(['worktree', 'ps', '--environment', server, '--json'])
      if (j) {
        answered.add(server)
        foldActivity(j, activity)
      }
    })
  )
  return roster.map((b) => {
    if (b.paused) return { bot: b.name, state: 'paused' as const }
    const a = activity.get(b.name)
    if (a?.working) return { bot: b.name, state: 'working' as const }
    if (a?.attention) return { bot: b.name, state: 'attention' as const }
    // No activity rows: idle for a local bot (never opened a workspace), offline when the
    // server that hosts it never answered this poll.
    if (b.server && !answered.has(b.server)) return { bot: b.name, state: 'offline' as const }
    return { bot: b.name, state: 'idle' as const }
  })
}

// --- Hue v1 ----------------------------------------------------------------------------------

/** One bridge call: short timeout, one retry. A busy bridge is normal; a dead one is not fatal. */
async function hue(path: string, init?: RequestInit): Promise<any> {
  let lastErr: unknown = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`http://${store.bridgeIp}/api${path}`, {
        ...init,
        signal: AbortSignal.timeout(BRIDGE_TIMEOUT_MS),
      })
      return await res.json()
    } catch (e) {
      lastErr = e
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

const put = (body: unknown): RequestInit => ({
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

async function setLight(lightId: string, body: unknown): Promise<void> {
  if (!store.appKey) return
  try {
    await hue(`/${store.appKey}/lights/${lightId}/state`, put(body))
    if (bridgeError) {
      bridgeError = null
      push()
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    if (bridgeError !== message) {
      bridgeError = message
      orca?.log(`hue: bridge ${store.bridgeIp} unreachable (${message})`)
      push()
    }
  }
}

/**
 * The light theme. Every status's colour, brightness and motion is a person's choice (see
 * DEFAULT_STYLES in protocol.ts for the shipped look); this code just plays whatever is set.
 *
 * The attention strobe flashes hard on purpose: it is the state that needs a person. That is a
 * known photosensitivity concern, so a strobe stops after its duration and holds steady rather
 * than flashing forever.
 */
const FADE_MS = 800
/** How long each half of a strobe lasts: 250 ms reads as a sharp flash. */
const STROBE_MS = 250
/** Breathe/pulse point, as a share of the chosen brightness, so motion never dips to nothing. */
const DIM_TO = 0.45

/** The bot's identity hue name: the stored choice, else a stable pick from the safe list. */
function identityName(bot: string, hue: HueName | undefined): HueName {
  if (hue && IDENTITY_HUES[hue]) return hue
  const names = Object.keys(IDENTITY_HUES) as HueName[]
  let h = 2166136261
  for (let i = 0; i < bot.length; i++) {
    h ^= bot.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return names[(h >>> 0) % names.length]!
}

/** `transitiontime` is in 100 ms units, so 800 ms is 8. */
const fade = (ms: number) => Math.max(0, Math.round(ms / 100))

/** The bridge body for one status at full strength of its chosen brightness. */
function steadyBody(state: BotState): { on: boolean; alert: string; hue?: number; sat?: number; bri?: number } {
  const style = styleOf(state)
  const color = COLORS[style.color]
  const bri = Math.round((style.brightness / 100) * 254)
  // A zero brightness or the "off" colour means dark, whatever the motion says.
  if (color.label === 'Off' || bri <= 0) return { on: false, alert: 'none' }
  return { on: true, alert: 'none', hue: color.hue, sat: color.sat, bri }
}

/** Timers per bot: a new state cancels whatever the previous one had running. */
const timers = new Map<string, ReturnType<typeof setTimeout>[]>()

function clearTimers(bot: string): void {
  for (const t of timers.get(bot) ?? []) clearTimeout(t)
  timers.delete(bot)
}

function after(bot: string, ms: number, fn: () => void): void {
  const list = timers.get(bot) ?? []
  list.push(setTimeout(fn, ms))
  timers.set(bot, list)
}

/**
 * Drive one bot's bulb to a state and its motion. Fires only on a state change.
 */
function applyState(bot: string, state: BotState): void {
  const bulb = store.bots[bot]
  clearTimers(bot)
  if (!bulb?.enabled || !bulb.lightId) return
  const lightId = bulb.lightId
  const body = steadyBody(state)
  const style = styleOf(state)

  // Dark statuses have no motion: off, and nothing left running.
  if (!body.on) {
    void setLight(lightId, { on: false, transitiontime: fade(FADE_MS) })
    return
  }

  if (style.motion === 'steady') {
    void setLight(lightId, { ...body, transitiontime: fade(FADE_MS) })
    return
  }

  if (style.motion === 'fade') {
    // Rise from off once rather than snapping on.
    void setLight(lightId, { ...body, bri: 0, transitiontime: 0 })
    void setLight(lightId, { ...body, transitiontime: fade(FADE_MS) })
    return
  }

  if (style.motion === 'breathe' || style.motion === 'pulse') {
    // Rise and fall between the chosen brightness and a dim low point. Hops are plain timeouts (not
    // `timers`) so they keep cadence; `running` is what the duration flips, cancelling mid-cycle.
    let running = true
    const level = body.bri ?? 254
    const low = Math.max(1, Math.round(level * DIM_TO))
    let high = true
    const beat = () => {
      if (!running) return
      high = !high
      void setLight(lightId, { ...body, bri: high ? level : low, transitiontime: 10 })
      after(bot, BREATHE_MS, beat)
    }
    void setLight(lightId, { ...body, transitiontime: fade(FADE_MS) })
    after(bot, BREATHE_MS, beat)
    // A pulse is bounded; a breathe runs until the status changes.
    if (style.motion === 'pulse' && style.duration > 0) {
      after(bot, style.duration * 1000, () => {
        running = false
        void setLight(lightId, { ...body, transitiontime: 10 })
      })
    }
    return
  }

  // Strobe: hard on/off. transitiontime 0 makes each hop instant rather than a ramp.
  let strobing = true
  let lit = true
  const strobe = () => {
    if (!strobing) return
    lit = !lit
    void setLight(lightId, lit ? { ...body, transitiontime: 0 } : { on: false, transitiontime: 0 })
    after(bot, STROBE_MS, strobe)
  }
  void setLight(lightId, { ...body, transitiontime: 0 })
  after(bot, STROBE_MS, strobe)
  if (style.duration > 0) {
    after(bot, style.duration * 1000, () => {
      strobing = false
      void setLight(lightId, { ...body, transitiontime: 10 })
    })
  }
}

/** How long one breathe hop lasts. */
const BREATHE_MS = 1000

/** A bulb's display name: the person's nickname when set, else the bridge name. */
function bulbName(id: string, fallback: string): string {
  return store.names[id] ?? fallback
}

async function listLights(): Promise<Light[]> {
  const found = await hue(`/${store.appKey}/lights`)
  return Object.entries(found ?? {}).map(([id, l]: [string, any]) => {
    const bridgeName = typeof l?.name === 'string' ? l.name : `Light ${id}`
    const name = bulbName(id, bridgeName)
    return { id, name, label: name, claimedBy: null }
  })
}

/** Test seam for selfcheck.mts: seed the store and bulb list without a bridge. */
export function setTestState(bots: BulbMap, found: Light[]): void {
  store = { ...store, bots }
  lights = found
}

/** Test seam: what the state machine makes of an incoming state after `prev`. */
export function nextStateForTest(bot: string, incoming: BotState, prev: BotState | undefined): BotState {
  const saved = lastState.get(bot)
  if (prev === undefined) lastState.delete(bot)
  else lastState.set(bot, prev)
  const next = nextState(bot, incoming)
  if (saved === undefined) lastState.delete(bot)
  else lastState.set(bot, saved)
  return next
}

/** Test seam: the steady look a state gives a bulb. */
export function steadyForTest(state: BotState): Record<string, unknown> & { on: boolean } {
  return steadyBody(state)
}

/** Test seam: set a status's custom style without a bridge. */
export function setStyleForTest(state: BotState, style: Partial<StatusStyle>): void {
  const base = DEFAULT_STYLES[state]
  store = { ...store, styles: { ...store.styles, [state]: { ...base, ...style } } }
}

/** Test seam: what a status resolves to, defaults included. */
export function styleForTest(state: BotState): StatusStyle {
  return styleOf(state)
}

/** One bulb, one bot: each row sees every bulb, and the ones another bot already drives are
 *  labelled and disabled rather than hidden (hiding would shift the list under the pointer). */
export function lightsFor(bot: string): Light[] {
  const owners = new Map<string, string>()
  for (const [other, bulb] of Object.entries(store.bots)) {
    if (other !== bot && bulb.enabled && bulb.lightId && !owners.has(bulb.lightId)) owners.set(bulb.lightId, other)
  }
  const list = lights.map((l) => {
    const claimedBy = owners.get(l.id) ?? null
    return { ...l, claimedBy, label: claimedBy ? `${l.name} — ${claimedBy}` : l.name }
  })
  // The bridge list can lag the stored mapping (or fail entirely). Always offer the bot's own
  // bulb so the picker has an option matching its value, instead of falling back to a placeholder
  // that makes a mapped bot look unselected.
  const own = store.bots[bot]?.lightId
  if (own && !list.some((l) => l.id === own)) {
    const name = bulbName(own, `Light ${own}`)
    list.unshift({ id: own, name, label: name, claimedBy: null })
  }
  return list
}

// --- state -----------------------------------------------------------------------------------

function snapshot(): DeckSnapshot {
  const takenBy = new Map<string, string>()
  for (const [bot, bulb] of Object.entries(store.bots)) {
    if (bulb.enabled && bulb.lightId && !takenBy.has(bulb.lightId)) takenBy.set(bulb.lightId, bot)
  }
  return {
    bridgeIp: store.bridgeIp,
    paired: !!store.appKey,
    error: bridgeError,
    rows: rows.map((r) => {
      const bulb = store.bots[r.bot] ?? { lightId: '', enabled: false }
      const other = bulb.lightId ? takenBy.get(bulb.lightId) : undefined
      return {
        bot: r.bot,
        state: r.state,
        since: Math.max(0, Math.round((Date.now() - (stateSince.get(r.bot) ?? Date.now())) / 1000)),
        lightId: bulb.lightId,
        enabled: bulb.enabled,
        hue: identityName(r.bot, bulb.hue),
        takenBy: other && other !== r.bot ? other : null,
        lights: lightsFor(r.bot),
      }
    }),
    lights,
    styles: Object.fromEntries(BOT_STATES.map((st) => [st, styleOf(st)])) as Record<BotState, StatusStyle>,
  }
}

function push(): void {
  orca?.panels.post('deck.changed', { deck: snapshot() })
}

async function save(): Promise<void> {
  if (!orca) return
  await orca.storage.set(STORE_KEY, store as unknown as Parameters<typeof orca.storage.set>[1])
}

function normalise(raw: unknown): DeckStore {
  const r = raw as Partial<DeckStore> | null
  return {
    bridgeIp: typeof r?.bridgeIp === 'string' && r.bridgeIp ? r.bridgeIp : BRIDGE_DEFAULT,
    appKey: typeof r?.appKey === 'string' ? r.appKey : '',
    bots: r && typeof r.bots === 'object' && r.bots ? r.bots : {},
    names: r && typeof r.names === 'object' && r.names ? r.names : {},
    styles: r && typeof r.styles === 'object' && r.styles ? r.styles : {},
  }
}

/** One status's look, with any missing or invalid field taken from the shipped default. */
function styleOf(state: BotState): StatusStyle {
  const d = DEFAULT_STYLES[state]
  const s = store.styles[state]
  if (!s) return d
  return {
    color: s.color in COLORS ? s.color : d.color,
    brightness: Number.isFinite(s.brightness) ? Math.min(100, Math.max(0, Math.round(s.brightness))) : d.brightness,
    motion: s.motion in MOTIONS ? s.motion : d.motion,
    duration: Number.isFinite(s.duration) ? Math.min(3600, Math.max(0, Math.round(s.duration))) : d.duration,
  }
}

/**
 * Fold fresh activity into the state machine. `done` fires only on a working → idle transition,
 * so bots that were already idle stay dark. A bot that was working and whose server stopped
 * answering is `lost`, which is different from a bot that simply is not idle-capable.
 */
function nextState(bot: string, incoming: BotState): BotState {
  const prev = lastState.get(bot)
  if (incoming === 'idle' && prev === 'working') return 'done'
  if (incoming === 'offline' && (prev === 'working' || prev === 'attention')) return 'lost'
  // A finished stretch is `done` for two minutes; after that the bot is plainly idle again.
  if (prev === 'done') {
    const age = Date.now() - (stateSince.get(bot) ?? 0)
    if (incoming === 'idle' && age < 120_000) return 'done'
  }
  return incoming
}

async function poll(): Promise<void> {
  const fresh = await readBots()
  if (!fresh.length) return
  const next = fresh.map((r) => ({ bot: r.bot, state: nextState(r.bot, r.state) }))
  rows = next
  for (const row of next) {
    const prev = lastState.get(row.bot)
    if (prev === row.state) continue
    lastState.set(row.bot, row.state)
    stateSince.set(row.bot, Date.now())
    applyState(row.bot, row.state)
  }
  push()
}

/**
 * Paint one bot's bulb immediately from its current state, ignoring transitions. Used when a
 * bulb is mapped or a driver is switched on, so the lamp is right from the first moment instead
 * of waiting for the next poll to notice a change.
 */
function syncBot(bot: string): void {
  const bulb = store.bots[bot]
  if (!bulb?.enabled || !bulb.lightId) return
  const state = rows.find((r) => r.bot === bot)?.state ?? 'idle'
  // No motion on a repaint: the bulb simply lands on where the bot already is.
  const body = steadyBody(state)
  void setLight(bulb.lightId, body.on ? { ...body, transitiontime: fade(FADE_MS) } : { on: false, transitiontime: 0 })
}

let interval: ReturnType<typeof setInterval> | undefined

export default async function activate(api: OrcaWorkerApi): Promise<void> {
  orca = api
  orcaBin = resolveOrca()
  spawnErrorLogged = false
  const stored = await api.storage.get(STORE_KEY)
  if (stored) store = normalise(stored)

  api.panels.handle('deck.get', () => snapshot())

  api.panels.handle('deck.pair', async (input): Promise<PairResult> => {
    const bridgeIp = (input as { bridgeIp?: string })?.bridgeIp
    if (typeof bridgeIp === 'string' && bridgeIp.trim()) store.bridgeIp = bridgeIp.trim()
    try {
      const res = await hue('', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ devicetype: 'hue-bot-lights#device' }),
      })
      const key = res?.[0]?.success?.username
      const why = res?.[0]?.error?.description
      if (typeof key === 'string' && key) {
        store.appKey = key
        await save()
        lights = await listLights().catch(() => [])
        push()
        return { ok: true, detail: 'Paired with the bridge' }
      }
      return { ok: false, detail: why ? `Bridge said: ${why}` : 'Bridge did not issue a key' }
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) }
    }
  })

  api.panels.handle('deck.lights', async () => {
    if (!store.appKey) return { ok: false, detail: 'Pair with the bridge first' }
    try {
      lights = await listLights()
      push()
      return { ok: true, lights }
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) }
    }
  })

  /** The bot that already drives `lightId`, if any. One bulb, one bot. */
  const holderOf = (lightId: string, except: string): string | null => {
    for (const [other, bulb] of Object.entries(store.bots)) {
      if (other !== except && bulb.enabled && bulb.lightId === lightId) return other
    }
    return null
  }

  const nameOf = (lightId: string) => lights.find((l) => l.id === lightId)?.name ?? `Light ${lightId}`

  api.panels.handle('deck.map', async (input) => {
    const { bot, lightId } = (input ?? {}) as { bot?: string; lightId?: string }
    if (!bot || !lightId) return { ok: false, detail: 'Missing bot or light' }
    const holder = holderOf(lightId, bot)
    if (holder) return { ok: false, detail: `${nameOf(lightId)} is used by ${holder}` }
    // The bot's driver may have been off idling on another bulb: send it dark on its new one so
    // the old assignment cannot leave a lamp lit.
    await setLight(lightId, { on: false })
    store.bots[bot] = { ...(store.bots[bot] ?? {}), lightId, enabled: true }
    await save()
    // Switching on mid-idle must not wait for the next transition: paint the state now.
    syncBot(bot)
    push()
    return { ok: true }
  })

  api.panels.handle('deck.swap', async (input) => {
    const { bot, lightId } = (input ?? {}) as { bot?: string; lightId?: string }
    if (!bot || !lightId) return { ok: false, detail: 'Missing bot or light' }
    const holder = holderOf(lightId, bot)
    if (!holder) return { ok: false, detail: 'Nobody else drives that bulb; just pick it' }
    // Swap the two bulbs so neither bot loses its driver and no bulb is left orphaned.
    const mine = store.bots[bot]
    const theirs = store.bots[holder]!
    const previous = mine?.lightId
    store.bots[holder] = { ...theirs, lightId: previous && previous !== lightId ? previous : '', enabled: true }
    store.bots[bot] = { ...(mine ?? {}), lightId, enabled: true }
    if (!store.bots[holder]!.lightId) store.bots[holder]!.enabled = false
    await save()
    await setLight(theirs.lightId, { on: false })
    syncBot(bot)
    if (store.bots[holder]!.enabled) syncBot(holder)
    push()
    return { ok: true, detail: `Swapped with ${holder}` }
  })

  api.panels.handle('deck.toggle', async (input) => {
    const { bot } = (input ?? {}) as { bot?: string }
    if (!bot) return { ok: false, detail: 'Missing bot' }
    const bulb = store.bots[bot] ?? { lightId: '', enabled: false }
    const enabled = !bulb.enabled
    store.bots[bot] = { ...bulb, enabled }
    await save()
    // Turning the driver on paints the bot's current state at once; turning it off goes dark
    // at once. Later transitions come from the poll.
    if (enabled) syncBot(bot)
    else if (bulb.lightId) await setLight(bulb.lightId, { on: false })
    push()
    return { ok: true }
  })

  api.panels.handle('deck.rename', async (input) => {
    const { lightId, name } = (input ?? {}) as { lightId?: string; name?: string }
    if (!lightId) return { ok: false, detail: 'Missing bulb' }
    const trimmed = (name ?? '').trim()
    if (trimmed) store.names[lightId] = trimmed
    else delete store.names[lightId]
    await save()
    lights = lights.map((l) => {
      const renamed = bulbName(l.id, l.name)
      return { ...l, name: renamed, label: renamed }
    })
    push()
    return { ok: true }
  })

  api.panels.handle('deck.preview', async (input) => {
    const { bot, state } = (input ?? {}) as { bot?: string; state?: BotState }
    const bulb = bot ? store.bots[bot] : undefined
    const target = state ?? 'working'
    if (!bulb?.lightId) return { ok: false, detail: 'Pick a bulb for this bot first' }
    if (!store.appKey) return { ok: false, detail: 'Pair the bridge first' }
    // Play the effect, then repaint the bot's real status so a preview leaves no trace. Bounded by
    // its own duration, so a 30 s strobe is not cut off after three seconds.
    const style = styleOf(target)
    clearTimers(bot!)
    applyState(bot!, target)
    const ms = ['strobe', 'pulse'].includes(style.motion) ? Math.min(style.duration, 15) * 1000 : 3_000
    after(bot!, Math.max(2_000, ms), () => {
      clearTimers(bot!)
      syncBot(bot!)
    })
    return { ok: true }
  })

  api.panels.handle('deck.style', async (input) => {
    const { state, style } = (input ?? {}) as { state?: BotState; style?: StatusStyle }
    if (!state || !BOT_STATES.includes(state)) return { ok: false, detail: 'Unknown status' }
    if (!style) return { ok: false, detail: 'Missing style' }
    if (!(style.color in COLORS)) return { ok: false, detail: 'Pick a colour from the list' }
    if (!(style.motion in MOTIONS)) return { ok: false, detail: 'Pick a motion from the list' }
    if (!Number.isFinite(style.brightness)) return { ok: false, detail: 'Brightness must be a number' }
    store.styles = { ...store.styles, [state]: style }
    await save()
    // Repaint any bot sitting in this status, so the change is visible at once.
    for (const row of rows) if (row.state === state) syncBot(row.bot)
    push()
    return { ok: true }
  })

  api.panels.handle('deck.styleReset', async (input) => {
    const { state } = (input ?? {}) as { state?: BotState }
    if (!state || !BOT_STATES.includes(state)) return { ok: false, detail: 'Unknown status' }
    const rest = { ...store.styles }
    delete rest[state]
    store.styles = rest
    await save()
    for (const row of rows) if (row.state === state) syncBot(row.bot)
    push()
    return { ok: true }
  })

  await poll()
  interval = setInterval(() => void poll(), POLL_MS)
  ;(interval as { unref?: () => void }).unref?.()
  // A reload keeps the bridge's last lit lamps but loses our memory of it: paint every mapped
  // bulb to its bot's real state now, so a lamp never sits lit for a bot that already stopped.
  for (const bot of Object.keys(store.bots)) syncBot(bot)
  api.log(`hue-bot-lights: started on ${store.bridgeIp}${store.appKey ? '' : ' (unpaired)'} (orca: ${orcaBin})`)
  // Already paired? Fetch the bulb list up front so the dropdowns are filled without a manual
  // "Refresh bulbs" — a plugin reload keeps the stored app key but not the in-memory lights.
  if (store.appKey) {
    void listLights()
      .then((found) => {
        lights = found
        push()
      })
      .catch(() => {
        // bridge down at boot; the poll loop and Refresh bulbs will retry
      })
  }
}

export function deactivate(): void {
  if (interval) clearInterval(interval)
  interval = undefined
  // Unloading the deck should not leave every working bot's lamp stranded lit: go dark on the
  // way out. Fire-and-forget on purpose — the worker is being torn down.
  for (const bulb of Object.values(store.bots)) {
    if (bulb.enabled && bulb.lightId && store.appKey) void setLight(bulb.lightId, { on: false })
  }
}
