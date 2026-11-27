import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine, MockClock } from 'claude-code/testing'

const PANE = {
  title: 'Mission Control',
  isFocused: false,
  bodyColumns: 60,
  placement: 'dock',
  scroll: { offset: 0, bodyRows: 40 },
  view: {},
} as const

const NOW = 1_795_000_000_000
const SESSION = 's1'

// `session.id` answers `session.id` as it stands: a test moves it to switch sessions.
type World = { store: Map<string, unknown>; clock: MockClock; session: { id: string } }

// The engine beneath the plugin: session `id`, the store holding `stored` (or
// refusing every read when 'broken'), and the engine's cost total `cost`.
const world = (on: On, options: { id?: string; stored?: Record<string, unknown> | 'broken'; cost?: number } = {}): World => {
  const { id = SESSION, stored = {}, cost } = options
  const session = { id }
  const store = new Map<string, unknown>(stored === 'broken' ? [] : Object.entries(stored))
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, { HOME: '/home/me' })
  on('store.get', (_, e) => (stored === 'broken' ? { deny: 'store unreadable' } : { value: store.get(e.key) }))
  on('store.set', (_, e) => {
    store.set(e.key, JSON.parse(JSON.stringify(e.value)))
    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    store.delete(e.key)
    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('session.id', () => ({ value: session.id }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('classic.SessionStart', () => ({}))
  on('session.root', () => ({ value: '/home/me/repo' }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.usage', () => ({
    value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [], ...(cost === undefined ? {} : { cost: { usd: cost } }) },
  }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('tool.register', () => ({ value: { tool: 'mcp__mission-control__step' } }))
  on('command.register', () => ({ value: { command: 'mission-control' } }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('http.fetch', () => ({ deny: 'offline' }))
  on('agent.spawn', () => ({ agentId: 'a1', model: 'claude-opus-5-5' }))
  on('turn.complete', () => ({ text: 'Done' }))
  return { store, clock, session }
}

// `$.state` held by the test, so it can be reset as the engine resets it when a
// `/clear`, `/resume` or `/branch` moves the process to another session.
const heldState = (on: On): { reset: () => void } => {
  const held = new Map<string, { value: unknown; version: number }>()
  on('state.get', (_, e) => ({ value: held.get(e.key) ?? { value: undefined, version: 0 } }) as never)
  on('state.set', (_, e) => {
    const cur = held.get(e.key) ?? { value: undefined, version: 0 }
    if (e.ifVersion !== undefined && e.ifVersion !== cur.version) return { value: { isSet: false, version: cur.version } } as never
    held.set(e.key, { value: JSON.parse(JSON.stringify(e.value)), version: cur.version + 1 })
    return { value: { isSet: true, version: cur.version + 1 } } as never
  })
  return { reset: () => held.clear() }
}

// One main-thread model request of 1000 uncached tokens, answered beneath the plugin.
const answerSteps = (on: On): void => {
  on('turn.step', async function* (_: unknown, e: { turnId: string; index: number }) {
    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'x',
      toolUses: [],
      stopReason: 'end_turn',
      usage: { model: 'claude-opus-5-5', input_tokens: 1000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    }
  } as never)
}
const mainStep = async ($: Engine): Promise<void> => {
  const stream = $.turn.step({ turnId: 't9', index: 0, model: 'claude-opus-5-5', messages: [], system: [], tools: [] } as never)
  for await (const _ of stream as AsyncIterable<unknown>) void _
}

const start = async ($: Engine): Promise<void> => {
  await $.session.start({ cwd: '/home/me/repo', surface: null, isInteractive: true })
}

const end = async ($: Engine, reason: 'other' | 'clear' = 'other', id = SESSION): Promise<void> => {
  await $.session.end({ reason, sessionId: id, resume: { id } })
}

// One subagent that sends 1M uncached tokens to Opus 5.5 ($4 built in) and ends.
const runAgent = async ($: Engine): Promise<void> => {
  await $.agent.spawn({
    tool_use_id: 'toolu_1',
    prompt: 'Map the code',
    description: 'Map the code',
    subagentType: 'Explore',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'claude-opus-5-5',
    background: false,
    fork: false,
  })
  await $.turn.complete({
    turnId: 't1',
    agentId: 'a1',
    reason: 'answer',
    answer: 'Done',
    durationMs: 1000,
    isAborted: false,
    usage: { model: 'claude-opus-5-5', input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  })
}

// Every drawing's alt text in the desktop pane.
const alts = async ($: Engine): Promise<string[]> => {
  const ui = await $.ui.mount({ plugin: 'mission-control', surface: 'desktop', component: 'Pane', requestId: 'mission-control', props: PANE })
  const rows = await ui.findAll({ type: 'Svg' })
  await ui.unmount()
  return rows.map(r => String(r.props.alt))
}

const run = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'a1',
  agentId: 'a1',
  type: 'Explore',
  description: 'Map the code',
  model: 'claude-opus-5-5',
  status: 'done',
  startedAt: NOW - 60_000,
  endedAt: NOW - 30_000,
  contextTokens: 1000,
  contextMax: 1_000_000,
  tokens: 1_000_000,
  inputTokens: 1_000_000,
  outputTokens: 0,
  costUsd: 4,
  steps: 1,
  round: 1,
  ...over,
})

const snapshot = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1,
  savedAt: NOW - 10_000,
  agents: [run()],
  main: { model: 'claude-opus-5-5', effort: 'high', tokens: 2_000_000, inputTokens: 1_900_000, outputTokens: 100_000, costUsd: 12.5 },
  expanded: [],
  ...over,
})

test('a session ending writes its snapshot under its id', async ($, on) => {
  const { store } = world(on)
  await start($)
  await runAgent($)
  await end($)

  expect(store.get('session:s1')).toEqual(
    expect.objectContaining({ v: 1, agents: [expect.objectContaining({ id: 'a1', status: 'done', costUsd: 4 })] }),
  )
})

test('an empty session writes no snapshot', async ($, on) => {
  const { store } = world(on)
  await start($)
  await end($)

  expect(store.has('session:s1')).toBe(false)
})

test('a resumed session shows its snapshot', async ($, on) => {
  world(on, { stored: { 'session:s1': snapshot() }, cost: 16.5 })
  await start($)

  const all = await alts($)
  expect(all.some(a => a.includes('$12.5 ·') && a.includes('2.0M tokens') && !a.includes('~$'))).toBe(true)
  expect(all.some(a => a.includes('Map the code') && a.includes('finished'))).toBe(true)
  expect(all.some(a => a.includes('Main thread: Opus 5.5 · high'))).toBe(true)
})

test('a run still working when the process ended comes back interrupted', async ($, on) => {
  world(on, { stored: { 'session:s1': snapshot({ agents: [run({ status: 'running', endedAt: undefined, isStopRequested: true })] }) } })
  on('tool.call', () => ({ result: 'read' }))
  await start($)

  const all = await alts($)
  expect(all.some(a => a.includes('Map the code') && a.includes('interrupted'))).toBe(true)
  // A stop asked for before is not carried over: its parent may resume it.
  const call = await $.tool.call({ tool: 'Read', file_path: '/home/me/repo/a.ts', agentId: 'a1' })
  expect(JSON.stringify(call)).toContain('read')
  expect(JSON.stringify(call)).not.toContain('Stopped by the person')
})

test('a hot reload does not add the snapshot twice', async ($, on) => {
  world(on, { stored: { 'session:s1': snapshot() } })
  await start($)
  await start($)

  const all = await alts($)
  expect(all.some(a => a.includes('$12.5 ·') && a.includes('2.0M tokens'))).toBe(true)
  expect(all.filter(a => a.includes('Map the code'))).toHaveLength(1)
})

test('a resumed session with no snapshot shows the engine total as restored', async ($, on) => {
  world(on, { cost: 3.25 })
  await start($)

  expect((await alts($)).some(a => a.includes('~$3.25'))).toBe(true)
})

test('a new session with no cost yet shows no restored total', async ($, on) => {
  world(on, { cost: 0 })
  await start($)

  expect((await alts($)).some(a => a.includes('~$'))).toBe(false)
})

test('another session id does not take the snapshot', async ($, on) => {
  world(on, { id: 's2', stored: { 'session:s1': snapshot() } })
  await start($)

  expect((await alts($)).some(a => a.includes('Map the code'))).toBe(false)
})

test('a damaged snapshot is ignored whole', async ($, on) => {
  world(on, { stored: { 'session:s1': snapshot({ agents: [run({ costUsd: 'four' })] }) } })
  await start($)

  const all = await alts($)
  expect(all.some(a => a.includes('Map the code'))).toBe(false)
  expect(all.some(a => a.includes('$12.5 ·'))).toBe(false)
})

test('an unreadable store is never written over', async ($, on) => {
  const { store } = world(on, { stored: 'broken' })
  await start($)
  await runAgent($)
  await end($)

  expect(store.has('session:s1')).toBe(false)
})

test('a clear writes the old session and leaves the new one empty', async ($, on) => {
  const { store, session } = world(on)
  const state = heldState(on)
  answerSteps(on)
  await start($)
  await runAgent($)
  await end($, 'clear')
  session.id = 's2'
  state.reset()
  await $.classic.SessionStart({ source: 'clear' })
  await mainStep($)
  await end($, 'other', 's2')

  expect(store.get('session:s1')).toEqual(expect.objectContaining({ agents: [expect.objectContaining({ id: 'a1' })] }))
  expect(store.get('session:s2')).toEqual(expect.objectContaining({ agents: [], main: expect.objectContaining({ tokens: 1000 }) }))
})

test('a resume inside the process brings the other session back at its SessionStart', async ($, on) => {
  const { session } = world(on, { stored: { 'session:s2': snapshot() } })
  const state = heldState(on)
  await start($)
  await end($, 'other')
  session.id = 's2'
  state.reset()
  await $.classic.SessionStart({ source: 'resume' })

  const all = await alts($)
  expect(all.some(a => a.includes('$12.5 ·') && a.includes('2.0M tokens'))).toBe(true)
  expect(all.some(a => a.includes('Map the code'))).toBe(true)
})

// A tick that lands after `session.end` and before the engine moves to the new
// id must not leave the new session unchecked, or its first write would cover
// the snapshot it should have shown.
test('a tick between the end and the new id does not lose the resumed snapshot', async ($, on) => {
  const { store, clock, session } = world(on, { stored: { 'session:s2': snapshot() } })
  const state = heldState(on)
  answerSteps(on)
  await start($)
  await runAgent($)
  await end($, 'other')
  await clock.advance(1000)
  session.id = 's2'
  state.reset()
  await clock.advance(1000)
  await mainStep($)
  await end($, 'other', 's2')

  expect(store.get('session:s2')).toEqual(expect.objectContaining({ main: expect.objectContaining({ tokens: 2_001_000 }) }))
})

test('old snapshots past the limit go first', async ($, on) => {
  const many: Record<string, unknown> = {}
  for (let i = 0; i < 205; i++) many[`session:old${i}`] = snapshot({ savedAt: NOW - 1_000_000 + i })
  const { store, clock } = world(on, { stored: { prices: { keep: true }, ...many } })
  await start($)
  await clock.settle()

  const left = [...store.keys()].filter(k => k.startsWith('session:'))
  expect(left).toHaveLength(200)
  expect(store.has('session:old0')).toBe(false)
  expect(store.has('session:old204')).toBe(true)
  expect(store.has('prices')).toBe(true)
})
