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
// `refused` holds the store keys whose reads are refused, and KEYS refuses `store.keys`.
type World = { store: Map<string, unknown>; clock: MockClock; session: { id: string }; refused: Set<string> }
const KEYS = '(keys)'

// The engine beneath the plugin: session `id`, the store holding `stored` (or
// refusing every read when 'broken'), and the engine's cost total `cost`.
const world = (on: On, options: { id?: string; stored?: Record<string, unknown> | 'broken'; cost?: number } = {}): World => {
  const { id = SESSION, stored = {}, cost } = options
  const session = { id }
  const store = new Map<string, unknown>(stored === 'broken' ? [] : Object.entries(stored))
  const refused = new Set<string>()
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, { HOME: '/home/me' })
  on('store.get', (_, e) => (stored === 'broken' || refused.has(e.key) ? { deny: 'store unreadable' } : { value: store.get(e.key) }))
  on('store.set', (_, e) => {
    store.set(e.key, JSON.parse(JSON.stringify(e.value)))
    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    store.delete(e.key)
    return { value: undefined }
  })
  on('store.keys', () => (refused.has(KEYS) ? { deny: 'store unreadable' } : { value: [...store.keys()] }))
  on('session.id', () => ({ value: session.id }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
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
  return { store, clock, session, refused }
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
  expect(all.some(a => a.includes('Main agent: Opus 5.5 · high'))).toBe(true)
})

// The total time counts the spans with at least one run working: runs in
// parallel once, the gaps between runs not at all.
test('the subagents total time is the time some run was working', async ($, on) => {
  const HOUR = 3_600_000
  const agents = [
    run({ id: 'a1', agentId: 'a1', startedAt: NOW - 3 * HOUR, endedAt: NOW - 3 * HOUR + 60_000 }),
    run({ id: 'a2', agentId: 'a2', description: 'Run two', startedAt: NOW - 120_000, endedAt: NOW - 60_000 }),
    run({ id: 'a3', agentId: 'a3', description: 'Run three', startedAt: NOW - 90_000, endedAt: NOW - 30_000 }),
  ]
  world(on, { stored: { 'session:s1': snapshot({ agents }) } })
  await start($)

  // 1 minute alone, then 1:30 with two runs overlapping. Not 2:59:30 from first start to last end.
  expect(await totalOf($)).toMatch(/, 2:30$/)
})

test('the usage table sums the main thread and the subagents', async ($, on) => {
  world(on, { stored: { 'session:s1': snapshot() } })
  await start($)

  // Main $12.5 and 2.0M tokens, one subagent $4.00 and 1.0M tokens.
  expect(await usageOf($)).toBe('Usage: Main $12.5, 2.0M tokens; Subagents $4.00, 1.0M tokens, 0:30; Session $16.5, 3.0M tokens')
  // Only the session's cost is green.
  const source = await rowSource($, 'Usage')
  expect(source.match(/class="cG"[^>]*>[^<]*</g)?.map(m => m.slice(m.lastIndexOf('>') + 1, -1))).toEqual(['$16.5'])
  // The subagents' row shows no count of runs.
  expect(source).not.toContain('>·<')
  expect(source).not.toMatch(/>\s*agents?</)
})

test('before any subagent the table holds the main thread alone, its cost green', async ($, on) => {
  world(on, { stored: { 'session:s1': snapshot({ agents: [] }) } })
  await start($)

  expect(await usageOf($)).toBe('Usage: Main $12.5, 2.0M tokens')
  const source = await rowSource($, 'Usage')
  expect(source.match(/class="cG"[^>]*>[^<]*</g)?.map(m => m.slice(m.lastIndexOf('>') + 1, -1))).toEqual(['$12.5'])
  expect(source).not.toContain('Subagents')
})

test('a total over a restored estimate keeps its mark', async ($, on) => {
  const restored = snapshot({ main: { model: 'claude-opus-5-5', tokens: 0, inputTokens: 0, outputTokens: 0, costUsd: 3.25, isCostRestored: true } })
  world(on, { stored: { 'session:s1': restored } })
  transcripts(on, {})
  await start($)

  expect(await usageOf($)).toContain('Session ~$7.25, 1.0M tokens')
})

// The drawing of the row titled `title`: its time is drawn, not said in its alt text.
const rowSource = async ($: Engine, title: string): Promise<string> => {
  const ui = await $.ui.mount({ plugin: 'mission-control', surface: 'desktop', component: 'Pane', requestId: 'mission-control', props: PANE })
  const rows = await ui.findAll({ type: 'Svg' })
  await ui.unmount()
  return String(rows.find(r => String(r.props.alt).startsWith(`${title}:`))?.props.source ?? '')
}

// How much larger than its own layout each drawing is boxed, in a pane `cols` columns wide.
const scalesAt = async ($: Engine, cols: number): Promise<number[]> => {
  const ui = await $.ui.mount({ plugin: 'mission-control', surface: 'desktop', component: 'Pane', requestId: 'mission-control', props: { ...PANE, bodyColumns: cols } })
  const rows = await ui.findAll({ type: 'Svg' })
  await ui.unmount()
  return rows.map(r => {
    const m = /width="([\d.]+)" height="[\d.]+" viewBox="0 0 ([\d.]+)/.exec(String(r.props.source))
    return m ? Math.round((Number(m[1]) / Number(m[2])) * 100) / 100 : 0
  })
}

test('a wider pane draws everything a little larger, a narrow one as laid out', async ($, on) => {
  world(on, { stored: { 'session:s1': snapshot() } })
  await start($)

  const narrow = await scalesAt($, 40)
  const wide = await scalesAt($, 120)
  expect(narrow.length).toBeGreaterThan(2)
  expect(narrow.every(s => s === 1)).toBe(true)
  // Header, usage table, list note and the run's row: all at the same scale, capped.
  expect(wide).toHaveLength(narrow.length)
  expect(wide.every(s => s > 1.3 && s <= 1.36)).toBe(true)
})

// The usage table's alt text, and the subagents' part of it.
const usageOf = async ($: Engine): Promise<string | undefined> => (await alts($)).find(a => a.startsWith('Usage:'))
const totalOf = async ($: Engine): Promise<string | undefined> => (await usageOf($))?.split('; ').find(p => p.startsWith('Subagents '))

const spawnA1 = async ($: Engine): Promise<void> => {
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
}

const completeA1 = async ($: Engine, turnId: string, durationMs = 1000): Promise<void> => {
  await $.turn.complete({ turnId, agentId: 'a1', reason: 'answer', answer: 'Done', durationMs, isAborted: false })
}

const stepA1 = async ($: Engine, turnId: string): Promise<void> => {
  const stream = $.turn.step({ turnId, index: 0, agentId: 'a1', model: 'claude-opus-5-5', messages: [], system: [], tools: [] } as never)
  for await (const _ of stream as AsyncIterable<unknown>) void _
}

test('a run its parent resumes later leaves the gap out of its time', async ($, on) => {
  const { clock, store } = world(on)
  answerSteps(on)
  await start($)
  await spawnA1($)
  await clock.advance(60_000)
  await completeA1($, 't1')
  await clock.advance(20 * 60_000)
  await stepA1($, 't2')
  await clock.advance(30_000)
  await completeA1($, 't2')

  // 1 minute, then 30 s after the resume. Not 21:30 from the spawn.
  expect(await totalOf($)).toMatch(/, 1:30$/)
  expect(await rowSource($, 'Map the code')).toContain('>1:30<')
  await end($)
  expect(store.get('session:s1')).toEqual(
    expect.objectContaining({ agents: [expect.objectContaining({ spans: [[NOW, NOW + 60_000]], resumedAt: NOW + 21 * 60_000 })] }),
  )
})

