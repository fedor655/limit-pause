export type Hold = { text: string; until: number; lang: string }

declare module 'claude-code' {
  interface PluginState {
    'limit-pause': { hold: Hold | null }
  }
}
