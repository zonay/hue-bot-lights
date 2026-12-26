# Hue Bot Lights

**An Orca plugin that gives every Orca bot its own Philips Hue bulb.**

Each bot gets its own bulb, so you can see which agent is working, waiting or finished without
switching windows.

Hue Bot Lights is a plugin for [Orca](https://orca.dev): it reads Orca's bot roster, watches what
each bot is doing, and drives a Philips Hue bulb for each one. A lamp goes dim orange while a bot
works, strobes orange when it needs you, glows green when it finishes, and drops to dim red if it
falls over.

![The Hue Bot Lights panel in Orca's sidebar, showing three bots with their bulb pickers and statuses: one Done in green, two Idle, and three not connected](docs/screenshot.jpg)

> Not affiliated with Signify, Philips or Orca. Hue is a trademark of Signify Holding.

## Why this one

There are plenty of scripts that flash a Hue bulb when an agent finishes. This is different:

- **It knows your bots, not your hooks.** No hook installers, no daemon, no per-agent setup. It
  reads the roster Orca already keeps, so every bot appears with no configuration — including
  bots on your paired servers.
- **One bulb per bot.** Each bulb belongs to one bot, so you can see *which* one needs you,
  not just that *something* does.
- **Every status is yours to design.** Colour, brightness and motion are configurable per status,
  with a preview before you commit.

## Statuses

| State | Meaning | Shipped look |
|---|---|---|
| **Working** | an agent of that bot is running | orange, 25%, fades in and stays |
| **Needs you** | blocked or waiting on a person | orange, 100%, hard strobe for 30 s then steady |
| **Done** | finished a stretch of work | green, 70%, fades in, holds 2 min, fades out |
| **Lost** | was working, then its server stopped answering | red, 15%, steady 5 min then off |
| **Idle** | nothing running | off |
| **Paused** | you paused the bot | off |
| **Offline** | its paired server did not answer | off |

Brightness and motion are what separate "working" from "needs you": both are orange, so a busy
bulb never competes with one that wants you.

## Customising

Open the **Customize** tab. Every status gets:

- a **colour** — 14 presets from red around the wheel to white
- a **brightness** — 0 to 100%
- a **motion** — steady, fade in, breathe, pulse or strobe
- a **duration** for pulse and strobe, in seconds (0 runs until the status changes)

**Preview** plays the status on a mapped bulb and then restores the bot's real one.
**Reset** returns a status to its shipped look.

The strobe flashes hard by design. That is a real photosensitivity concern, so it is bounded by
its duration and never flashes forever.

## Install

You need Orca, a Philips Hue bridge on the same network, and at least one colour-capable Hue bulb.

```sh
orca plugin install zonay/hue-bot-lights
```

Or in Orca: **Settings → Plugins → Install from Git** and paste
`https://github.com/zonay/hue-bot-lights`. The plugin runs its own code, so Orca asks you to
approve it and prints a fingerprint; re-run with `--approve <fingerprint>` to accept.

Then:

1. Open the **Hue Bot Lights** panel in the sidebar.
2. Press the round link button on your Hue bridge, then press **Pair now** within 30 seconds.
3. Pick a bulb next to each bot and switch it on.

## How it works

- A 5 s poll of `orca bot list` (the roster) and `orca worktree ps` (activity), locally and on
  every paired server, decides each bot's status.
- Effects fire only on a *change*, so a bot that stays working does not re-trigger its motion.
- A new status cancels whatever motion the previous one had running.
- It talks to the bridge over your LAN using the local v1 HTTP API. Nothing leaves your network
  and there is no account or telemetry.
- Your bridge IP, its app key and your bulb mapping live in the plugin's own storage, never in
  this repository.

## Development

```sh
npx tsc -p .                       # type check
node selfcheck.mts                 # logic checks (the live roster half skips when Orca is absent)
orca plugin validate .             # manifest
orca plugin check .                # renders each panel scenario
```

`src/panel.check.ts` seeds a synthetic deck so the check draws real rows instead of an empty
panel — an empty render is how a broken row control passes unnoticed.

## License

Apache License, Version 2.0. Copyright 2026 Zafer Onay. See [LICENSE](LICENSE) for the full text
and [NOTICE](NOTICE) for attribution.

## Author

Zafer Onay — [github.com/zonay](https://github.com/zonay) · [x.com/zfronay](https://x.com/zfronay)