test('a resumed turn with no step seen opens its span from the turn length', async ($, on) => {
  const { clock } = world(on)
  await start($)
  await spawnA1($)
  await clock.advance(60_000)
  await completeA1($, 't1')
  await clock.advance(2 * 3_600_000)
  await completeA1($, 't2', 30_000)

  expect(await totalOf($)).toMatch(/, 1:30$/)
  expect(await rowSource($, 'Map the code')).toContain('>1:30<')
})

test('a resumed request that brings no usage still opens the span', async ($, on) => {
  const { clock } = world(on)
  on('turn.step', async function* (_: unknown, e: { turnId: string; index: number }) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
  } as never)
  await start($)
  await spawnA1($)
  await clock.advance(60_000)
  await completeA1($, 't1')
  await clock.advance(2 * 3_600_000)
  await stepA1($, 't2')
  await clock.advance(30_000)
  await completeA1($, 't2')

  expect(await totalOf($)).toMatch(/, 1:30$/)
})

test('an interrupted run resumed in the new process counts from the resume', async ($, on) => {
  const { clock } = world(on, { stored: { 'session:s1': snapshot({ agents: [run({ status: 'running', startedAt: NOW - 70_000, endedAt: undefined })] }) } })
  answerSteps(on)
  await start($)
  await clock.advance(3_600_000)
  await stepA1($, 't2')
  await clock.advance(30_000)
  await completeA1($, 't2')

  // 1 minute up to the last save before the process ended, then 30 s.
  expect(await totalOf($)).toMatch(/, 1:30$/)
})

test('past 50 spans the two with the shortest gap merge', async ($, on) => {
  const { clock, store } = world(on)
  answerSteps(on)
  await start($)
  await spawnA1($)
  await clock.advance(10_000)
  await completeA1($, 't0')
  for (let i = 1; i <= 51; i++) {
    await clock.advance(i === 25 ? 1000 : 20_000)
    await stepA1($, `t${i}`)
    await clock.advance(10_000)
    await completeA1($, `t${i}`)
  }

  // 52 spans of 10 s: 50 earlier ones plus the last. The 1-s gap is the one counted.
  expect(await totalOf($)).toMatch(/, 8:41$/)
  await end($)
  const saved = store.get('session:s1') as { agents: { spans: unknown[] }[] }
  expect(saved.agents[0]?.spans).toHaveLength(50)
})

for (const [name, over] of [
  ['spans out of order', { spans: [[NOW - 50_000, NOW - 40_000], [NOW - 90_000, NOW - 80_000]], resumedAt: NOW - 30_000 }],
  ['a last span that opens before the earlier ones close', { spans: [[NOW - 90_000, NOW - 40_000]], resumedAt: NOW - 50_000 }],
  ['spans with no last span start', { spans: [[NOW - 90_000, NOW - 80_000]] }],
] as const) {
  test(`a snapshot with ${name} is ignored whole`, async ($, on) => {
    world(on, { stored: { 'session:s1': snapshot({ agents: [run(over)] }) } })
    await start($)

    expect((await alts($)).some(a => a.includes('Map the code'))).toBe(false)
  })
}

// The main thread's turns, as the engine marks them.
const mainTurns = (on: On): void => {
  on('turn.start', (_, e) => ({ turnId: e.turnId }) as never)
}
const startTurn = async ($: Engine, turnId: string): Promise<void> => {
  await $.turn.start({ turnId, text: 'go' } as never)
}
const endTurn = async ($: Engine, turnId: string, durationMs: number): Promise<void> => {
  await $.turn.complete({ turnId, reason: 'answer', answer: 'ok', durationMs, isAborted: false })
}

test('the main thread counts its turns, not the waits between them', async ($, on) => {
  const { clock } = world(on)
  mainTurns(on)
  await start($)
  await startTurn($, 'm1')
  await clock.advance(60_000)
  await endTurn($, 'm1', 60_000)
  await clock.advance(3_600_000)
  await startTurn($, 'm2')
  await clock.advance(30_000)
  await endTurn($, 'm2', 30_000)

  expect(await usageOf($)).toBe('Usage: Main $0.00, 0 tokens, 1:30')
})

test('a main-thread turn in progress counts as it goes', async ($, on) => {
  const { clock } = world(on)
  mainTurns(on)
  await start($)
  await startTurn($, 'm1')
  await clock.advance(45_000)

  expect(await usageOf($)).toBe('Usage: Main $0.00, 0 tokens, 0:45')
})

test('the total time counts the main thread and the subagents once where they overlap', async ($, on) => {
  const { clock } = world(on)
  mainTurns(on)
  await start($)
  await startTurn($, 'm1')
  await clock.advance(60_000)
  await spawnA1($)
  await clock.advance(60_000)
  await endTurn($, 'm1', 120_000)
  await clock.advance(60_000)
  await completeA1($, 't1')

  // Main 0:00-2:00, the subagent 1:00-3:00: three minutes of work, not four.
  expect(await usageOf($)).toBe('Usage: Main $0.00, 0 tokens, 2:00; Subagents $0.00, 0 tokens, 2:00; Session $0.00, 0 tokens, 3:00')
})

test('a turn whose start went unheard takes its length, never the turn before it', async ($, on) => {
  const { clock } = world(on)
  mainTurns(on)
  await start($)
  await startTurn($, 'm1')
  await clock.advance(60_000)
  await endTurn($, 'm1', 60_000)
  await clock.advance(10_000)
  // Says it lasted an hour: only the 10 s since the last turn ended count.
  await endTurn($, 'm2', 3_600_000)

  expect(await usageOf($)).toBe('Usage: Main $0.00, 0 tokens, 1:10')
})

test('a turn left open by a start with no end is dropped, never stretched over the wait', async ($, on) => {
  const { clock } = world(on)
  mainTurns(on)
  await start($)
  await startTurn($, 'm1')
  await clock.advance(2 * 3_600_000)
  await startTurn($, 'm2')
  await clock.advance(30_000)
  await endTurn($, 'm2', 30_000)

  expect(await usageOf($)).toBe('Usage: Main $0.00, 0 tokens, 0:30')
})

test('a start heard after its own end opens nothing', async ($, on) => {
  const { clock } = world(on)
  mainTurns(on)
  await start($)
  await clock.advance(10_000)
  await endTurn($, 'm1', 10_000)
  await startTurn($, 'm1')
  await clock.advance(3_600_000)

  expect(await usageOf($)).toBe('Usage: Main $0.00, 0 tokens, 0:10')
})

test('main-thread calls waiting in parallel keep the turn paused until the last returns', async ($, on) => {
  const { clock } = world(on)
  mainTurns(on)
  on('tool.call', async (_, e) => {
    await clock.sleep(Number((e as { ms?: number }).ms ?? 0))
    return { result: 'ok' }
  })
  await start($)
  await startTurn($, 'm1')
  await clock.advance(5_000)
  const first = $.tool.call({ tool: 'Agent', ms: 3_000 } as never)
  const second = $.tool.call({ tool: 'Agent', ms: 9_000 } as never)
  await clock.settle()
  await clock.advance(9_000)
  await Promise.all([first, second])
  await clock.advance(5_000)
  await endTurn($, 'm1', 19_000)

  // 5 s before the calls and 5 s after the last one: not the 6 s the second ran alone.
  expect(await usageOf($)).toBe('Usage: Main $0.00, 0 tokens, 0:10')
})

