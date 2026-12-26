// Declares this plugin's worker requests and worker→panel events once, so the worker's
// `panels.handle`/`panels.post` and the panel's `plugin.request`/`plugin.on` share one contract.
import type { ActionResult, BotState, DeckSnapshot, Light, PairResult, StatusStyle } from './protocol.ts'

declare module 'orca' {
  interface PluginRequests {
    'deck.get': { input: Record<string, never>; output: DeckSnapshot }
    'deck.pair': { input: { bridgeIp?: string }; output: PairResult }
    'deck.lights': { input: Record<string, never>; output: ActionResult & { lights?: Light[] } }
    'deck.map': { input: { bot: string; lightId: string }; output: ActionResult }
    /** Takes a bulb from the bot that holds it and gives it to `bot` in one step. */
    'deck.swap': { input: { bot: string; lightId: string }; output: ActionResult }
    'deck.toggle': { input: { bot: string }; output: ActionResult }
    'deck.rename': { input: { lightId: string; name: string }; output: ActionResult }
    /** Plays one state's light briefly on a bulb, then restores the bot's real status. */
    'deck.preview': { input: { bot: string; state: BotState }; output: ActionResult }
    /** Saves how one status looks. */
    'deck.style': { input: { state: BotState; style: StatusStyle }; output: ActionResult }
    /** Puts one status back to its shipped look. */
    'deck.styleReset': { input: { state: BotState }; output: ActionResult }
  }

  interface PluginPanelEvents {
    'deck.changed': { deck: DeckSnapshot }
  }
}
