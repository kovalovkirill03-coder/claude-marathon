export type Window = { pct: number; reset?: number }
export type Readings = { five?: Window; week?: Window }
export type Limits = { tokens?: number; five?: number; week?: number }
export type Phase = 'running' | 'waiting' | 'paused' | 'done'

export type Run = {
  task: string
  limits: Limits
  phase: Phase
  spent: number
  /** Turns in a row in which no tool was used. */
  idle: number
  /** Failed turns in a row. */
  errors: number
  /** The model was told to wrap up. */
  isWrapping: boolean
  /** Subagents' tool calls are refused, since the limit was hit. */
  isCut: boolean
  /** When the week's window ended as the run began. */
  weekReset?: number
  resumeAt?: number
  why?: string
}

declare module 'claude-code' {
  interface PluginState {
    marathon: { run: Run | null }
  }
}