for (const tool of ['AskUserQuestion', 'Agent'] as const) {
  test(`a main-thread ${tool} call pauses the turn while it waits`, async ($, on) => {
    const { clock } = world(on)
    mainTurns(on)
    // The call answers 9 s later: the person, or the subagent, took that long.
    // (A test's own hook may wait at most its 10-s budget on the clock.)
    on('tool.call', async () => {
      await clock.sleep(9_000)
      return { result: 'ok' }
    })
    await start($)
    await startTurn($, 'm1')
    await clock.advance(10_000)
    const call = $.tool.call({ tool } as never)
    await clock.settle()
    await clock.advance(9_000)
    await call
    await clock.advance(20_000)
    await endTurn($, 'm1', 39_000)

    // 10 s before the call and 20 s after it, not the 9 s it waited.
    expect(await usageOf($)).toBe('Usage: Main $0.00, 0 tokens, 0:30')
  })
}

test('a turn left open when the process ends is saved up to the save', async ($, on) => {
  const { clock, store } = world(on)
  mainTurns(on)
  answerSteps(on)
  await start($)
  await startTurn($, 'm1')
  await mainStep($)
  await clock.advance(30_000)
  await end($)

  expect(store.get('session:s1')).toEqual(expect.objectContaining({ main: expect.objectContaining({ spans: [[NOW, NOW + 30_000]] }) }))
})

test('a snapshot whose main-thread turns overlap is ignored whole', async ($, on) => {
  const main = { model: 'claude-opus-5-5', tokens: 2_000_000, inputTokens: 1_900_000, outputTokens: 100_000, costUsd: 12.5, spans: [[NOW - 90_000, NOW - 40_000], [NOW - 50_000, NOW - 30_000]] }
  world(on, { stored: { 'session:s1': snapshot({ main }) } })
  await start($)

  expect((await alts($)).some(a => a.includes('$12.5'))).toBe(false)
})

test('a snapshot keeps the spans of a resumed run', async ($, on) => {
  const HOUR = 3_600_000
  const resumed = run({ startedAt: NOW - 3 * HOUR, spans: [[NOW - 3 * HOUR, NOW - 3 * HOUR + 60_000]], resumedAt: NOW - 60_000, endedAt: NOW - 30_000 })
  world(on, { stored: { 'session:s1': snapshot({ agents: [resumed] }) } })
  await start($)

  expect(await totalOf($)).toMatch(/, 1:30$/)
  expect(await rowSource($, 'Map the code')).toContain('>1:30<')
})

test('a snapshot with a span that ends before it starts is ignored whole', async ($, on) => {
  world(on, { stored: { 'session:s1': snapshot({ agents: [run({ spans: [[NOW, NOW - 1000]], resumedAt: NOW - 60_000 })] }) } })
  await start($)

  expect((await alts($)).some(a => a.includes('Map the code'))).toBe(false)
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
  const { store, clock, session } = world(on)
  const state = heldState(on)
  answerSteps(on)
  await start($)
  await runAgent($)
  await end($, 'clear')
  session.id = 's2'
  state.reset()
  await clock.advance(1000)
  await mainStep($)
  await end($, 'other', 's2')

  expect(store.get('session:s1')).toEqual(expect.objectContaining({ agents: [expect.objectContaining({ id: 'a1' })] }))
  expect(store.get('session:s2')).toEqual(expect.objectContaining({ agents: [], main: expect.objectContaining({ tokens: 1000 }) }))
})

test('a resume inside the process brings the other session back at the next tick', async ($, on) => {
  const { clock, session } = world(on, { stored: { 'session:s2': snapshot() } })
  const state = heldState(on)
  await start($)
  await end($, 'other')
  session.id = 's2'
  state.reset()
  await clock.advance(1000)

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

// ---------------------------------------------------------------------------
// The panel rebuilt from the transcript files.

const PROJECT = '/home/me/.claude/projects/-home-me-repo'
const MAIN = `${PROJECT}/${SESSION}.jsonl`
const SUBS = `${PROJECT}/${SESSION}/subagents`
const ORIGIN = '0a1b2c3d-0000-4000-8000-00000000abcd'
const MIB4 = 4 * 1024 * 1024

type Files = {
  /** Every call on the files and the session's info, in order: `read <path> <offset>`, `stat <path>`, ... */
  calls: string[]
  reads: () => string[]
  /** Lets the held first read answer. */
  release: () => void
  /** Writes a file after the start, as the engine writes a fork's transcript. */
  write: (path: string, text: string) => void
}

// Claude Code's files beneath the plugin, from `tree` (path → text), cut by
// bytes as the engine cuts them. `sizes` overrides a file's size; `hold`
// keeps the first read until `release`; `refuse` refuses one kind of call.
const transcripts = (
  on: On,
  tree: Record<string, string>,
  options: { sizes?: Record<string, number>; hold?: boolean; refuse?: 'session.info' | 'fs.list' } = {},
): Files => {
  const calls: string[] = []
  const bytes = new Map(Object.entries(tree).map(([path, text]) => [path, new TextEncoder().encode(text)]))
  const paths = (): string[] => [...bytes.keys()]
  let release = (): void => undefined
  let gate: Promise<void> | undefined = options.hold ? new Promise<void>(r => (release = r)) : undefined
  const sizeOf = (path: string): number => options.sizes?.[path] ?? bytes.get(path)?.length ?? 0
  on('session.info', () => {
    calls.push('session.info')
    return options.refuse === 'session.info' ? { deny: 'refused' } : ({ value: { transcriptPath: MAIN } } as never)
  })
  on('fs.exists', (_, e) => {
    calls.push(`exists ${e.path}`)
    return { value: bytes.has(e.path) || paths().some(p => p.startsWith(`${e.path}/`)) }
  })
  on('fs.stat', (_, e) => {
    calls.push(`stat ${e.path}`)
    return bytes.has(e.path) ? ({ value: { kind: 'file', size: sizeOf(e.path), mtimeMs: 0, isLink: false } } as never) : { deny: 'ENOENT' }
  })
  on('fs.list', (_, e) => {
    calls.push(`list ${e.path}`)
    if (options.refuse === 'fs.list') return { deny: 'refused' }
    const inside = paths().filter(p => p.startsWith(`${e.path}/`) && !p.slice(e.path.length + 1).includes('/'))
    return { value: inside.map((p, i) => ({ name: p.slice(e.path.length + 1), kind: 'file', size: sizeOf(p), mtimeMs: i + 1, isLink: false })) } as never
  })
  on('fs.read', async (_, e) => {
    const offset = e.offset ?? 0
    calls.push(`read ${e.path} ${offset}`)
    const held = gate
    gate = undefined
    if (held) await held
    const all = bytes.get(e.path)
    if (!all) return { deny: 'ENOENT' }
    return { value: new TextDecoder().decode(all.slice(offset, e.length === undefined ? undefined : offset + e.length)) }
  })
  return {
    calls,
    reads: () => calls.filter(c => c.startsWith('read ')),
    release: () => release(),
    write: (path, text) => void bytes.set(path, new TextEncoder().encode(text)),
  }
}

const ago = (ms: number): string => new Date(NOW - ms).toISOString()
const lines = (...rows: string[]): string => rows.map(r => `${r}\n`).join('')

// 1M uncached tokens: $4 on Opus 5.5 at the built-in prices.
const MILLION = { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

// One row of a model response: one request may be kept in several rows.
const answer = (o: { request: string; ms: number; agentId?: string; model?: string; usage?: unknown; sessionId?: string }): string =>
  JSON.stringify({
    parentUuid: null,
    isSidechain: o.agentId !== undefined,
    agentId: o.agentId,
    requestId: o.request,
    type: 'assistant',
    timestamp: ago(o.ms),
    sessionId: o.sessionId ?? SESSION,
    effort: 'high',
    message: { model: o.model ?? 'claude-opus-5-5', id: `msg_${o.request}`, role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: o.usage ?? MILLION },
  })

const prompt = (o: { ms: number; agentId?: string; sessionId?: string; text?: string }): string =>
  JSON.stringify({ type: 'user', agentId: o.agentId, timestamp: ago(o.ms), sessionId: o.sessionId ?? SESSION, message: { role: 'user', content: o.text ?? 'Map the code' } })

const notice = (agentId: string, status: string, ms: number, via: 'queue' | 'user'): string => {
  const content = `<task-notification>\n<task-id>${agentId}</task-id>\n<status>${status}</status>\n<summary>Agent finished</summary>\n</task-notification>`
  return via === 'queue'
    ? JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: ago(ms), sessionId: SESSION, content })
    : JSON.stringify({ type: 'user', origin: { kind: 'task-notification' }, timestamp: ago(ms), sessionId: SESSION, message: { role: 'user', content } })
}

const toolResult = (toolUseId: string, ms: number): string =>
  JSON.stringify({ type: 'user', timestamp: ago(ms), sessionId: SESSION, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'done' }] } })

