// The deck's sidebar panel. Pure render: the worker owns the Hue bridge and the `orca` CLI and
// pushes a fresh snapshot on every poll, so this file holds the last one and sends requests.
import {
  atom,
  Badge,
  Box,
  Button,
  Card,
  Collapsible,
  EmptyState,
  Heading,
  Input,
  Link,
  Row,
  Select,
  Separator,
  Slider,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  read,
  set,
  plugin,
  type PanelContext,
} from 'orca'
import './contract.ts'
import {
  BOT_STATES,
  COLORS,
  DEFAULT_STYLES,
  MOTIONS,
  type BotState,
  type BotRow,
  type ColorName,
  type DeckSnapshot,
  type Motion,
  type StatusStyle,
  toneForHue,
} from './protocol.ts'

const EMPTY_DECK: DeckSnapshot = {
  bridgeIp: '192.168.1.10',
  paired: false,
  error: null,
  rows: [],
  lights: [],
  styles: DEFAULT_STYLES,
}

/** What each state says in words, and the colour of its swatch. These mirror the bulb: working is
 *  dark orange, so it shares the warning tone with attention (brightness is what separates them). */
const STATES: Record<BotState, { label: string; tone: 'accent' | 'success' | 'neutral' | 'warning' | 'danger' }> = {
  attention: { label: 'Needs you', tone: 'warning' },
  done: { label: 'Done', tone: 'success' },
  working: { label: 'Working', tone: 'warning' },
  lost: { label: 'Lost', tone: 'danger' },
  idle: { label: 'Idle', tone: 'neutral' },
  paused: { label: 'Paused', tone: 'neutral' },
  offline: { label: 'Offline', tone: 'neutral' },
}

/** What matters on top; unmapped bots keep their own group at the bottom. */
const ORDER: BotState[] = ['attention', 'done', 'working', 'lost', 'idle', 'paused', 'offline']

const deck = atom<DeckSnapshot>('deck', EMPTY_DECK)
const ip = atom('ip', '192.168.1.10')
const busy = atom<string | null>('busy', null)
const notice = atom<string | null>('notice', null)

/** Runs one worker request, surfacing a failure in the panel instead of throwing. */
async function call(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn()
  } catch (e) {
    set(notice, e instanceof Error ? e.message : String(e))
  }
}

/** Runs one worker request and shows its detail (success or refusal) in the notice band. */
function request(name: keyof import('orca').PluginRequests, input: object, key: string): void {
  set(busy, key)
  void call(async () => {
    const res = (await plugin.request(name as never, input as never)) as { detail?: string } | null
    if (res?.detail) set(notice, res.detail)
  }).finally(() => set(busy, null))
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('deck.changed', (p) => {
      set(deck, p.deck)
      set(ip, p.deck.bridgeIp)
    })
  )
  void plugin.request('deck.get', {}).then(
    (d) => set(deck, d),
    (e) => set(notice, e instanceof Error ? e.message : String(e))
  )
}

function pair(): void {
  set(busy, 'pair')
  void call(async () => {
    const res = await plugin.request('deck.pair', { bridgeIp: read(ip) })
    set(notice, res.detail)
  }).finally(() => set(busy, null))
}

/** "4m", "2s", "1h" — how long a bot has been in its current state. */
function age(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  return `${Math.floor(seconds / 3600)}h`
}

function header(row: BotRow, on: boolean): string {
  if (!on) return STATES[row.state].label
  return `${STATES[row.state].label} · ${age(row.since)}`
}

function BotRowView(props: { row: BotRow; on: boolean }) {
  const { row, on } = props
  const busyId = read(busy)
  const busyHere = busyId === row.bot
  const state = STATES[row.state]
  const taken = row.lights.find((l) => l.id === row.lightId && l.claimedBy)
  return (
    <Box
      border={row.state === 'attention' ? 'warning' : on ? state.tone : 'neutral'}
      background={on ? toneForHue(row.hue) : 'none'}
      radius="md"
      padding="sm"
      direction="column"
      gap="xs"
    >
      <Row justify="between" align="center" gap="sm">
        <Row gap="xs" align="center">
          <Text tone={on ? state.tone : 'neutral'} muted={!on}>
            ●
          </Text>
          <Text>{row.bot}</Text>
        </Row>
        <Switch
          label={'\u00a0'}
          checked={row.enabled}
          disabled={busyId !== null}
          onChange={() => request('deck.toggle', { bot: row.bot }, row.bot)}
        />
      </Row>

      <Row justify="between" align="center" gap="sm">
        <Text tone={on ? state.tone : 'neutral'} muted={!on} size="xs">
          {header(row, on)}
        </Text>
        <Row gap="xs" align="center" wrap>
          <Box grow>
            <Select
              label="Bulb"
              labelHidden
              value={row.lightId || undefined}
              placeholder={read(deck).paired ? 'Pick a bulb' : 'Pair the bridge first'}
              disabled={!read(deck).paired || !row.lights.length || busyId !== null}
              options={row.lights.map((l) => ({ value: l.id, label: l.label, disabled: l.claimedBy !== null }))}
              onChange={(lightId) => request('deck.map', { bot: row.bot, lightId }, row.bot)}
            />
          </Box>
          {taken ? (
            <Button size="sm" variant="outline" disabled={busyId !== null} onPress={() => request('deck.swap', { bot: row.bot, lightId: row.lightId }, row.bot)}>
              Swap
            </Button>
          ) : null}
        </Row>
      </Row>

      {busyHere ? (
        <Text muted size="xs">
          working…
        </Text>
      ) : null}
    </Box>
  )
}


