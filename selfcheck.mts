// Throwaway live check: readBots sees every bot, a bulb belongs to one bot, and the state machine
// turns working → idle into `done` only once.
import assert from 'node:assert'
import { readBots, lightsFor, setTestState, nextStateForTest, steadyForTest, setStyleForTest, styleForTest } from './src/worker.ts'
import { IDENTITY_HUES, toneForHue } from './src/protocol.ts'

// The live half needs a running Orca with at least one bot; skip it quietly on a machine without
// one, so this file is useful in CI and to anyone who clones the repo.
const rows = await readBots()
const STATES = ['working', 'attention', 'idle', 'paused', 'offline']
for (const r of rows) {
  assert.ok(STATES.includes(r.state), `bad state for ${r.bot}: ${r.state}`)
}
if (!rows.length) console.log('selfcheck: no Orca roster here, live half skipped')

// One bulb, one bot.
setTestState({ 'Bot A': { lightId: '1', enabled: true }, 'Bot B': { lightId: '3', enabled: true } }, [
  { id: '1', name: 'Living room', label: 'Living room', claimedBy: null },
  { id: '3', name: 'Desk', label: 'Desk', claimedBy: null },
])
assert.equal(lightsFor('Bot A').find((l) => l.id === '3')?.claimedBy, 'Bot B', 'A must see bulb 3 claimed by B')
assert.equal(lightsFor('Bot A').find((l) => l.id === '1')?.claimedBy, null, 'A keeps its own bulb')
assert.equal(lightsFor('Bot B').find((l) => l.id === '3')?.claimedBy, null, 'B owns bulb 3')
setTestState({ 'Bot A': { lightId: '1', enabled: true }, 'Bot B': { lightId: '3', enabled: false } }, [
  { id: '1', name: 'Living room', label: 'Living room', claimedBy: null },
  { id: '3', name: 'Desk', label: 'Desk', claimedBy: null },
])
assert.equal(lightsFor('Bot A').find((l) => l.id === '3')?.claimedBy, null, 'a disabled driver claims nothing')

// Done fires only on working → idle.
let s = nextStateForTest('X', 'working', 'working')
assert.equal(s, 'working')
s = nextStateForTest('X', 'idle', 'working')
assert.equal(s, 'done', 'working → idle is done')
s = nextStateForTest('X', 'idle', 'idle')
assert.equal(s, 'idle', 'a bot that was already idle stays idle, never done')
s = nextStateForTest('X', 'idle', 'paused')
assert.equal(s, 'idle', 'unpausing into idle is not a finish')
// Lost, not offline, when a working bot's server drops.
assert.equal(nextStateForTest('X', 'offline', 'working'), 'lost')
assert.equal(nextStateForTest('X', 'offline', 'lost'), 'offline', 'lost lapses to plain offline')
assert.equal(nextStateForTest('X', 'offline', 'idle'), 'offline')

// The theme ships working as dim orange and attention as the same orange, brighter.
const working = steadyForTest('working')
const attention = steadyForTest('attention')
assert.equal(working.on, true, 'working is lit')
assert.equal(working.hue, attention.hue, 'working and attention are both orange')
assert.ok((working.bri as number) < (attention.bri as number) / 2, 'working is much dimmer than attention')
assert.equal(attention.bri, 254, 'attention is the loudest by default')
for (const st of ['idle', 'paused', 'offline'] as const) assert.equal(steadyForTest(st).on, false, `${st} is dark`)

// Custom styles drive the bulb: brightness is a percentage of full, colour comes from the preset.
assert.equal(styleForTest('working').color, 'orange', 'default working colour')
setStyleForTest('working', { color: 'blue', brightness: 50 })
const blue = steadyForTest('working')
assert.equal(blue.hue, 44000, 'blue preset hue reaches the bridge')
assert.equal(blue.bri, 127, '50% brightness is 127 of 254')
setStyleForTest('working', { brightness: 0 })
assert.equal(steadyForTest('working').on, false, 'zero brightness is dark')
setStyleForTest('working', { brightness: 100, color: 'off' })
assert.equal(steadyForTest('working').on, false, 'the off colour is dark whatever the brightness')
assert.equal(styleForTest('working').motion, 'fade', 'an untouched field keeps its default')
setStyleForTest('working', { color: 'orange', brightness: 25 })

// Row tint: every hue must map to a real tone, and never to the state amber (attention's own).
for (const hue of Object.keys(IDENTITY_HUES)) {
  const t = toneForHue(hue as never)
  assert.ok(['success', 'warning', 'danger'].includes(t), `hue ${hue} mapped to a bogus tone`)
}
// A mapped bulb must always appear in that bot's own list, even before the bridge answers,
// otherwise the dropdown has no option matching its value and shows the placeholder instead.
setTestState({ A: { lightId: '7', enabled: true } }, [])
const ownOnly = lightsFor('A')
assert.equal(ownOnly.length, 1, 'the stored bulb is offered when the bridge list is empty')
assert.equal(ownOnly[0]!.id, '7')
assert.equal(lightsFor('B').length, 0, 'a bot with no bulb still offers nothing')

console.log('selfcheck OK')