const meta = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({ agentType: 'Explore', description: 'Map the code', spawnDepth: 1, requestShape: 'background', finished: true, ...over })

// A subagent's file: its prompt, then one request of 1M tokens.
const agentFile = (agentId: string, o: { ms?: number; sessionId?: string } = {}): string =>
  lines(prompt({ ms: (o.ms ?? 90_000) + 1000, agentId, sessionId: o.sessionId }), answer({ request: `r-${agentId}`, ms: o.ms ?? 90_000, agentId, sessionId: o.sessionId }))

// A session: a main thread of 1M tokens kept in two rows, one subagent of 1M.
const files = (over: Record<string, string> = {}): Record<string, string> => ({
  [MAIN]: lines(prompt({ ms: 120_000 }), answer({ request: 'r1', ms: 100_000 }), answer({ request: 'r1', ms: 99_000 })),
  [`${SUBS}/agent-a1.jsonl`]: agentFile('a1'),
  [`${SUBS}/agent-a1.meta.json`]: meta(),
  ...over,
})

const rebuiltStart = async ($: Engine, clock: MockClock): Promise<void> => {
  await start($)
  await clock.settle()
}

const header = (all: string[]): string => all.find(a => a.includes('Main agent')) ?? ''

test('a session with no snapshot is rebuilt from its transcript files', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  transcripts(on, files())
  await rebuiltStart($, clock)

  const all = await alts($)
  // Two rows of one request count once: 1M tokens, $4, and no `~`.
  expect(header(all)).toContain('$4.00 · 1.0M tokens')
  expect(header(all)).not.toContain('~$')
  expect(all.some(a => a.includes('Map the code: Opus 5.5, finished, $4.00, 1.0M tokens'))).toBe(true)
})

// A fork's transcript is written only after its start: the rebuild finds it
// when the main thread ends its first turn.
test('a transcript written after the start is rebuilt at the end of the first turn', async ($, on) => {
  const { clock } = world(on, { cost: 0 })
  const disk = transcripts(on, {})
  await rebuiltStart($, clock)
  expect(disk.reads()).toHaveLength(0)

  for (const [path, text] of Object.entries(files())) disk.write(path, text)
  await $.turn.complete({ turnId: 't2', reason: 'answer', answer: 'ok', durationMs: 1000, isAborted: false })
  await clock.settle()

  const all = await alts($)
  expect(header(all)).toContain('$4.00 · 1.0M tokens')
  expect(all.some(a => a.includes('Map the code: Opus 5.5, finished'))).toBe(true)
})

test('a session with no subagents folder rebuilds its main thread alone', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  const { [`${SUBS}/agent-a1.jsonl`]: _a, [`${SUBS}/agent-a1.meta.json`]: _m, ...mainOnly } = files()
  transcripts(on, mainOnly)
  await rebuiltStart($, clock)

  const all = await alts($)
  expect(header(all)).toContain('$4.00 · 1.0M tokens')
  expect(all.some(a => a.includes('No subagents yet'))).toBe(true)
})

test('a session whose engine total is zero is rebuilt too', async ($, on) => {
  const { clock } = world(on, { cost: 0 })
  transcripts(on, files())
  await rebuiltStart($, clock)

  const all = await alts($)
  expect(header(all)).toContain('$4.00 · 1.0M tokens')
  expect(all.some(a => a.includes('Map the code'))).toBe(true)
})

test('rebuilt hour-long cache writes cost twice the input', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  const hour = { ...MILLION, input_tokens: 0, cache_creation_input_tokens: 1_000_000, cache_creation: { ephemeral_1h_input_tokens: 1_000_000, ephemeral_5m_input_tokens: 0 } }
  const over = { ...hour, cache_creation: { ephemeral_1h_input_tokens: 2_000_000, ephemeral_5m_input_tokens: 0 } }
  transcripts(on, files({ [MAIN]: lines(answer({ request: 'r1', ms: 100_000, usage: hour }), answer({ request: 'r2', ms: 90_000, usage: over })) }))
  await rebuiltStart($, clock)

  // $8 each: more hour-long writes than writes are cut to the writes, not refused.
  expect(header(await alts($))).toContain('$16.0 · 2.0M tokens')
})

test('a rebuild prices with the stored table', async ($, on) => {
  const table = {
    checkedAt: NOW - 1000,
    rows: [
      { key: 'fable-5-2', price: [8, 40, 0.2, 10] },
      { key: 'opus-5-5', price: [4, 20, 0.2, 5] },
      { key: 'sonnet-5-5', price: [2, 10, 0.1, 2.5] },
      { key: 'haiku-5-5', price: [0.1, 0.5, 0.01, 0.125], long: { over: 100_000, price: [0.5, 2.5, 0.05, 0.625] } },
    ],
  }
  const { clock } = world(on, { cost: 3.25, stored: { prices: table } })
  transcripts(on, files({ [MAIN]: lines(answer({ request: 'r1', ms: 100_000, model: 'claude-fable-5-2' })) }))
  await rebuiltStart($, clock)

  // The built-in prices would take Fable 5.2 as Fable at $10.
  expect(header(await alts($))).toContain('$8.00 · 1.0M tokens')
})

