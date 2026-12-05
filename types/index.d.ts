export type ReadAloudFlag = boolean

declare module 'claude-code' {
  interface PluginState {
    'read-aloud': { on: boolean; muted: boolean }
  }
}
