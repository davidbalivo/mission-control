/**
 * `stopped`: the person stopped it from the panel. `interrupted`: it was still
 * running when its process ended, and the session came back without it.
 */
export type AgentStatus = 'running' | 'done' | 'failed' | 'stopped' | 'interrupted'

export type AgentRun = {
  id: string
  agentId?: string
  /** AgentId of the loop that spawned this run; absent when the main thread did. */
  parentAgentId?: string
  type: string
  description: string
  model: string
  effort?: string
  status: AgentStatus
  /** First start. Rows are ordered by it. */
  startedAt: number
  /** Start of the span the run is in or ended last; absent while it is `startedAt`. */
  resumedAt?: number
  /** End of that span; absent while the run works. */
  endedAt?: number
  /**
   * Earlier spans of work, `[start, end]`, oldest first, for a run its parent
   * resumed. The gaps between spans are left out of its time. Absent on runs
   * never resumed and on runs recorded before this field existed.
   */
  spans?: [number, number][]
  contextTokens: number
  contextMax: number
  tokens: number
  /** Tokens sent, cache reads and writes included. Absent on runs recorded before this field existed. */
  inputTokens?: number
  /** Tokens generated. Absent on runs recorded before this field existed. */
  outputTokens?: number
  costUsd: number
  steps: number
  round: number
  /** Self-reported by the worker through the `step` tool. */
  stepDone?: number
  stepTotal?: number
  stepNote?: string
  /** Set by the panel's stop: the run asks for nothing more and ends at its next model request. */
  isStopRequested?: boolean
}

export type Panel = {
  isCompact: boolean
  isDoneCollapsed: boolean
  /** Ids of runs that ended well, unfolded by their arrow. Absent in state saved before this field existed. */
  expanded?: string[]
}

/** Where the session works, for the header. */
export type Env = {
  /** Last segment of the session's root. */
  folder: string
  /** The root's parent, with the home directory as `~`. */
  path: string
  /** Current git branch, `@abc1234` on a detached HEAD; absent outside git. */
  branch?: string
}

/** One rate-limit window of the account, as the engine reports it. */
export type Limit = {
  /** `five_hour`, `seven_day` or `spend_limit`. */
  kind: string
  /** How much of the window is used, 0 to 100 (past 100 on an exceeded spend limit). */
  pct: number
}

/** The main thread: its model, its context and what its own requests used. */
export type Main = {
  model?: string
  effort?: string
  /** Input tokens of the last response; absent before the first response. */
  ctxTokens?: number
  /** The model's context window, in tokens. */
  ctxWindow?: number
  /** `ctxTokens` over `ctxWindow`, 0 to 100; absent before the first response. */
  ctxPct?: number
  /** Tokens sent (cache reads and writes included) plus tokens generated. */
  tokens: number
  inputTokens: number
  outputTokens: number
  /** Estimated from `PRICES`, as for the subagents. */
  costUsd: number
  /**
   * The main thread's turns, `[start, end]`, oldest first: each from its start
   * to its end, the waits between turns left out. Absent while no turn was seen
   * or rebuilt (a session saved before this field existed).
   */
  spans?: [number, number][]
  /** The main thread's turn in progress; absent between turns. Not saved. */
  turnId?: string
  /**
   * Start of the open span of that turn; absent between turns and while the
   * turn waits on the person or on a subagent (a pause). Not saved.
   */
  turnAt?: number
  /** How many calls of that turn still wait (a pause lasts until none does). Not saved. */
  waits?: number
  /**
   * True once the main thread's turns from before this panel kept them were
   * read back from the transcript, or never needed it. Saved.
   */
  isTurnsRebuilt?: boolean
  /** Empty off a subscription or before the first reading. */
  limits: Limit[]
  /** The session these figures belong to; absent until the panel checked it. */
  sessionId?: string
  /**
   * `costUsd` started from the engine's own total for what the panel did not
   * see (a session resumed with no snapshot): an estimate that also holds the
   * subagents of that time. Cleared when a rebuild from the transcript files
   * replaces it; a snapshot that keeps it asks for that rebuild at the next resume.
   */
  isCostRestored?: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'mission-control': {
      agents: AgentRun[]
      panel: Panel
      now: number
      env: Env
      main: Main
    }
  }
}