test('rebuilt runs end as their notifications, metas and results say', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  const unfinished = { finished: undefined }
  transcripts(
    on,
    files({
      [MAIN]: lines(
        answer({ request: 'r1', ms: 100_000 }),
        notice('a2', 'failed', 50_000, 'user'),
        // Only the queued copy of this one was kept.
        notice('a5', 'completed', 50_000, 'queue'),
        notice('a7', 'failed', 60_000, 'queue'),
        notice('a7', 'completed', 40_000, 'user'),
        toolResult('toolu_fg', 50_000),
      ),
      [`${SUBS}/agent-a2.jsonl`]: agentFile('a2'),
      [`${SUBS}/agent-a2.meta.json`]: meta({ description: 'Run two' }),
      [`${SUBS}/agent-a3.jsonl`]: agentFile('a3'),
      [`${SUBS}/agent-a3.meta.json`]: meta({ description: 'Run three', ...unfinished }),
      [`${SUBS}/agent-a4.jsonl`]: agentFile('a4'),
      [`${SUBS}/agent-a4.meta.json`]: meta({ description: 'Run four', ...unfinished, stoppedByUser: true }),
      [`${SUBS}/agent-a5.jsonl`]: agentFile('a5'),
      [`${SUBS}/agent-a5.meta.json`]: meta({ description: 'Run five', ...unfinished }),
      [`${SUBS}/agent-a6.jsonl`]: agentFile('a6'),
      [`${SUBS}/agent-a6.meta.json`]: meta({ description: 'Run six', ...unfinished, toolUseId: 'toolu_fg', requestShape: 'foreground' }),
      [`${SUBS}/agent-a7.jsonl`]: agentFile('a7'),
      [`${SUBS}/agent-a7.meta.json`]: meta({ description: 'Run seven' }),
    }),
  )
  await rebuiltStart($, clock)

  const all = await alts($)
  const state = (title: string): string | undefined => all.find(a => a.startsWith(`${title}:`))?.split(', ')[1]
  expect(state('Map the code')).toBe('finished')
  expect(state('Run two')).toBe('failed')
  expect(state('Run three')).toBe('interrupted')
  expect(state('Run four')).toBe('stopped')
  expect(state('Run five')).toBe('finished')
  expect(state('Run six')).toBe('finished')
  // The later notification wins.
  expect(state('Run seven')).toBe('finished')
})

test('a nested run sits under the run that spawned it', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  transcripts(
    on,
    files({
      [`${SUBS}/agent-a2.jsonl`]: agentFile('a2', { ms: 80_000 }),
      [`${SUBS}/agent-a2.meta.json`]: meta({ description: 'Inner run', spawnDepth: 2, parentAgentId: 'a1' }),
    }),
  )
  await rebuiltStart($, clock)

  const all = await alts($)
  expect(all.some(a => a.startsWith('↳ Inner run:'))).toBe(true)
  expect(all.some(a => a.startsWith('Map the code:') && a.includes('1 sub'))).toBe(true)
})

test("a desktop fork's copied run takes the meta its origin kept", async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  const { [`${SUBS}/agent-a1.meta.json`]: _m, ...rest } = files({ [`${SUBS}/agent-a1.jsonl`]: agentFile('a1', { sessionId: ORIGIN }) })
  transcripts(on, { ...rest, [`${PROJECT}/${ORIGIN}/subagents/agent-a1.meta.json`]: meta({ description: 'Copied run' }) })
  await rebuiltStart($, clock)

  const all = await alts($)
  expect(all.some(a => a.startsWith('Copied run:'))).toBe(true)
  expect(header(all)).not.toContain('~$')
})

test('a run whose meta is nowhere stops the whole rebuild', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  const { [`${SUBS}/agent-a1.meta.json`]: _m, ...rest } = files({ [`${SUBS}/agent-a1.jsonl`]: agentFile('a1', { sessionId: ORIGIN }) })
  const { reads } = transcripts(on, rest)
  await rebuiltStart($, clock)

  const all = await alts($)
  expect(reads().length).toBeGreaterThan(0)
  expect(header(all)).toContain('~$3.25')
  expect(all.some(a => a.includes('Map the code'))).toBe(false)
})

test('a run referenced but never written down is left out, the rest rebuilt', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  transcripts(on, files({ [MAIN]: lines(answer({ request: 'r1', ms: 100_000 }), toolResult('toolu_gone', 90_000)) }))
  await rebuiltStart($, clock)

  const all = await alts($)
  expect(header(all)).toContain('$4.00 · 1.0M tokens')
  expect(all.filter(a => a.includes(', finished, '))).toHaveLength(1)
})

