// Check scenarios for `orca plugin check`. The default empty deck never draws a row, so a broken
// row control (a picker that stops showing its bulb, say) passes silently. These draw real rows.
const seeded = {
  storage: {
    deck: {
      bridgeIp: '192.168.1.10',
      appKey: 'test-key',
      bots: { BadGuy: { lightId: '3', enabled: true, hue: 'blue' } },
      names: { '3': 'Desk', '4': 'Lamp' },
    },
  },
}

export default {
  'a mapped bot shows its bulb': seeded,
  'a finished bot is green': {
    storage: {
      deck: {
        bridgeIp: '192.168.1.10',
        appKey: 'test-key',
        bots: { BadGuy: { lightId: '3', enabled: true } },
        names: { '3': 'Desk' },
        styles: { done: { color: 'green', brightness: 70, motion: 'fade', duration: 120 } },
      },
    },
  },
}