/** A local draft of one status's look, saved when the person presses Save. */
const draft = atom<Record<string, StatusStyle> | null>('draft', null)

function StyleEditor(props: { state: BotState; saved: StatusStyle; bot: string }) {
  const { state, saved, bot } = props
  const busyId = read(busy)
  const drafts = read(draft) ?? {}
  const cur = drafts[state] ?? saved
  const meta = STATES[state]
  const put = (patch: Partial<StatusStyle>) => {
    if (patch.motion !== undefined && patch.motion !== cur.motion && patch.motion !== 'strobe' && patch.motion !== 'pulse') {
      // Steady-like motions have no duration; keep the field but it stops mattering.
    }
    set(draft, { ...drafts, [state]: { ...cur, ...patch } })
  }
  const dirty =
    cur.color !== saved.color ||
    cur.brightness !== saved.brightness ||
    cur.motion !== saved.motion ||
    cur.duration !== saved.duration
  const timed = cur.motion === 'strobe' || cur.motion === 'pulse'

  return (
    <Box border radius="md" padding="sm" direction="column" gap="sm">
      <Row justify="between" align="center" gap="sm">
        <Text>{meta.label}</Text>
        <Text muted size="xs">
          {MOTIONS[cur.motion].hint}
        </Text>
      </Row>

      <Select
        label="Colour"
        value={cur.color}
        disabled={busyId !== null}
        options={(Object.keys(COLORS) as ColorName[]).map((c) => ({ value: c, label: COLORS[c].label }))}
        onChange={(v) => put({ color: v as ColorName })}
      />

      <Slider
        label="Brightness"
        value={cur.brightness}
        min={0}
        max={100}
        step={5}
        showValue
        disabled={busyId !== null || cur.color === 'off'}
        onChange={(v) => put({ brightness: v })}
      />

      <Select
        label="Motion"
        value={cur.motion}
        disabled={busyId !== null}
        options={(Object.keys(MOTIONS) as Motion[]).map((m) => ({ value: m, label: MOTIONS[m].label }))}
        onChange={(v) => put({ motion: v as Motion })}
      />

      {timed ? (
        <Slider
          label="Runs for (seconds)"
          value={cur.duration}
          min={0}
          max={300}
          step={5}
          showValue
          disabled={busyId !== null}
          onChange={(v) => put({ duration: v })}
        />
      ) : null}

      <Row gap="xs" wrap>
        <Button
          size="sm"
          disabled={busyId !== null || !dirty}
          onPress={() => request('deck.style', { state, style: cur }, state)}
        >
          Save
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busyId !== null || bot === ''}
          onPress={() => request('deck.preview', { bot, state }, `preview-${state}`)}
        >
          Preview
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busyId !== null}
          onPress={() => {
            const rest = { ...drafts }
            delete rest[state]
            set(draft, rest)
            request('deck.styleReset', { state }, state)
          }}
        >
          Reset
        </Button>
      </Row>
    </Box>
  )
}

function Customize(props: { deck: DeckSnapshot }) {
  const d = props.deck
  const previewBot = d.rows.find((r) => r.enabled && r.lightId)?.bot ?? ''
  return (
    <Stack gap="sm">
      <Text muted size="xs">
        Pick a colour, brightness and motion for each status. Preview plays it on {previewBot ? `the ${previewBot} bulb` : 'a bulb'} and then restores the bot.
      </Text>
      {BOT_STATES.map((st) => (
        <StyleEditor key={st} state={st} saved={d.styles[st]} bot={previewBot} />
      ))}
    </Stack>
  )
}