// An Agent call's result in the main file: it names the run it launched.
const launched = (agentId: string, ms: number): string =>
  JSON.stringify({
    type: 'user',
    timestamp: ago(ms),
    sessionId: SESSION,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${agentId}`, content: [{ type: 'text', text: `Async agent launched successfully.\nagentId: ${agentId}` }] }] },
    toolUseResult: { isAsync: true, status: 'async_launched', agentId, description: 'Launched' },
  })

// A rewind in the desktop app, or `--fork-session`: the main thread copied
// under the new id, rows rewritten to it, no run file copied.
const forkMain = (...rows: string[]): Record<string, string> => ({
  [MAIN]: lines(prompt({ ms: 120_000 }), answer({ request: 'r1', ms: 100_000 }), ...rows),
})

test("a fork that copied no run files takes its origin's runs from the origin's snapshot", async ($, on) => {
  const origin = snapshot({
    agents: [
      run({ description: 'Earlier audit', costUsd: 2.5 }),
      run({ id: 'a2', agentId: 'a2', description: 'Still going', status: 'running', endedAt: undefined, costUsd: 1 }),
    ],
  })
  const { clock, store } = world(on, { cost: 7.5, stored: { [`session:${ORIGIN}`]: origin } })
  transcripts(on, forkMain(launched('a1', 95_000), launched('a2', 94_000)))
  await rebuiltStart($, clock)

  const all = await alts($)
  expect(all.some(a => a.startsWith('Earlier audit: Opus 5.5, finished, $2.50'))).toBe(true)
  // A run left working when the origin's process ended comes back interrupted, as on a resume.
  expect(all.find(a => a.startsWith('Still going:'))?.split(', ')[1]).toBe('interrupted')
  // The main thread's own requests only; the runs bring their own cost.
  expect(header(all)).toContain('$4.00 · 1.0M tokens')
  expect(header(all)).not.toContain('~$')
  const usage = await usageOf($)
  expect(usage).toMatch(/^Usage: Main \$4\.00, 1\.0M tokens, [^;]+; Subagents \$3\.50, 2\.0M tokens, [^;]+; Session \$7\.50, 3\.0M tokens/)
  expect(usage).not.toContain('~$')
  // The origin's snapshot is only read.
  expect(store.get(`session:${ORIGIN}`)).toEqual(origin)
})

test("a borrowed run brings the runs it started from the origin's snapshot", async ($, on) => {
  const origin = snapshot({
    agents: [
      run({ description: 'Earlier audit' }),
      run({ id: 'a2', agentId: 'a2', parentAgentId: 'a1', description: 'Inner run' }),
      run({ id: 'a3', agentId: 'a3', description: 'Not in this fork' }),
    ],
  })
  const { clock } = world(on, { cost: 7.5, stored: { [`session:${ORIGIN}`]: origin } })
  transcripts(on, forkMain(launched('a1', 95_000)))
  await rebuiltStart($, clock)

  const all = await alts($)
  expect(all.some(a => a.startsWith('Earlier audit:') && a.includes('1 sub'))).toBe(true)
  expect(all.some(a => a.startsWith('↳ Inner run:'))).toBe(true)
  // Launched after the fork point in the origin: this fork never had it.
  expect(all.some(a => a.startsWith('Not in this fork:'))).toBe(false)
})

test('a snapshot holding other runs adds nothing to a fork', async ($, on) => {
  const other = snapshot({ agents: [run({ id: 'b1', agentId: 'b1', description: 'Other session run' })] })
  const { clock } = world(on, { cost: 7.5, stored: { 'session:0a1b2c3d-0000-4000-8000-00000000ffff': other } })
  transcripts(on, forkMain(launched('a1', 95_000)))
  await rebuiltStart($, clock)

  const all = await alts($)
  expect(header(all)).toContain('$4.00 · 1.0M tokens')
  expect(header(all)).not.toContain('~$')
  expect(all.some(a => a.startsWith('Other session run:'))).toBe(false)
  expect(all.some(a => a.includes('No subagents yet'))).toBe(true)
})

for (const [name, refuse] of [
  ['a refused list of the store', KEYS],
  ["a refused read of the origin's snapshot", `session:${ORIGIN}`],
] as const) {
  test(`${name} leaves the fork marked, and a later resume borrows its runs`, async ($, on) => {
    const stored = { [`session:${ORIGIN}`]: snapshot({ agents: [run({ description: 'Earlier audit' })] }) }
    const { clock, session, store, refused } = world(on, { id: 's0', cost: 7.5, stored })
    const state = heldState(on)
    transcripts(on, forkMain(launched('a1', 95_000)))
    // The fork comes in inside the process, after the start's eviction, which
    // would drop a snapshot it cannot read.
    await rebuiltStart($, clock)
    await end($, 'other', 's0')
    refused.add(refuse)
    session.id = SESSION
    state.reset()
    await clock.advance(1000)
    await clock.settle()

    expect(header(await alts($))).toContain('~$7.50')
    await end($)
    // Nothing borrowed was kept: the next resume rebuilds again.
    expect(JSON.stringify(store.get('session:s1') ?? null)).not.toContain('Earlier audit')

    // Away and back in the process: the session is rebuilt again.
    refused.clear()
    session.id = 's2'
    state.reset()
    await clock.advance(1000)
    session.id = SESSION
    state.reset()
    await clock.advance(1000)
    await clock.settle()

    const all = await alts($)
    expect(all.some(a => a.startsWith('Earlier audit:'))).toBe(true)
    expect(header(all)).toContain('$4.00 · 1.0M tokens')
    expect(header(all)).not.toContain('~$')
  })
}

test('a damaged origin snapshot is skipped and the rest rebuilt', async ($, on) => {
  const { clock } = world(on, { cost: 7.5, stored: { [`session:${ORIGIN}`]: { ...snapshot({ agents: [run({ description: 'Earlier audit' })] }), savedAt: 'yesterday' } } })
  transcripts(on, forkMain(launched('a1', 95_000)))
  await rebuiltStart($, clock)

  const all = await alts($)
  expect(header(all)).toContain('$4.00 · 1.0M tokens')
  expect(header(all)).not.toContain('~$')
  expect(all.some(a => a.startsWith('Earlier audit:'))).toBe(false)
})

test('a run launched after the restore is not borrowed', async ($, on) => {
  const { clock } = world(on, { cost: 7.5, stored: { [`session:${ORIGIN}`]: snapshot({ agents: [run({ description: 'Earlier audit' })] }) } })
  transcripts(on, forkMain(launched('a1', -5000)))
  await rebuiltStart($, clock)

  const all = await alts($)
  expect(header(all)).toContain('$4.00 · 1.0M tokens')
  expect(all.some(a => a.startsWith('Earlier audit:'))).toBe(false)
})

test('a launched run with its own file is rebuilt from it, never taken from another snapshot', async ($, on) => {
  const origin = snapshot({ agents: [run({ description: 'Earlier audit' })] })
  const { clock } = world(on, { cost: 7.5, stored: { [`session:${ORIGIN}`]: origin } })
  transcripts(on, files({ [MAIN]: lines(prompt({ ms: 120_000 }), answer({ request: 'r1', ms: 100_000 }), launched('a1', 95_000)) }))
  await rebuiltStart($, clock)

  const all = await alts($)
  expect(all.filter(a => a.includes(', finished, '))).toHaveLength(1)
  expect(all.some(a => a.startsWith('Map the code:'))).toBe(true)
  expect(all.some(a => a.startsWith('Earlier audit:'))).toBe(false)
})

for (const [name, row] of [
  ['a broken line', '{"type":"assistant","requestId":"r9",'],
  ['a count that is not a number', answer({ request: 'r9', ms: 95_000, usage: { ...MILLION, output_tokens: 'many' } })],
] as const) {
  test(`${name} in the middle stops the whole rebuild`, async ($, on) => {
    const { clock } = world(on, { cost: 3.25 })
    const { reads } = transcripts(on, files({ [MAIN]: lines(answer({ request: 'r1', ms: 100_000 }), row, answer({ request: 'r2', ms: 90_000 })) }))
    await rebuiltStart($, clock)

    const all = await alts($)
    expect(reads().length).toBeGreaterThan(0)
    expect(header(all)).toContain('~$3.25')
    expect(all.some(a => a.includes('Map the code'))).toBe(false)
  })
}

test('a last line cut short is left out and the rest rebuilt', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  transcripts(on, files({ [MAIN]: `${lines(answer({ request: 'r1', ms: 100_000 }))}{"type":"assistant","requestId":"r9",` }))
  await rebuiltStart($, clock)

  expect(header(await alts($))).toContain('$4.00 · 1.0M tokens')
})

test('error responses and runs born after the restore are left out', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  transcripts(
    on,
    files({
      [MAIN]: lines(answer({ request: 'r1', ms: 100_000 }), answer({ request: 'r8', ms: 95_000, model: '<synthetic>' })),
      [`${SUBS}/agent-a2.jsonl`]: agentFile('a2', { ms: -5000 }),
      [`${SUBS}/agent-a2.meta.json`]: meta({ description: 'Born later' }),
    }),
  )
  await rebuiltStart($, clock)

  const all = await alts($)
  expect(header(all)).toContain('$4.00 · 1.0M tokens')
  expect(all.some(a => a.startsWith('Map the code:'))).toBe(true)
  expect(all.some(a => a.startsWith('Born later:'))).toBe(false)
})

test('rows after the restore are counted live, once', async ($, on) => {
  const { clock, store } = world(on, { cost: 3.25 })
  answerSteps(on)
  // The row the live step below writes, already in the file when the rebuild reads it.
  transcripts(on, files({ [MAIN]: lines(answer({ request: 'r1', ms: 100_000 }), answer({ request: 'r2', ms: -1000 })) }))
  await rebuiltStart($, clock)
  await mainStep($)
  await end($)

  expect(store.get('session:s1')).toEqual(expect.objectContaining({ main: expect.objectContaining({ tokens: 1_001_000 }) }))
})

test('a file over 4 MiB is read in byte ranges, with text that is not ASCII', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  // Two bytes a character: a range advanced by the text's length would land wrong.
  const head = prompt({ ms: 120_000, text: 'é'.repeat(MIB4 / 2 - 200) })
  const { reads } = transcripts(on, files({ [MAIN]: lines(head, answer({ request: 'r1', ms: 100_000 })) }))
  await rebuiltStart($, clock)

  expect(reads().filter(r => r.startsWith(`read ${MAIN} `))).toEqual([`read ${MAIN} 0`, `read ${MAIN} ${MIB4}`])
  expect(header(await alts($))).toContain('$4.00 · 1.0M tokens')
})

test('a session too large to read is left as it was', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  const { calls, reads } = transcripts(on, files(), { sizes: { [MAIN]: 300 * 1024 * 1024 } })
  await rebuiltStart($, clock)

  expect(calls).toContain(`stat ${MAIN}`)
  expect(reads()).toEqual([])
  expect(header(await alts($))).toContain('~$3.25')
})

test('a rebuild that runs out of time is left out', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  const { reads, release } = transcripts(on, files(), { hold: true })
  await rebuiltStart($, clock)
  await clock.advance(11_000)
  release()
  await clock.settle()

  expect(reads()).toEqual([`read ${MAIN} 0`])
  expect(header(await alts($))).toContain('~$3.25')
})

for (const refuse of ['session.info', 'fs.list'] as const) {
  test(`a refused ${refuse} leaves the estimate`, async ($, on) => {
    const { clock } = world(on, { cost: 3.25 })
    const { calls } = transcripts(on, files(), { refuse })
    await rebuiltStart($, clock)

    expect(calls.some(c => c === refuse || c.startsWith('list '))).toBe(true)
    expect(header(await alts($))).toContain('~$3.25')
  })
}

test('past 200 runs the newest are kept', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  const many: Record<string, string> = {}
  for (let i = 0; i < 201; i++) {
    many[`${SUBS}/agent-b${i}.jsonl`] = agentFile(`b${i}`, { ms: 90_000 - i })
    many[`${SUBS}/agent-b${i}.meta.json`] = meta({ description: `Run b${i}` })
  }
  const { [`${SUBS}/agent-a1.jsonl`]: _a, [`${SUBS}/agent-a1.meta.json`]: _m, ...mainOnly } = files()
  transcripts(on, { ...mainOnly, ...many })
  await rebuiltStart($, clock)

  const all = await alts($)
  expect(all.filter(a => a.startsWith('Run b'))).toHaveLength(200)
  expect(all.some(a => a.startsWith('Run b0:'))).toBe(false)
  expect(all.some(a => a.startsWith('Run b200:'))).toBe(true)
})

test('after a rebuild the snapshot keeps the runs and drops the estimate mark', async ($, on) => {
  const { clock, store } = world(on, { cost: 3.25 })
  transcripts(on, files())
  await rebuiltStart($, clock)
  await end($)

  const snap = store.get('session:s1')
  expect(snap).toEqual(expect.objectContaining({ agents: [expect.objectContaining({ id: 'a1', agentId: 'a1', status: 'done', costUsd: 4 })] }))
  expect(JSON.stringify(snap)).not.toContain('isCostRestored')
})

test('a snapshot still marked as an estimate is rebuilt', async ($, on) => {
  const marked = snapshot({ agents: [], main: { model: 'claude-opus-5-5', tokens: 0, inputTokens: 0, outputTokens: 0, costUsd: 3.25, isCostRestored: true } })
  const { clock } = world(on, { cost: 3.25, stored: { 'session:s1': marked } })
  transcripts(on, files())
  await rebuiltStart($, clock)

  const all = await alts($)
  expect(header(all)).toContain('$4.00 · 1.0M tokens')
  expect(header(all)).not.toContain('~$')
  expect(all.some(a => a.startsWith('Map the code:'))).toBe(true)
})

test('a run already listed under its agent id is not added again', async ($, on) => {
  const marked = snapshot({ agents: [run({ id: 'toolu_1', agentId: 'a1' })], main: { tokens: 0, inputTokens: 0, outputTokens: 0, costUsd: 3.25, isCostRestored: true } })
  const { clock } = world(on, { cost: 3.25, stored: { 'session:s1': marked } })
  transcripts(on, files())
  await rebuiltStart($, clock)

  const all = await alts($)
  expect(header(all)).not.toContain('~$')
  expect(all.filter(a => a.startsWith('Map the code:'))).toHaveLength(1)
})

test('a session that ends mid-rebuild keeps the estimate mark for the next resume', async ($, on) => {
  const { clock, store } = world(on, { cost: 3.25 })
  answerSteps(on)
  const { reads, release } = transcripts(on, files(), { hold: true })
  await rebuiltStart($, clock)
  await mainStep($)
  await end($)
  release()

  expect(reads().length).toBeGreaterThan(0)
  expect(store.get('session:s1')).toEqual(expect.objectContaining({ agents: [], main: expect.objectContaining({ isCostRestored: true }) }))
})

test("a rebuild that lands after the process moved on leaves the new session's figures alone", async ($, on) => {
  const { clock, session } = world(on, { cost: 3.25 })
  const state = heldState(on)
  const { reads, release } = transcripts(on, files(), { hold: true })
  await rebuiltStart($, clock)
  await end($, 'other')
  session.id = 's2'
  state.reset()
  await clock.advance(1000)
  release()
  await clock.settle()

  const all = await alts($)
  expect(reads().length).toBeGreaterThan(0)
  expect(all.some(a => a.includes('Map the code'))).toBe(false)
  expect(header(all)).not.toContain('$4.00')
})

test('an old run that works again goes on from its rebuilt row', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  answerSteps(on)
  transcripts(on, files())
  await rebuiltStart($, clock)
  const stream = $.turn.step({ turnId: 't8', index: 0, agentId: 'a1', model: 'claude-opus-5-5', messages: [], system: [], tools: [] } as never)
  for await (const _ of stream as AsyncIterable<unknown>) void _

  expect((await alts($)).some(a => a.startsWith('Map the code:') && a.includes('running') && a.includes('$4.00, 1.0M tokens'))).toBe(true)
})

test('a rebuilt run is cut into spans at gaps longer than 15 minutes', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  const T0 = 3 * 3_600_000
  const MIN = 60_000
  const a1 = (request: string, ms: number): string => answer({ request, ms, agentId: 'a1' })
  transcripts(
    on,
    files({
      // 20 min of work with a 10-min gap inside, a wait of hours, then 1 min more.
      [`${SUBS}/agent-a1.jsonl`]: lines(prompt({ ms: T0, agentId: 'a1' }), a1('r1', T0 - 10 * MIN), a1('r2', T0 - 20 * MIN), a1('r3', 90_000), a1('r4', 30_000)),
    }),
  )
  await rebuiltStart($, clock)

  expect(await totalOf($)).toMatch(/, 21:00$/)
  expect(await rowSource($, 'Map the code')).toContain('>21:00<')
})

test('a rebuilt main thread counts its turns, not the waits between them', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  const T0 = 3 * 3_600_000
  transcripts(
    on,
    files({
      // A turn of 1 minute, hours of waiting, then a turn of 30 s.
      [MAIN]: lines(prompt({ ms: T0 }), answer({ request: 'r1', ms: T0 - 60_000 }), prompt({ ms: 300_000 }), answer({ request: 'r2', ms: 270_000 })),
    }),
  )
  await rebuiltStart($, clock)

  expect(await usageOf($)).toContain('Main $8.00, 2.0M tokens, 1:30')
})

// An answer that calls `tool`, as the main file keeps it.
const callRow = (request: string, ms: number, tool: string): string =>
  JSON.stringify({
    parentUuid: null,
    isSidechain: false,
    requestId: request,
    type: 'assistant',
    timestamp: ago(ms),
    sessionId: SESSION,
    message: { model: 'claude-opus-5-5', id: `msg_${request}`, role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${request}`, name: tool, input: {} }], usage: MILLION },
  })

test('a rebuilt turn that goes on hours later with no row of its own leaves the wait out', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  const H = 3_600_000
  transcripts(
    on,
    files({
      // A turn of 20 s, then an answer 12 h after the last result, with no prompt before it.
      [MAIN]: lines(prompt({ ms: 13 * H }), callRow('r1', 13 * H - 10_000, 'Bash'), toolResult('toolu_r1', 13 * H - 20_000), answer({ request: 'r2', ms: H })),
    }),
  )
  await rebuiltStart($, clock)

  expect(await usageOf($)).toContain('Main $8.00, 2.0M tokens, 0:20')
})

test('a rebuilt turn leaves out the wait for the person to answer a question', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  const H = 3_600_000
  transcripts(
    on,
    files({
      // 10 s up to the question, an hour for the answer, then 20 s more.
      [MAIN]: lines(prompt({ ms: 2 * H }), callRow('r1', 2 * H - 10_000, 'AskUserQuestion'), toolResult('toolu_r1', H), answer({ request: 'r2', ms: H - 20_000 })),
    }),
  )
  await rebuiltStart($, clock)

  expect(await usageOf($)).toContain('Main $8.00, 2.0M tokens, 0:30')
})

test('a hot reload from a copy that kept no turns takes them from the transcript', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  // The state as an older copy of the module left it: this session's, with no turns.
  const held = new Map<string, { value: unknown; version: number }>([
    ['main', { value: { sessionId: SESSION, model: 'claude-opus-5-5', tokens: 2_000_000, inputTokens: 1_900_000, outputTokens: 100_000, costUsd: 12.5, limits: [] }, version: 1 }],
  ])
  on('state.get', (_, e) => ({ value: held.get(e.key) ?? { value: undefined, version: 0 } }) as never)
  on('state.set', (_, e) => {
    const cur = held.get(e.key) ?? { value: undefined, version: 0 }
    held.set(e.key, { value: JSON.parse(JSON.stringify(e.value)), version: cur.version + 1 })
    return { value: { isSet: true, version: cur.version + 1 } } as never
  })
  transcripts(on, files())
  await rebuiltStart($, clock)

  // The figures stay as they were; the turn's 21 s come from the file.
  expect(await usageOf($)).toContain('Main $12.5, 2.0M tokens, 0:21')
})