function About() {
  return (
    <Stack gap="sm">
      <Text>
        Hue Bot Lights is an Orca plugin. It gives each Orca bot its own Philips Hue bulb, so you
        can see which agent is working, waiting or finished from anywhere in the room.
      </Text>

      <Separator />

      <Stack gap="xs">
        <Text muted size="xs">
          Author
        </Text>
        <Link href="https://github.com/zonay">Zafer Onay</Link>
        <Link href="https://x.com/zfronay">x.com/zfronay</Link>
        <Link href="https://github.com/zonay/hue-bot-lights">github.com/zonay/hue-bot-lights</Link>
      </Stack>

      <Separator />

      <Stack gap="xs">
        <Text muted size="xs">
          License
        </Text>
        <Text size="xs">
          Apache License, Version 2.0. Copyright 2026 Zafer Onay.
        </Text>
        <Text size="xs">
          Licensed under the Apache License, Version 2.0; you may not use this project except in
          compliance with the License. You may obtain a copy at{' '}
          <Link href="https://www.apache.org/licenses/LICENSE-2.0">apache.org/licenses/LICENSE-2.0</Link>.
        </Text>
        <Text muted size="xs">
          Distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either
          express or implied.
        </Text>
      </Stack>

      <Separator />

      <Stack gap="xs">
        <Text muted size="xs">
          Not affiliated
        </Text>
        <Text size="xs">
          This plugin is not affiliated with, endorsed by, or produced by Signify or Philips. Hue is
          a trademark of Signify Holding. It is not affiliated with Orca either.
        </Text>
      </Stack>
    </Stack>
  )
}

export default function Panel() {
  const d = read(deck)
  const message = read(notice)
  const busyId = read(busy)
  const mapped = d.rows.filter((r) => r.enabled && !!r.lightId)
  const unmapped = d.rows.filter((r) => !r.enabled || !r.lightId)
  const sorted = [...mapped].sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state))

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="sm">
        <Stack gap="xs">
          <Heading level={2}>Hue Bot Lights</Heading>
          <Text muted size="xs">
            One Hue bulb per bot. See which agent is working, waiting or done.
          </Text>
        </Stack>
        <Badge tone={!d.paired ? 'neutral' : d.error ? 'danger' : 'success'}>
          {!d.paired ? 'unpaired' : d.error ? 'bridge down' : d.bridgeIp}
        </Badge>
      </Row>

      <Tabs label="View">
        <Tab value="deck" label="Deck">
      {message ? (
        <Card title="Bridge" description={message}>
          <Button variant="ghost" onPress={() => set(notice, null)}>
            Dismiss
          </Button>
        </Card>
      ) : null}

      {!d.paired ? (
        <Card
          title="Pair with the bridge"
          description="Press the round link button on the Hue bridge, then pair within 30 seconds."
        >
          <Stack gap="sm">
            <Input label="Bridge IP" value={read(ip)} onChange={(v) => set(ip, v)} />
            <Button disabled={busyId !== null} onPress={pair}>
              Pair now
            </Button>
            <Text muted size="xs">
              The app key stays in this plugin's own storage, never in the repository.
            </Text>
          </Stack>
        </Card>
      ) : (
        <Stack gap="sm">
          {sorted.length ? (
            sorted.map((r) => <BotRowView key={r.bot} row={r} on={r.enabled} />)
          ) : (
            <EmptyState title="No bots connected yet" description="Pick a bulb for a bot below and it lights up." />
          )}

          {unmapped.length ? (
            <>
              <Separator />
              <Collapsible title={`Not connected (${unmapped.length})`} defaultOpen={false}>
                <Stack gap="sm">
                  {unmapped.map((r) => (
                    <BotRowView key={r.bot} row={r} on={false} />
                  ))}
                </Stack>
              </Collapsible>
            </>
          ) : null}

          <Separator />
          <Row gap="sm" wrap>
            <Button
              variant="outline"
              disabled={busyId !== null}
              onPress={() => {
                set(busy, 'lights')
                void call(async () => {
                  const res = await plugin.request('deck.lights', {})
                  if (!res.ok && res.detail) set(notice, res.detail)
                }).finally(() => set(busy, null))
              }}
            >
              Refresh bulbs
            </Button>
            <Button
              variant="ghost"
              disabled={busyId !== null || !sorted.length}
              onPress={() => request('deck.preview', { bot: sorted[0]?.bot, state: 'attention' }, 'preview')}
            >
              Preview "needs you"
            </Button>
            <Button
              variant="ghost"
              disabled={busyId !== null}
              onPress={() => {
                if (confirm('Re-pair this plugin with the bridge?')) pair()
              }}
            >
              Re-pair
            </Button>
          </Row>
        </Stack>
      )}
        </Tab>
        <Tab value="customize" label="Customize">
          <Customize deck={d} />
        </Tab>
        <Tab value="about" label="About">
          <About />
        </Tab>
      </Tabs>
    </Stack>
  )
}