test('a snapshot from 0.9.7, with live turns only, takes the earlier ones from the transcript', async ($, on) => {
  // 0.9.7 kept the 5 s of one turn after its reload; the turn before it, in the file, is missing.
  const main = { model: 'claude-opus-5-5', tokens: 2_000_000, inputTokens: 1_900_000, outputTokens: 100_000, costUsd: 12.5, spans: [[NOW - 50_000, NOW - 45_000]] }
  const { clock } = world(on, { stored: { 'session:s1': snapshot({ main }) } })
  transcripts(on, files({ [MAIN]: lines(prompt({ ms: 120_000 }), answer({ request: 'r1', ms: 100_000 }), prompt({ ms: 50_000 }), answer({ request: 'r2', ms: 45_000 })) }))
  await rebuiltStart($, clock)

  // 20 s and 5 s from the file, which holds the live turn too: counted once.
  expect(await usageOf($)).toContain('Main $12.5, 2.0M tokens, 0:25')
})

test("the main thread's turns are read back even when a subagent's meta is missing", async ($, on) => {
  const { clock } = world(on, { stored: { 'session:s1': snapshot() } })
  const { [`${SUBS}/agent-a1.meta.json`]: _m, ...rest } = files()
  const { reads } = transcripts(on, rest)
  await rebuiltStart($, clock)

  expect(await usageOf($)).toContain('Main $12.5, 2.0M tokens, 0:21')
  // Only the main file is read for the turns.
  expect(reads().every(r => r.startsWith(`read ${MAIN} `))).toBe(true)
})

test('rebuilt parallel waits stay cut until the last one returns', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  const H = 3_600_000
  transcripts(
    on,
    files({
      // 10 s, then a subagent and a read at once: the read returns at once, the subagent after an hour. Then 20 s.
      [MAIN]: lines(
        prompt({ ms: 2 * H }),
        callRow('r1', 2 * H - 10_000, 'Agent'),
        callRow('r2', 2 * H - 10_000, 'Read'),
        toolResult('toolu_r2', 2 * H - 11_000),
        toolResult('toolu_r1', H),
        answer({ request: 'r3', ms: H - 20_000 }),
      ),
    }),
  )
  await rebuiltStart($, clock)

  expect(await usageOf($)).toContain('Main $12.0, 3.0M tokens, 0:30')
})

test('a rebuilt interruption leaves out the wait before the next message', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  const H = 3_600_000
  const interrupted = JSON.stringify({ type: 'user', timestamp: ago(5 * H - 21_000), sessionId: SESSION, message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } })
  transcripts(
    on,
    files({
      // A turn of 20 s, Esc, five hours, the engine's own answer, then a turn of 30 s.
      [MAIN]: lines(
        prompt({ ms: 5 * H }),
        answer({ request: 'r1', ms: 5 * H - 20_000 }),
        interrupted,
        answer({ request: 'r9', ms: 60_000, model: '<synthetic>' }),
        prompt({ ms: 60_000 }),
        answer({ request: 'r2', ms: 30_000 }),
      ),
    }),
  )
  await rebuiltStart($, clock)

  expect(await usageOf($)).toContain('Main $8.00, 2.0M tokens, 0:50')
})

test('a second start in the process reads nothing again', async ($, on) => {
  const { clock } = world(on, { cost: 3.25 })
  const { reads } = transcripts(on, files())
  await rebuiltStart($, clock)
  const first = reads().length
  await rebuiltStart($, clock)

  expect(first).toBeGreaterThan(0)
  expect(reads()).toHaveLength(first)
})

test('a snapshot whose turns were read back and no estimate mark reads no transcript', async ($, on) => {
  const main = { model: 'claude-opus-5-5', tokens: 2_000_000, inputTokens: 1_900_000, outputTokens: 100_000, costUsd: 12.5, spans: [[NOW - 90_000, NOW - 60_000]], isTurnsRebuilt: true }
  const { clock } = world(on, { stored: { 'session:s1': snapshot({ main }) } })
  const { reads } = transcripts(on, files())
  await rebuiltStart($, clock)

  expect(reads()).toEqual([])
  expect(await usageOf($)).toContain('Main $12.5, 2.0M tokens, 0:30')
})

test('a snapshot saved before the turns were kept takes them from the transcript, figures unchanged', async ($, on) => {
  const { clock } = world(on, { stored: { 'session:s1': snapshot() } })
  // files() writes one turn: its prompt 120 s ago, its last answer 99 s ago.
  transcripts(on, files())
  await rebuiltStart($, clock)

  // The snapshot's $12.5 and 2.0M tokens stay; the turn's 21 s come from the file.
  expect(await usageOf($)).toContain('Main $12.5, 2.0M tokens, 0:21')
})
