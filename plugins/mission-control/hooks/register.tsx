import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderElement, SessionUsage } from 'claude-code'

import type { AgentRun, AgentStatus, Env, Limit, Main, Panel } from '../types'

const agents = atom({ plugin: 'mission-control', key: 'agents' } as const, [])
const panel = atom({ plugin: 'mission-control', key: 'panel' } as const, {
  isCompact: false,
  isDoneCollapsed: false,
  expanded: [],
})
const now = atom({ plugin: 'mission-control', key: 'now' } as const, 0)
// Where the session works (folder, its parent, git branch), for the header.
const env = atom({ plugin: 'mission-control', key: 'env' } as const, { folder: '', path: '' } as Env)
// The main thread's model, context and own usage, for its section.
const main = atom({ plugin: 'mission-control', key: 'main' } as const, {
  tokens: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  limits: [],
})

const STEP_TOOL = 'mcp__mission-control__step'
const PANE = 'mission-control'

// ---------------------------------------------------------------------------
// The panel's words.

const S = {
  pane: 'Mission Control',
  repo: 'Repo',
  mainThread: 'Main agent',
  main: 'Main',
  subagents: 'Subagents',
  usage: 'Usage',
  total: 'Session',
  context: 'Context',
  limit: 'limit',
  cost: 'USD',
  tokens: 'Tokens',
  time: 'Time',
  collapse: 'Collapse',
  expand: 'Expand',
  running: 'Running',
  finished: 'Finished',
  empty: 'No subagents yet',
  round: 'round',
  failed: 'error',
  tokensWord: 'tokens',
  isRunning: 'running',
  isFinished: 'finished',
  isFailed: 'failed',
  isStopped: 'stopped',
  isInterrupted: 'interrupted',
  stopping: 'stopping',
  opened: 'opened',
  closed: 'closed',
  sub: 'sub',
} as const

const FONT = "-apple-system,BlinkMacSystemFont,'SF Pro Text','Segoe UI',sans-serif"

const xml = (s: string): string =>
  s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c)

// Rough advance of system UI text, in em; good enough to size the title's slot.
const charEm = (ch: string): number =>
  /[\s.,:;'|!il1()[\]]/.test(ch) ? 0.3 : /[A-Zmw@%]/.test(ch) ? 0.72 : 0.56

const textWidth = (s: string, size: number): number => [...s].reduce((w, ch) => w + charEm(ch) * size, 0)

// Cuts `s` to fit `maxW` pixels, with an ellipsis when it had to cut.
const fitText = (s: string, size: number, maxW: number): string => {
  if (textWidth(s, size) <= maxW) return s
  let out = ''
  for (const ch of s) {
    if (textWidth(out + ch + '…', size) > maxW) break
    out += ch
  }
  return out + '…'
}

// ---------------------------------------------------------------------------
// Agents panel: every subagent of the session.

// USD per million tokens: input, output, cache read, cache write (5-minute TTL).
// The engine reports tokens, not money, so the panel's cost is an estimate.
// Three sources, first valid one wins: the official pricing page, fetched at
// session start; the last valid fetch, kept in `$.store`; the built-in PRICES.
// PRICES: list prices from platform.claude.com/docs/en/about-claude/pricing,
// checked 2026-10-17. First match wins, so specific versions go first.
type Price = [number, number, number, number]
const PRICES: [RegExp, Price][] = [
  [/(fable|mythos)-5-1/, [10, 50, 0.25, 12.5]],
  [/fable|mythos/, [10, 50, 1, 12.5]],
  [/opus-5-5/, [4, 20, 0.2, 5]],
  [/opus/, [5, 25, 0.5, 6.25]],
  [/sonnet-5-5/, [2, 10, 0.1, 2.5]],
  [/sonnet-5/, [2, 10, 0.2, 2.5]],
  [/sonnet/, [3, 15, 0.3, 3.75]],
  [/haiku-5-5/, [0.1, 0.5, 0.01, 0.125]],
  [/haiku/, [1, 5, 0.1, 1.25]],
]

// Haiku 5.5 bills a request whose prompt (input + cache) passes 100k
// tokens at these prices instead.
const HAIKU_5_5_LONG: Price = [0.5, 2.5, 0.05, 0.625]
const HAIKU_5_5_LIMIT = 100_000

// --- prices from the official page. Its text goes through the parser and no
// further: only numbers come out, never to the model, never into an SVG.

const PRICE_URL = 'https://platform.claude.com/docs/en/about-claude/pricing.md'
const PRICE_STORE_KEY = 'prices'
// The page runs near 50 KB; anything far past that is not it.
const PRICE_MAX_CHARS = 512_000
// The page's table has far fewer rows; more is not it.
const PRICE_MAX_ROWS = 200
// Families the page must list for its table to count.
const PRICE_FAMILIES = ['opus', 'sonnet', 'haiku'] as const
// Models the page must list with their long-prompt tier, as PRICES knows them.
const PRICE_TIERED = ['haiku-5-5'] as const
// When PRICES was checked against the page (2026-10-17): a stored table
// older than that loses to PRICES.
const PRICES_CHECKED_AT = 1_792_195_200_000

/** A prompt past `over` tokens bills at `price` instead (Haiku 5.5). */
type LongPrice = { readonly over: number; readonly price: Price }
/** One model's prices, keyed as `modelKey` names it: `opus-5-5`. */
type PriceRow = { readonly key: string; readonly price: Price; readonly long?: LongPrice }
type PriceTable = { readonly checkedAt: number; readonly rows: readonly PriceRow[] }

// The table in use while the page or the store has given a valid one.
let fetchedPrices: PriceTable | undefined

const MODEL_ID = /(fable|mythos|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2})(?!\d))?/i
const KEY = /^(fable|mythos|opus|sonnet|haiku)-\d{1,2}(-\d{1,2})?$/

// `claude-opus-5-5-20261001` and `claude-opus-5-5[1m]` → `opus-5-5`; the
// alias `claude-opus-4-0` → `opus-4`, as the page names it.
const modelKey = (model: string): string | undefined => {
  const [, family, major, minor] = MODEL_ID.exec(model) ?? []
  if (!family || !major) return undefined
  return `${family.toLowerCase()}-${major}${minor && minor !== '0' ? `-${minor}` : ''}`
}

const isList = (v: unknown): v is readonly unknown[] => Array.isArray(v)
const isFigure = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0.001 && v <= 1000

// Each figure in range, and in the order every Claude price keeps:
// cache read < input < output, cache write ≥ input.
const isPrice = (p: unknown): p is Price => {
  if (!isList(p) || p.length !== 4) return false
  const [input, output, read, write] = p
  return isFigure(input) && isFigure(output) && isFigure(read) && isFigure(write) && read < input && input < output && write >= input
}

// The whole table holds, or none of it is used.
const isValidTable = (rows: readonly PriceRow[]): boolean => {
  const keys = rows.map(r => r.key)
  return (
    new Set(keys).size === keys.length &&
    PRICE_FAMILIES.every(f => keys.some(k => k.startsWith(`${f}-`))) &&
    PRICE_TIERED.every(k => rows.some(r => r.key === k && r.long)) &&
    rows.every(
      r =>
        KEY.test(r.key) &&
        isPrice(r.price) &&
        (r.long === undefined ||
          (Number.isInteger(r.long.over) && r.long.over > 0 && isPrice(r.long.price) && r.long.price.every((v, i) => v >= (r.price[i] ?? 0)))),
    )
  )
}

// `$12.50 / MTok`, a footnote mark allowed: the number, or undefined.
const moneyOf = (cell: string): number | undefined => {
  const m = /^\$(\d{1,4}(?:\.\d{1,4})?) \/ MTok$/.exec(cell.replace(/<sup>\d{1,2}<\/sup>/g, '').trim())
  return m?.[1] === undefined ? undefined : Number(m[1])
}

type PageRow = { readonly key: string; readonly price: Price; readonly tier?: { readonly side: 'up to' | 'over'; readonly at: number } }

// `Claude Haiku 5.5 (for prompts over 100,000 tokens)` → its key and tier.
// Rows of other shapes are skipped.
const modelRowOf = (cell: string): Omit<PageRow, 'price'> | undefined => {
  const text = cell.replace(/<sup>\d{1,2}<\/sup>/g, '').trim()
  const m = /^Claude (Fable|Mythos|Opus|Sonnet|Haiku) (\d{1,2})(?:\.(\d{1,2}))?(?![\d.])(.*)$/.exec(text)
  const [, family, major, minor, rest = ''] = m ?? []
  if (!family || !major) return undefined
  const key = `${family.toLowerCase()}-${major}${minor ? `-${minor}` : ''}`
  const t = /\(for prompts (up to|over) (\d{1,3}(?:,\d{3})*) tokens\)/.exec(rest)
  const side = t?.[1]
  const at = Number((t?.[2] ?? '').replace(/,/g, ''))
  if (side === 'up to' || side === 'over') return { key, tier: { side, at } }
  return { key }
}

// The "Model pricing" table of the page as rows, by its header's names, not
// its column order. Undefined when the table is missing or a price unreadable.
const parsePricePage = (md: string): PriceRow[] | undefined => {
  const lines = md.split('\n')
  const start = lines.findIndex(l => l.trim() === '## Model pricing')
  if (start < 0) return undefined
  const after = lines.slice(start + 1)
  const end = after.findIndex(l => l.startsWith('## '))
  const section = end < 0 ? after : after.slice(0, end)
  const first = section.findIndex(l => l.trim().startsWith('|'))
  if (first < 0) return undefined
  const rest = section.slice(first)
  const stop = rest.findIndex(l => !l.trim().startsWith('|'))
  const table = stop < 0 ? rest : rest.slice(0, stop)
  const cells = (line: string): string[] => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim())

  const [headLine, sepLine, ...body] = table
  if (headLine === undefined || sepLine === undefined || !/^[\s|:-]+$/.test(sepLine)) return undefined
  const head = cells(headLine)
  const col = (re: RegExp): number => head.findIndex(h => re.test(h))
  const cols = {
    model: col(/^Model$/i),
    input: col(/^Base input tokens$/i),
    write: col(/^5m cache writes$/i),
    read: col(/^Cache hits/i),
    output: col(/^Output tokens$/i),
  }
  if (Object.values(cols).some(i => i < 0) || body.length > PRICE_MAX_ROWS) return undefined

  const pageRows: PageRow[] = []
  for (const line of body) {
    const c = cells(line)
    if (c.length !== head.length) return undefined
    const model = modelRowOf(c[cols.model] ?? '')
    if (!model) continue
    const [input, output, read, write] = [cols.input, cols.output, cols.read, cols.write].map(i => moneyOf(c[i] ?? ''))
    if (input === undefined || output === undefined || read === undefined || write === undefined) return undefined
    pageRows.push({ ...model, price: [input, output, read, write] })
  }

  // A model in two tiers: the lower one is its price, the upper one its `long`.
  const rows: PriceRow[] = []
  for (const r of pageRows) {
    if (!r.tier) {
      rows.push({ key: r.key, price: r.price })
      continue
    }
    if (r.tier.side === 'over') continue
    const at = r.tier.at
    const over = pageRows.find(o => o.key === r.key && o.tier?.side === 'over' && o.tier.at === at)
    if (!over) return undefined
    rows.push({ key: r.key, price: r.price, long: { over: at, price: over.price } })
  }
  // An upper tier with no lower one is a table it cannot read.
  if (pageRows.some(o => o.tier?.side === 'over' && !rows.some(r => r.key === o.key && r.long))) return undefined
  return rows
}

// The page's text, checked, as a table; undefined when anything is off.
const tableOfPage = (text: string, checkedAt: number): PriceTable | undefined => {
  if (text.length > PRICE_MAX_CHARS) return undefined
  const rows = parsePricePage(text)
  return rows && isValidTable(rows) ? { checkedAt, rows } : undefined
}

// What `$.store` gave back, checked again as the page's table is.
const storedTable = (v: unknown): PriceTable | undefined => {
  if (typeof v !== 'object' || v === null || !('checkedAt' in v) || !('rows' in v)) return undefined
  const { checkedAt, rows } = v
  if (typeof checkedAt !== 'number' || !Array.isArray(rows)) return undefined
  const out: PriceRow[] = []
  for (const r of rows) {
    if (typeof r !== 'object' || r === null || !('key' in r) || !('price' in r)) return undefined
    const { key, price } = r
    if (typeof key !== 'string' || !isPrice(price)) return undefined
    const long = 'long' in r ? r.long : undefined
    if (long === undefined) {
      out.push({ key, price })
      continue
    }
    if (typeof long !== 'object' || long === null || !('over' in long) || !('price' in long)) return undefined
    const { over, price: longPrice } = long
    if (typeof over !== 'number' || !isPrice(longPrice)) return undefined
    out.push({ key, price, long: { over, price: longPrice } })
  }
  return checkedAt >= PRICES_CHECKED_AT && isValidTable(out) ? { checkedAt, rows: out } : undefined
}

// The store's read of the last valid fetch: a rebuild from the transcripts
// waits for it, so a model PRICES lacks is not priced from PRICES.
let storedRead: Promise<void> = Promise.resolve()

async function loadStoredPrices($: EngineInterface): Promise<void> {
  const stored = storedTable(await $.store.get(PRICE_STORE_KEY).catch(() => undefined))
  if (stored) fetchedPrices = stored
}

// The last valid fetch from the store, then the page itself. A store or a
// fetch that fails, or does not check out, changes nothing. Never awaited by the panel.
async function loadPrices($: EngineInterface): Promise<void> {
  storedRead = loadStoredPrices($)
  await storedRead
  const r = await $.http.fetch(PRICE_URL, { headers: { accept: 'text/markdown' } })
  if (!r.ok || !(r.headers['content-type'] ?? '').startsWith('text/')) return
  const table = tableOfPage(r.text, await $.clock.now())
  if (!table) return
  fetchedPrices = table
  await $.store.set(PRICE_STORE_KEY, table)
}

type Usage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  /** The part of the cache writes kept for an hour; absent when the API named no lifetime. */
  ephemeral_1h_input_tokens?: number
}

// A 1-hour cache write bills at twice the base input price (the pricing
// page's "Cache write" table); every other write at the 5-minute price.
const CACHE_1H_FACTOR = 2

// Everything the request sent, cached or not.
const inputOf = (u: Usage): number =>
  (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0)

// The fetched table first; a model it does not list takes PRICES.
const priceOf = (model: string, prompt = 0): Price => {
  const key = modelKey(model)
  const row = key === undefined ? undefined : fetchedPrices?.rows.find(r => r.key === key)
  if (row) return row.long && prompt > row.long.over ? row.long.price : row.price
  const id = model.toLowerCase()
  if (/haiku-5-5/.test(id) && prompt > HAIKU_5_5_LIMIT) return HAIKU_5_5_LONG
  return PRICES.find(([re]) => re.test(id))?.[1] ?? [4, 20, 0.2, 5]
}

const costOf = (model: string, u: Usage): number => {
  const [i, o, r, w] = priceOf(model, inputOf(u))
  const writes = u.cache_creation_input_tokens || 0
  // Never more hour-long writes than writes: a few responses report more.
  const hour = Math.min(writes, u.ephemeral_1h_input_tokens || 0)
  return (
    ((u.input_tokens || 0) * i +
      (u.output_tokens || 0) * o +
      (u.cache_read_input_tokens || 0) * r +
      (writes - hour) * w +
      hour * i * CACHE_1H_FACTOR) /
    1e6
  )
}

// Haiku 5.5 has the 1M window; older Haikus keep 200k.
const windowOf = (model: string): number => (/haiku/i.test(model) && !/haiku-5-5/i.test(model) ? 200_000 : 1_000_000)

const modelName = (id: string): string => {
  const m = MODEL_ID.exec(id)
  const [, family = '', major = '', minor] = m ?? []
  if (!family) return id.replace(/^claude-/, '').replace(/\[.*\]$/, '') || '—'
  return `${family.charAt(0).toUpperCase()}${family.slice(1).toLowerCase()} ${major}${minor ? '.' + minor : ''}`
}

const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

const fmtTokens = (n: number): string =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : `${Math.round(n)}`

const fmtCost = (usd: number): string => `$${usd < 10 ? usd.toFixed(2) : usd.toFixed(1)}`

const fmtTime = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

// A run resumed more often than this merges the two spans with the shortest gap, gap included.
const MAX_SPANS = 50

/** Where the run's last span starts. */
const spanStart = (a: AgentRun): number => a.resumedAt ?? a.startedAt

// A run's spans of work: the earlier ones, then the one it is in or ended last.
const spansOf = (a: AgentRun, at: number): (readonly [number, number])[] => [
  ...(a.spans ?? []),
  [spanStart(a), a.endedAt ?? Math.max(at, spanStart(a))],
]

// At most `max` spans, in order: past it the two neighbours with the shortest
// gap merge, that gap counted as work.
const capSpans = (all: [number, number][], max: number): [number, number][] => {
  const spans = [...all]
  while (spans.length > Math.max(1, max)) {
    let best = 0
    let bestGap = Infinity
    for (let i = 0; i + 1 < spans.length; i++) {
      const gap = (spans[i + 1]?.[0] ?? 0) - (spans[i]?.[1] ?? 0)
      if (gap < bestGap) [best, bestGap] = [i, gap]
    }
    const [x, y] = spans.slice(best, best + 2)
    if (!x || !y) break
    spans.splice(best, 2, [Math.min(x[0], y[0]), Math.max(x[1], y[1])])
  }
  return spans
}

// The run its parent resumes at `at`: the span it ended last joins the earlier
// ones, and a new span opens, never before the closed one ends.
const resumedRun = (a: AgentRun, at: number): AgentRun => {
  const start = spanStart(a)
  const spans = capSpans([...(a.spans ?? []), [start, Math.max(a.endedAt ?? at, start)]], MAX_SPANS)
  const lastEnd = spans[spans.length - 1]?.[1] ?? at
  return { ...a, spans, resumedAt: Math.max(at, lastEnd), status: 'running', endedAt: undefined }
}

const elapsed = (a: AgentRun, at: number): number => spansOf(a, at).reduce((sum, [s, e]) => sum + Math.max(0, e - s), 0)

// The length of the union of `all`: spans that overlap count once, gaps not at all.
const unionOf = (all: readonly (readonly [number, number])[]): number => {
  const spans = all.filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e)).sort((x, y) => x[0] - y[0])
  let sum = 0
  let curS = -Infinity
  let curE = -Infinity
  for (const [s, e] of spans) {
    if (s > curE) {
      if (curE > curS) sum += curE - curS
      curS = s
      curE = e
    } else if (e > curE) curE = e
  }
  if (curE > curS) sum += curE - curS
  return sum
}

// Time with at least one run working: runs in parallel count once.
const busy = (list: AgentRun[], at: number): number => unionOf(list.flatMap(a => spansOf(a, at)))

// The main thread keeps at most this many turns; past it the two with the
// shortest wait between them merge, that wait counted as work.
const MAX_MAIN_SPANS = 500

// The main thread's turns: the ended ones, then the one in progress up to `at`.
const mainSpans = (m: Main, at: number): (readonly [number, number])[] =>
  m.turnAt === undefined ? (m.spans ?? []) : [...(m.spans ?? []), [m.turnAt, Math.max(at, m.turnAt)]]

/** Whether the panel measured the main thread's time: false for a session saved before it did. */
const hasMainTime = (m: Main): boolean => m.spans !== undefined || m.turnAt !== undefined

// A union: a span read back from the transcript never counts twice with the turn still open.
const mainTime = (m: Main, at: number): number => unionOf(mainSpans(m, at))

// The session's working time: the main thread's turns and every run's spans,
// whatever overlaps counted once.
const sessionTime = (m: Main, list: readonly AgentRun[], at: number): number =>
  unionOf([...mainSpans(m, at), ...list.flatMap(a => spansOf(a, at))])

// The span [start, at] joins the main thread's turns, never inside the one before it.
const addTurnSpan = (m: Main, start: number, at: number): [number, number][] => {
  const spans = m.spans ?? []
  const from = Math.max(spans[spans.length - 1]?.[1] ?? -Infinity, start)
  return capSpans([...spans, [from, Math.max(at, from)]], MAX_MAIN_SPANS)
}

// The main thread's turn `turnId` ends at `at`, `durationMs` long. Its open
// span ends here; a paused turn has none left. A turn whose start went unheard
// takes `durationMs` back from its end.
const closeTurn = (m: Main, turnId: string, at: number, durationMs: number): Main => {
  if (m.turnId === turnId) {
    const spans = m.turnAt === undefined ? m.spans : addTurnSpan(m, m.turnAt, at)
    return { ...m, spans, turnId: undefined, turnAt: undefined, waits: undefined }
  }
  return { ...m, spans: addTurnSpan(m, at - Math.max(0, durationMs || 0), at) }
}

// The main thread's turn opens a span; one still open from another turn,
// whose end never came, is dropped, never stretched over the wait.
const openTurn = (m: Main, turnId: string, at: number): Main => (m.turnId === turnId ? m : { ...m, turnId, turnAt: at, waits: undefined })

// While the main thread's turn waits on the person (a question, a plan to
// approve) or on a subagent it started in the foreground, its span closes and
// reopens when the call returns. The subagent's own time counts in its row
// and in the total.
const WAIT_TOOLS = ['AskUserQuestion', 'ExitPlanMode', 'Agent', 'Task'] as const
// Calls in parallel: the span reopens only when the last of them returns.
const pauseTurn = (m: Main, turnId: string, at: number): Main => {
  if (m.turnId !== turnId) return m
  const waits = (m.waits ?? 0) + 1
  return m.turnAt === undefined ? { ...m, waits } : { ...m, waits, spans: addTurnSpan(m, m.turnAt, at), turnAt: undefined }
}
const resumeTurn = (m: Main, turnId: string, at: number): Main => {
  if (m.turnId !== turnId) return m
  const waits = Math.max(0, (m.waits ?? 0) - 1)
  if (waits > 0 || m.turnAt !== undefined) return { ...m, waits }
  return { ...m, waits: undefined, turnAt: Math.max(at, m.spans?.[m.spans.length - 1]?.[1] ?? at) }
}

// Main-thread turns already ended: a start heard after its end opens nothing.
const endedTurns = new Set<string>()
const ENDED_TURNS_MAX = 64

// Spans in order with no overlap: one that starts before the last ends joins it.
const orderedSpans = (all: readonly (readonly [number, number])[]): [number, number][] => {
  const out: [number, number][] = []
  for (const [s, e] of [...all].sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1]
    if (last && s <= last[1]) last[1] = Math.max(last[1], e)
    else out.push([s, Math.max(s, e)])
  }
  return out
}

// The part of each span from `cutAt` on: what the live hooks saw after a rebuild's cut.
const afterCut = (spans: readonly [number, number][] | undefined, cutAt: number): [number, number][] | undefined =>
  spans?.flatMap(([s, e]): [number, number][] => (e > cutAt ? [[Math.max(s, cutAt), e]] : []))

// Two lists of the main thread's turns as one; absent when both are.
const joinSpans = (a?: readonly [number, number][], b?: readonly [number, number][]): [number, number][] | undefined =>
  a === undefined && b === undefined ? undefined : capSpans(orderedSpans([...(a ?? []), ...(b ?? [])]), MAX_MAIN_SPANS)

const totals = (list: AgentRun[], at: number) => {
  const cost = list.reduce((s, a) => s + a.costUsd, 0)
  const tokens = list.reduce((s, a) => s + a.tokens, 0)
  return { cost, tokens, time: busy(list, at) }
}

// ---------------------------------------------------------------------------
// The tree of spawns. `agent.spawn` records the loop each run was
// spawned from; a run whose parent is not in the list (main thread, trimmed)
// is a root. A family is a root and all its descendants.

const MAX_DEPTH = 3
const INDENT = 18
const RAIL_OFFSET = 10

type TreeRow = {
  a: AgentRun
  depth: number
  /** rails[level]: the ancestor at that depth has later siblings, so its line runs on. */
  rails: boolean[]
  isLast: boolean
  isGroupEnd: boolean
  /** Every descendant, not just direct children. */
  kids: number
}

type Family = { rows: TreeRow[]; isRunning: boolean }

const familiesOf = (list: AgentRun[]): Family[] => {
  const byAgentId = new Map(list.filter(a => a.agentId).map(a => [a.agentId as string, a]))
  const parentOf = (a: AgentRun): AgentRun | undefined => {
    const p = a.parentAgentId ? byAgentId.get(a.parentAgentId) : undefined
    return p && p.id !== a.id ? p : undefined
  }
  const children = new Map<string, AgentRun[]>()
  const roots: AgentRun[] = []
  for (const a of list) {
    const p = parentOf(a)
    if (!p) roots.push(a)
    else children.set(p.id, [...(children.get(p.id) ?? []), a])
  }
  const seen = new Set<string>()
  const walk = (a: AgentRun, depth: number, rails: boolean[], isLast: boolean, out: TreeRow[]): void => {
    if (seen.has(a.id)) return
    seen.add(a.id)
    const at = out.length
    out.push({ a, depth, rails, isLast, isGroupEnd: false, kids: 0 })
    const kids = children.get(a.id) ?? []
    // Below this run, its own rail runs on while it has later siblings.
    const next = rails.slice()
    next[depth] = depth > 0 && !isLast
    kids.forEach((c, i) => walk(c, depth + 1, next, i === kids.length - 1, out))
    const row = out[at]
    if (row) row.kids = out.length - at - 1
  }
  // A parent loop that never reaches a root (it should not happen) still shows: its runs become roots.
  const families = (rs: AgentRun[]): Family[] =>
    rs.flatMap(r => {
      if (seen.has(r.id)) return []
      const rows: TreeRow[] = []
      walk(r, 0, [], true, rows)
      const last = rows[rows.length - 1]
      if (last) last.isGroupEnd = true
      return [{ rows, isRunning: rows.some(x => x.a.status === 'running') }]
    })
  const out = families(roots)
  return [...out, ...families(list.filter(a => !seen.has(a.id)))]
}

// --- desktop drawings: each row is one SVG.

// Palette from the redesign research (Few, Carbon, Okabe-Ito, WCAG):
// grey text in three steps, one hue per state, every color with a dark variant.
// Text passes 4.5:1 and marks 3:1 on #FFFFFF / #1F1F1E. `.cR` running, `.cF`
// failed, `.cG` `.cW` `.cO` `.cF` the context by level (green, amber, orange,
// red), `.cW` `.cF` also the limits past 75% and 90%, `.cG` also the session's cost, `.bf` an agent's body (`--b`), `.card` the header cards' soft fill
// (in dark mode partly see-through, so it reads darker over the pane, as in usage-stats).
// Greys by role: figures in `.t`, names and card titles in `.ml` (`.m`), the words
// `ctx`, `in`, `out` and the agent type lighter still, `.mk`
// (about 2.6:1, below 4.5:1 on purpose: they name columns the values explain).
const BODY_COLORS: [string, string][] = [
  ['#C96442', '#D97757'],
  ['#0072B2', '#56B4E9'],
  ['#009E73', '#2BBE8E'],
  ['#B8609A', '#CC79A7'],
  ['#B97A00', '#E69F00'],
  ['#2A86BD', '#7CC4EE'],
  ['#7F7A00', '#C9C24A'],
  ['#66717D', '#9AA4AF'],
]
const bodyCss = (i: 0 | 1): string => BODY_COLORS.map((c, n) => `.b${n}{--b:${c[i]}}`).join('')
const PANE_CSS = `<style>
.t{fill:#1F1F1E}.s{fill:#55544F}.m{fill:#73726D}.k{fill:#E6E5E1}.ln{stroke:#ECEBE7}.tile{fill:#F4F3F0}.card{fill:#F5F4F1}.tr{stroke:#D3D2CD;stroke-width:1.2;fill:none;stroke-linecap:round}
.ml{fill:#73726D}.mk{fill:#A3A29C}
.cR{fill:#B5532F}.cF{fill:#C42B2B}.cW{fill:#9A5B00}.cG{fill:#2A7650}.cO{fill:#B34E00}.sF{stroke:#C42B2B}.sM{stroke:#73726D}.bf{fill:var(--b)}${bodyCss(0)}
@media (prefers-color-scheme: dark){.t{fill:#ECEBE8}.s{fill:#BDBCB6}.m{fill:#97968F}.k{fill:#3A3A37}.ln{stroke:#2E2E2C}.tile{fill:#262625}.card{fill:#2A2A28;fill-opacity:.6}.tr{stroke:#4A4A47}
.ml{fill:#97968F}.mk{fill:#6C6B66}
.cR{fill:#E08A6B}.cF{fill:#F2726B}.cW{fill:#E8A33D}.cG{fill:#5DBE8A}.cO{fill:#F08A4B}.sF{stroke:#F2726B}.sM{stroke:#97968F}${bodyCss(1)}}
</style>`

// Pixel Clawd from DockCrab (Clawdy): a 24×18 crab on a 30×28 grid. Explore
// runs wear a pirate costume; every other run is the bare crab.
const CLAY = '#D97757'
// Each agent run gets its own body color, in launch order, cycling.
// The terminal takes the light variant; an SVG takes `BODY` and the row's `.bN` class.
const bodyIndexOf = (list: AgentRun[], a: AgentRun): number => {
  const i = list.findIndex(x => x.id === a.id)
  return ((i % BODY_COLORS.length) + BODY_COLORS.length) % BODY_COLORS.length
}
const bodyOf = (list: AgentRun[], a: AgentRun): string => BODY_COLORS[bodyIndexOf(list, a)]?.[0] ?? CLAY
const BODY = 'var(--b)'
const INK = '#1F1E1D'

// `cls` puts a pixel in a named group: `bd` (the default) is the body and its
// costume, `la`/`lb` the leg pairs, anything else a prop with its own motion.
type Fill = (x: number, y: number, w: number, h: number, c: string, cls?: string) => void
type Costume = 'explore' | 'other'

const stamp = (f: Fill, x: number, y: number, rows: string[], map: Record<string, string>, cls?: string): void =>
  rows.forEach((row, dy) => [...row].forEach((ch, dx) => map[ch] && f(x + dx, y + dy, 1, 1, map[ch] ?? '', cls)))

// `armCls` lets a raised claw travel with the prop it holds.
const crabBody = (f: Fill, body: string, armFront = 0, armCls?: string): void => {
  f(7, 10, 16, 12, body)
  f(3, 14, 4, 4, body)
  f(23, 14 + armFront, 4, 4, body, armCls)
  f(9, 12, 2, 2, INK)
  f(19, 12, 2, 2, INK)
  f(7, 22, 2, 4, body, 'la')
  f(17, 22, 2, 4, body, 'la')
  f(11, 22, 2, 4, body, 'lb')
  f(21, 22, 2, 4, body, 'lb')
}

// Pure CSS, run by the compositor: no redraws. Periods divide one second, so the
// once-a-second redraw of a running row restarts them in phase. Every crab walks;
// a costume adds its prop's own motion on top.
const CRAB_CSS = `<style>
.run .la{animation:st .5s steps(1) infinite}.run .lb{animation:st .5s steps(1) infinite -.25s}
.run .bd{animation:bob .5s steps(1) infinite -.125s}
.run g{transform-box:fill-box}
@keyframes st{50%{transform:translateY(-1px)}}@keyframes bob{50%{transform:translateY(1px)}}
.c-explore.run .it{transform-origin:50% 100%;animation:fence .5s ease-in-out infinite}
@keyframes fence{50%{transform:rotate(25deg)}}
@media (prefers-reduced-motion: reduce){.run,.run g{animation:none!important}}
</style>`

const COSTUMES: Record<Costume, (f: Fill) => void> = {
  // Explore: pirate scouting the code; the cutlass fences.
  explore: f => {
    crabBody(f, BODY)
    stamp(f, 5, 3, ['.kk..............kk.', '.kkk....kkkk....kkk.', '..kkkkkkkwwkkkkkkk..', '..kkkkkkkkkkkkkkkk..', '.gggggggggggggggggg.'], { k: '#55514C', w: '#F8F6F1', g: '#F5C542' })
    f(7, 11, 11, 1, INK); f(18, 11, 4, 3, INK)
    f(27, 6, 1, 9, '#C9CCD2', 'it'); f(26, 15, 3, 1, '#7A4A26', 'it')
  },
  other: f => crabBody(f, BODY),
}

const costumeOf = (type: string): Costume => (type === 'Explore' ? 'explore' : 'other')

// Body and props nest inside `bd` so a prop rides the bob and adds its own motion;
// legs stay outside it and step on their own.
const crab = (x: number, y: number, costume: Costume, isWalking: boolean, scale: number): string => {
  const groups = new Map<string, string[]>([['bd', []]])
  const f: Fill = (cx, cy, w, h, c, cls = 'bd') => {
    if (!groups.has(cls)) groups.set(cls, [])
    const paint = c === BODY ? 'class="bf"' : `fill="${c}"`
    groups.get(cls)?.push(`<rect x="${cx}" y="${cy}" width="${w}" height="${h}" ${paint}/>`)
  }
  COSTUMES[costume](f)
  const group = (cls: string) => `<g class="${cls}">${(groups.get(cls) ?? []).join('')}</g>`
  const props = [...groups.keys()].filter(k => k !== 'bd' && k !== 'la' && k !== 'lb')
  const body = `<g class="bd">${(groups.get('bd') ?? []).join('')}${props.map(group).join('')}</g>`
  return `<g transform="translate(${x},${y}) scale(${scale})" shape-rendering="crispEdges"><g class="c-${costume}${isWalking ? ' run' : ''}">${body}${group('la')}${group('lb')}</g></g>`
}

// A run still working shows its stop button in the slot, a finished or
// stopped one its fold arrow; a failed one draws a red cross there.
const failedMark = (x: number, y: number): string =>
  `<path class="sF" d="M${x - 4} ${y - 4}l8 8M${x + 4} ${y - 4}l-8 8" stroke-width="1.8" stroke-linecap="round"/>`

// Runs that fold to one line: those that ended well, those stopped from the
// panel, and those whose process ended under them.
const isFoldable = (a: AgentRun): boolean => a.status === 'done' || a.status === 'stopped' || a.status === 'interrupted'

// How a run ended when it is not a plain finish or a failure, said after its title.
const endWordOf = (a: AgentRun): string =>
  a.status === 'stopped' ? S.isStopped : a.status === 'interrupted' ? S.isInterrupted : ''

// What a run says it is, for a screen reader.
const stateOf = (a: AgentRun): string =>
  a.status === 'running' ? (a.isStopRequested ? S.stopping : S.isRunning) : a.status === 'failed' ? S.isFailed : endWordOf(a) || S.isFinished

const svg = (W: number, H: number, body: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${PANE_CSS}${CRAB_CSS}${body}</svg>`

// The pane's own title says "Mission Control". The header has two bands. Above, the
// folder, its parent path and the git branch in a pill; below, context, tokens,
// cost and time, each value under its label, the last three on the agent rows'
// metric columns. Only the cost and the context carry color and weight.
const MONO = "ui-monospace,'SF Mono',SFMono-Regular,Menlo,monospace"
const monoWidth = (s: string, size: number): number => [...s].length * 0.6 * size

// Cuts the middle out of `s` to fit `maxW`, keeping its start and its end.
const fitMiddle = (s: string, size: number, maxW: number): string => {
  if (textWidth(s, size) <= maxW) return s
  const chars = [...s]
  let head = Math.ceil(chars.length / 2)
  let tail = Math.floor(chars.length / 2)
  while (head + tail > 1 && textWidth(`${chars.slice(0, head).join('')}…${chars.slice(chars.length - tail).join('')}`, size) > maxW) {
    if (head > tail) head--
    else tail--
  }
  return `${chars.slice(0, head).join('')}…${chars.slice(chars.length - tail).join('')}`
}

const BRANCH_ICON = (x: number, y: number): string =>
  `<g transform="translate(${x},${y})" class="sM" fill="none" stroke-width="1.2" stroke-linecap="round"><circle cx="2" cy="2" r="1.5"/><circle cx="2" cy="10" r="1.5"/><circle cx="8" cy="4" r="1.5"/><path d="M2 3.5v5M8 5.5c0 2.5-6 2-6 3"/></g>`

// The main thread's context figure and bar change color as it fills up:
// green below 40%, amber below 50%, orange below 60%, red from there.
const ctxLevel = (pct: number): string => (pct < 40 ? 'cG' : pct < 50 ? 'cW' : pct < 60 ? 'cO' : 'cF')

// A rate-limit window grey below 75%, amber below 90%, red from there.
const limitLevel = (pct: number): string => (pct < 75 ? 'ml' : pct < 90 ? 'cW' : 'cF')

const LIMIT_LABEL: Record<string, string> = { five_hour: '5h', seven_day: '7d', spend_limit: 'spend' }

// The windows the section shows, in a fixed order, at most two.
const limitsOf = (list: readonly Limit[]): { label: string; pct: number }[] =>
  Object.entries(LIMIT_LABEL)
    .flatMap(([kind, label]) => {
      const l = list.find(x => x.kind === kind)
      return l ? [{ label, pct: Math.round(l.pct) }] : []
    })
    .slice(0, 2)

const svgText = (x: number, y: number, size: number, cls: string, body: string, extra = ''): string =>
  `<text class="${cls}" x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" font-variant-numeric="tabular-nums"${extra}>${body}</text>`
const END = ' text-anchor="end"'
const BOLD = ' font-weight="600"'
// Bold runs ~6% wider than the estimate.
const boldWidth = (s: string, size: number): number => textWidth(s, size) * HEADER_BOLD

// A section's title: 10 px capitals, tracked, bold, in the `.m` grey, so it
// reads apart from the 11 px column labels.
const TITLE_TRACKING = 0.8
const sectionTitle = (x: number, y: number, title: string): string =>
  svgText(x, y, SIZE_CAPS, 'm', xml(title.toUpperCase()), `${BOLD} letter-spacing="${TITLE_TRACKING}"`)
const titleWidth = (title: string): number => boldWidth(title.toUpperCase(), SIZE_CAPS) + TITLE_TRACKING * title.length

// One figure of a row: its width and its markup, drawn at a given x.
type Figure = { w: number; body: string }

// A figure in `.t` with its word in the darker `.mk`, before or after it.
const labelled = (value: string, word: string, side: 'before' | 'after' = 'before', size = SIZE): Figure => ({
  w: textWidth(`${word} ${value}`, size),
  body:
    side === 'before'
      ? `<tspan class="mk">${xml(word)}</tspan> <tspan class="t">${xml(value)}</tspan>`
      : `<tspan class="t">${xml(value)}</tspan> <tspan class="mk">${xml(word)}</tspan>`,
})

// Figures in a row from x = 0, FIGURE_GAP apart. A group that does not fit in
// `maxW` is left out whole, and so are the ones after it.
const FIGURE_GAP = 20
const spaced = (groups: Figure[][], maxW: number, y: number, size = SIZE): string => {
  const out: string[] = []
  let x = 0
  for (const group of groups) {
    const gaps = out.length ? group.length : group.length - 1
    const w = group.reduce((sum, f) => sum + f.w, 0) + FIGURE_GAP * gaps
    if (x + w > maxW) break
    for (const f of group) {
      if (out.length) x += FIGURE_GAP
      out.push(svgText(Math.round(x), y, size, 'ml', f.body))
      x += f.w
    }
  }
  return out.join('')
}

// The header: the repo on top, the main thread's card below.
// Top line: the folder, its parent path and the git branch in a pill, with no
// title. Below it a soft card holds the main thread under its title; the usage
// table has a card of its own, in the next SVG, CARD_GAP_BELOW under this one.
// Right of the time column the rows keep room for their status mark and fold
// arrow (ARROW_W + ROW_GAP); each card takes that room as its right margin
// outside plus PAD inside, and mirrors both on the left, so the right side
// keeps the agent rows' columns.
// Main thread: the title with the model on its right; then one row for the
// context and one per limit window, all alike: the label on the left, a bar,
// the percentage at the end on the time column. Only the color tells the
// context apart: its bar and percentage take its level's color. Every bar
// starts and ends on the same two edges. Then a rule and the tokens sent and
// generated, on the right.
const PAD = 12
// A function, not a constant: ARROW_W and ROW_GAP are declared further down.
const cardInset = (): number => ARROW_W + ROW_GAP - PAD
const CARD_R = 8
const Y_ID = 22
const CARD_TOP = 40
// Air inside a card above its title and below its last figures, and below
// each card: between the two cards and before the agent list.
const CARD_PAD_TOP = 32
const CARD_PAD_BOTTOM = 24
const CARD_GAP_BELOW = 16
const Y_TITLE = CARD_TOP + CARD_PAD_TOP
// The panel's type scale, four steps used everywhere: SIZE_CAPS for the card
// titles; SIZE_SMALL for column labels, units, secondary figures and the
// percentages of the context and the limits; SIZE for names and figures;
// SIZE_KEY for the figure the usage card leads with (the session's cost) and
// the folder. The agent rows use the same two sizes as SIZE and SIZE_SMALL, as
// literals.
const SIZE_CAPS = 10
const SIZE_SMALL = 11
const SIZE = 12
const SIZE_KEY = 14
// The main thread's card, top to bottom: the rows (the context, then each
// limit window) ROW_LINE apart from Y_ROWS, the rule, the tokens line.
const Y_ROWS = Y_TITLE + 28
const ROW_LINE = 26
const BAR_H = 2
// A text's middle: half its cap height (~0.7 em) above the baseline.
const midOf = (baseline: number, size: number): number => baseline - size * 0.35
const RULE_BELOW = 18
const TOKENS_BELOW = 24
/** The rule's y and the tokens line's, after the context's row and `limits` limit rows. */
const mainRows = (limits: number) => {
  const yLast = Y_ROWS + ROW_LINE * limits
  const yRule = yLast + RULE_BELOW
  const yTokens = yRule + TOKENS_BELOW
  return { yRule, yTokens, bottom: yTokens + CARD_PAD_BOTTOM }
}

// A card's soft fill from (x1, y1) to (x2, y2), every corner rounded.
const cardPath = (x1: number, y1: number, x2: number, y2: number): string => {
  const r = CARD_R
  return (
    `<path class="card" d="M${x1} ${y1 + r}a${r} ${r} 0 0 1 ${r} -${r}H${x2 - r}a${r} ${r} 0 0 1 ${r} ${r}` +
    `V${y2 - r}a${r} ${r} 0 0 1 -${r} ${r}H${x1 + r}a${r} ${r} 0 0 1 -${r} -${r}Z"/>`
  )
}

const headerSvg = (W: number, where: Env, m: Main): string => {
  const [, , c3] = rowEdges(W)
  const cx = cardInset()
  // The card's right edge, cx from the panel's, as on the left.
  const cardW = W - cx
  const x0 = cx + PAD

  // Repo: folder, then its parent path, then the branch pill ending on the time column.
  // The folder starts at x0, on the card's titles.
  let pill = ''
  let pillX = c3
  if (where.branch) {
    const maxText = Math.max(30, W * 0.4 - 26)
    let branch = where.branch
    while (branch.length > 2 && monoWidth(branch, SIZE_SMALL) > maxText) branch = branch.slice(0, -2) + '…'
    const pw = Math.round(26 + monoWidth(branch, SIZE_SMALL))
    pillX = c3 - pw
    pill =
      `<rect class="tile" x="${pillX}" y="${Y_ID - 11}" width="${pw}" height="18" rx="6"/>${BRANCH_ICON(pillX + 6, Y_ID - 8)}` +
      `<text class="t" x="${pillX + 20}" y="${Y_ID + 2}" font-family="${MONO}" font-size="${SIZE_SMALL}">${xml(branch)}</text>`
  }
  const folder = fitText(where.folder || '—', SIZE_KEY, Math.max(40, pillX - x0 - 12 - 60))
  const pathX = Math.round(x0 + textWidth(folder, SIZE_KEY) * 1.04 + 6)
  const pathW = pillX - 12 - pathX
  const path = where.path && pathW > 30 ? svgText(pathX, Y_ID, SIZE_SMALL, 'mk', xml(fitMiddle(where.path, SIZE_SMALL, pathW))) : ''

  // Title line: the model on the right, in the row's grey, its effort in the
  // lighter one; the effort goes first when room runs out.
  const modelW = Math.max(0, c3 - x0 - titleWidth(S.mainThread) - 16)
  const name = m.model ? modelName(m.model) : '—'
  const effort = m.model && m.effort ? ` · ${m.effort}` : ''
  const model =
    effort && textWidth(name + effort, SIZE) <= modelW
      ? `${xml(name)}<tspan class="mk">${xml(effort)}</tspan>`
      : xml(fitText(name, SIZE, modelW))
  const pct = Math.round(m.ctxPct ?? 0)
  const pctClass = ctxLevel(pct)

  // The rows: the context, its percentage always in its level's color, then
  // each limit window, its percentage in `.t` while grey.
  const limits = limitsOf(m.limits)
  const rows = [
    { label: S.context, pct, bar: pctClass, text: pctClass },
    ...limits.map(l => {
      const cls = limitLevel(l.pct)
      return { label: `${l.label} ${S.limit}`, pct: l.pct, bar: cls, text: cls === 'ml' ? 't' : cls }
    }),
  ]
  // The bars' edges: right of the label column and left of the percentages,
  // whose column fits three digits (drawn tabular, every digit is as wide).
  const labelW = Math.max(...rows.map(r => textWidth(r.label, SIZE))) + 14
  // Whole pixels, so the thin bars' rounded ends stay crisp.
  const barX = Math.round(x0 + labelW)
  const barW = Math.max(20, Math.round(c3 - boldWidth('888%', SIZE_SMALL) - 16 - barX))
  const bar = (mid: number, p: number, cls: string): string => {
    const h = BAR_H
    const y = Math.round(mid - h / 2)
    return (
      `<rect class="k" x="${barX}" y="${y}" width="${barW}" height="${h}" rx="${h / 2}"/>` +
      (p > 0 ? `<rect class="${cls}" x="${barX}" y="${y}" width="${Math.max(h, 4, Math.round((barW * Math.min(100, p)) / 100))}" height="${h}" rx="${h / 2}"/>` : '')
    )
  }

  const rowsSvg = rows
    .map((r, i) => {
      const y = Y_ROWS + ROW_LINE * i
      return (
        svgText(x0, y, SIZE, 'ml', xml(r.label)) +
        bar(midOf(y, SIZE), r.pct, r.bar) +
        svgText(c3, y, SIZE_SMALL, r.text, `${r.pct}%`, END + BOLD)
      )
    })
    .join('')
  const { yRule, yTokens, bottom } = mainRows(limits.length)

  // Tokens sent and generated, on the right. The cost and the token total sit
  // in the usage table below, beside the subagents' and the session's.
  const tokens =
    `<tspan class="t">${xml(fmtTokens(m.inputTokens))}</tspan><tspan class="mk"> in · </tspan>` +
    `<tspan class="t">${xml(fmtTokens(m.outputTokens))}</tspan><tspan class="mk"> out</tspan>`

  return svg(
    W,
    bottom + CARD_GAP_BELOW,
    `${svgText(x0, Y_ID, SIZE_KEY, 't', xml(folder), BOLD)}${path}${pill}
${cardPath(cx, CARD_TOP, cardW, bottom)}
${sectionTitle(x0, Y_TITLE, S.mainThread)}${svgText(c3, Y_TITLE, SIZE, 'ml', model, END)}
${rowsSvg}
<rect class="k" x="${x0}" y="${yRule}" width="${c3 - x0}" height="1"/>
${svgText(x0, yTokens, SIZE, 'mk', xml(S.tokens))}${svgText(c3, yTokens, SIZE, 't', tokens, END)}`,
  )
}

// The session's usage, a card of its own: the title, the column labels on a
// line of their own, the main thread's row and the subagents' one, on the
// agent rows' column edges, though not in their order (tokens, time, then USD last). Their sum, the
// session's, sits in a band across the card's bottom, under a rule, on a soft
// fill. Before any subagent there is no band: the main thread's row is the
// session's, its cost then in the session's green. The subagents' row says
// how many runs still work and how many failed, with no count of all runs.
// Names in `.ml`, figures in `.t`, labels and units in `.mk`; the session's
// row bold, its name in `.ml` and its figures in `.t`, its cost the card's
// only colored figure, in the green of a healthy context, SIZE_KEY.
const SUB_TITLE = CARD_PAD_TOP
const LABELS_BELOW = 22
const USAGE_LINE = 22
// The band starts BAND_ABOVE under the subagents' row; its line BAND_LINE under
// its top; the card ends BAND_BELOW under that line.
const BAND_ABOVE = 14
const BAND_LINE = 26
const BAND_BELOW = 18
const hasSubagents = (list: readonly AgentRun[]): boolean => list.length > 0
// The session's cost in green at the USD column: SIZE_KEY while it stays
// 12 px clear of the time column, else SIZE.
const usageCost = (c2: number, c3: number, y: number, cost: string): string =>
  svgText(c3, y, boldWidth(cost, SIZE_KEY) <= c3 - c2 - 12 ? SIZE_KEY : SIZE, 'cG', xml(cost), END + BOLD)
const usageRows = () => {
  const yLab = SUB_TITLE + LABELS_BELOW
  const yMain = yLab + USAGE_LINE
  const ySub = yMain + USAGE_LINE
  const yBand = ySub + BAND_ABOVE
  const yTotal = yBand + BAND_LINE
  return { yLab, yMain, ySub, yBand, yTotal }
}
const cardBottom = (list: readonly AgentRun[]): number => {
  const y = usageRows()
  return hasSubagents(list) ? y.yTotal + BAND_BELOW : y.yMain + CARD_PAD_BOTTOM
}
const usageHeight = (list: readonly AgentRun[]): number => cardBottom(list) + CARD_GAP_BELOW

/** The session's sums: the main thread's and the subagents'. `~` while the main thread's cost is restored. */
const sessionTotal = (m: Main, t: ReturnType<typeof totals>): { cost: string; tokens: number } => ({
  cost: `${m.isCostRestored ? '~' : ''}${fmtCost(m.costUsd + t.cost)}`,
  tokens: m.tokens + t.tokens,
})

const usageSvg = (W: number, m: Main, t: ReturnType<typeof totals>, list: readonly AgentRun[], at: number): string => {
  const [c1, c2, c3] = rowEdges(W)
  const H = usageHeight(list)
  const bottom = cardBottom(list)
  const { yLab, yMain, ySub, yBand, yTotal } = usageRows()
  const cx = cardInset()
  // The card's right edge, cx from the panel's, as on the left.
  const cardW = W - cx
  const x0 = cx + PAD
  const running = list.filter(a => a.status === 'running').length
  const failed = list.filter(a => a.status === 'failed').length
  const tokens = fmtTokens(t.tokens)
  const name = (word: string): Figure => ({ w: textWidth(word, SIZE), body: `<tspan class="ml">${xml(word)}</tspan>` })
  // A failed count keeps the red of the failed mark.
  const failedFigure: Figure = {
    w: textWidth(`${failed} ${S.isFailed}`, SIZE),
    body: `<tspan class="cF">${failed}</tspan> <tspan class="mk">${S.isFailed}</tspan>`,
  }
  const subName = spaced(
    [
      [name(S.subagents)],
      running ? [labelled(String(running), S.isRunning, 'after')] : [],
      failed ? [failedFigure] : [],
    ].filter(g => g.length),
    c1 - x0 - textWidth(tokens, SIZE) - 16,
    ySub,
  )
  const isAlone = !hasSubagents(list)
  const mainRow =
    svgText(x0, yMain, SIZE, 'ml', xml(fitText(S.main, SIZE, c1 - x0 - textWidth(fmtTokens(m.tokens), SIZE) - 16))) +
    svgText(c1, yMain, SIZE, 't', xml(fmtTokens(m.tokens)), END) +
    (hasMainTime(m) ? svgText(c2, yMain, SIZE, 't', xml(fmtTime(mainTime(m, at))), END) : '') +
    (isAlone ? usageCost(c2, c3, yMain, mainCost(m)) : svgText(c3, yMain, SIZE, 't', xml(mainCost(m)), END))
  const subRow = isAlone
    ? ''
    : `<g transform="translate(${x0},0)">${subName}</g>` +
      svgText(c1, ySub, SIZE, 't', xml(tokens), END) +
      svgText(c2, ySub, SIZE, 't', xml(fmtTime(t.time)), END) +
      svgText(c3, ySub, SIZE, 't', xml(fmtCost(t.cost)), END)
  const sum = sessionTotal(m, t)
  // The band: a rule across the card, then a soft fill down to its rounded bottom.
  const r = CARD_R
  const band = !isAlone
    ? `<path class="k" fill-opacity="0.35" d="M${cx} ${yBand}H${cardW}V${bottom - r}a${r} ${r} 0 0 1 -${r} ${r}H${cx + r}a${r} ${r} 0 0 1 -${r} -${r}Z"/>` +
      `<rect class="k" x="${cx}" y="${yBand}" width="${cardW - cx}" height="1"/>` +
      svgText(x0, yTotal, SIZE, 'ml', xml(fitText(S.total, SIZE, c1 - x0 - boldWidth(fmtTokens(sum.tokens), SIZE) - 12)), BOLD) +
      svgText(c1, yTotal, SIZE, 't', xml(fmtTokens(sum.tokens)), END + BOLD) +
      (hasMainTime(m) ? svgText(c2, yTotal, SIZE, 't', xml(fmtTime(sessionTime(m, list, at))), END + BOLD) : '') +
      usageCost(c2, c3, yTotal, sum.cost)
    : ''
  return svg(
    W,
    H,
    `${cardPath(cx, 0, cardW, bottom)}
${sectionTitle(x0, SUB_TITLE, S.usage)}
${svgText(c1, yLab, SIZE_SMALL, 'mk', S.tokens, END)}${svgText(c2, yLab, SIZE_SMALL, 'mk', S.time, END)}${svgText(c3, yLab, SIZE_SMALL, 'mk', S.cost, END)}
${mainRow}${subRow}${band}`,
  )
}

// The usage table in words: for a screen reader.
const usageAlt = (m: Main, t: ReturnType<typeof totals>, list: readonly AgentRun[], at: number): string => {
  const sum = sessionTotal(m, t)
  const time = (ms: number): string => (hasMainTime(m) ? `, ${fmtTime(ms)}` : '')
  return [
    `${S.usage}: ${S.main} ${mainCost(m)}, ${fmtTokens(m.tokens)} ${S.tokensWord}${time(mainTime(m, at))}`,
    ...(hasSubagents(list)
      ? [
          `${S.subagents} ${fmtCost(t.cost)}, ${fmtTokens(t.tokens)} ${S.tokensWord}, ${fmtTime(t.time)}`,
          `${S.total} ${sum.cost}, ${fmtTokens(sum.tokens)} ${S.tokensWord}${time(sessionTime(m, list, at))}`,
        ]
      : []),
  ].join('; ')
}

// A line of the list in 11 px and the `.mk` grey of `ctx`, `in` and `out`:
// "No subagents yet", and the "Running · n" and "Finished · n" labels. Drawn,
// not a dim Text, so the grey is ours and not the surface's.
const NOTE_H = 18
const noteSvg = (W: number, text: string): string =>
  svg(W, NOTE_H, `<text class="mk" x="0" y="13" font-family="${FONT}" font-size="${SIZE_SMALL}">${xml(text)}</text>`)

// The task's own progress when the worker reports steps; a finished run is full.
const progressOf = (a: AgentRun): number | null => {
  if (a.status === 'done') return 1
  if (a.stepTotal) return Math.min(1, (a.stepDone ?? 0) / a.stepTotal)
  return null
}

const ctxOf = (a: AgentRun): number => (a.contextMax ? Math.min(100, Math.round((a.contextTokens / a.contextMax) * 100)) : 0)

// Rows are taller and airier. A run that ended well or was stopped folds to
// one line on its own; its arrow unfolds it. Failed and running runs always
// show in full.
const isFolded = (a: AgentRun, p: Panel): boolean => isFoldable(a) && !(p.expanded ?? []).includes(a.id)

// Height, gap between text lines, crab scale and where the text starts. Text
// blocks and the crab sit centred in the row.
type RowGeom = { H: number; gap: number; scale: number; textX: number }
const FULL_ROOT: RowGeom = { H: 76, gap: 19, scale: 0.9, textX: 38 }
const FULL_SUB: RowGeom = { H: 64, gap: 17, scale: 0.7, textX: 30 }
const FOLD_ROOT: RowGeom = { H: 38, gap: 0, scale: 0.6, textX: 26 }
const FOLD_SUB: RowGeom = { H: 32, gap: 0, scale: 0.5, textX: 22 }
const geomOf = (r: TreeRow, isFold: boolean): RowGeom =>
  r.depth > 0 ? (isFold ? FOLD_SUB : FULL_SUB) : isFold ? FOLD_ROOT : FULL_ROOT

// Baselines of `n` lines `gap` apart, centred on the row (+4: half a cap height).
const baselines = (H: number, n: number, gap: number): number[] =>
  Array.from({ length: n }, (_, k) => Math.round(H / 2 + 4 - ((n - 1) * gap) / 2 + k * gap))

// The crab's body spans rows 10 to 26 of its 28-row grid: centre that.
const crabTop = (H: number, sc: number): number => Math.round(H / 2 - 18 * sc)

// The metrics form a borderless table of three right-aligned columns, the same
// widths on every row, so cost, time and tokens line up down the whole list.
const COL_GAP = 20
// The slot right of each desktop row's time column: a failed run draws its
// mark there; a running or finished run leaves it blank for its stop or fold
// Button, which lies over it. Every row is drawn the full width, so all rows
// shrink alike and their columns line up. ROW_GAP keeps the slot clear of the
// time column: the stop's native Button runs a little wider than ARROW_W and
// does not grow with the drawing, so 4 px left it touching the figures.
const ARROW_W = 16
const ROW_GAP = 12
// The desktop pane's layout, the same rules as the usage-stats mod.
// CSS pixels per pane column, a little above the desktop's code-font advance,
// so the SVGs come out at least as wide as the pane and are only ever shrunk.
const PX_PER_COLUMN = 9.5
// Rows between the pane's sections, and above the first one.
const PANE_GAP = 4
const PANE_TOP = 2
// Columns of room on each side, growing with the pane: 4 % of its width, plus
// a fifth of every column past 80, so a wide pane keeps its content narrower.
// From 2 columns in a narrow pane to 40 in a very wide one.
export const sidePadding = (cols: number): number =>
  Math.max(2, Math.min(40, Math.round(cols * 0.04 + Math.max(0, cols - 80) * 0.2)))
// A wider pane draws everything a little larger: text, crabs, gaps and rows
// alike. Up to SCALE_FROM px the drawing keeps its own sizes; past it, it grows
// one step per SCALE_SPAN px, to SCALE_MAX. Each drawing is laid out SCALE
// times narrower, then boxed at the pane's width, so its columns still line up.
const SCALE_FROM = 480
const SCALE_SPAN = 1100
const SCALE_MAX = 1.35
const drawScale = (W: number): number => Math.min(SCALE_MAX, Math.max(1, 1 + (W - SCALE_FROM) / SCALE_SPAN))
// The drawing `s` times its size: the same viewBox in a larger box.
const scaled = (source: string, s: number): string =>
  s === 1
    ? source
    : source.replace(
        /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="([\d.]+)" height="([\d.]+)"/,
        (_, w: string, h: string) =>
          `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(Number(w) * s * 100) / 100}" height="${Math.round(Number(h) * s * 100) / 100}"`,
      )
// The metric columns of the rows, and of the header above them, from the pane's width.
const rowEdges = (W: number): [number, number, number] => metricEdges(W - ARROW_W - ROW_GAP)
// A foldable row lights while hovered. A translucent grey reads on
// both themes; no theme key paints a background.
const ROW_HOVER = 'rgba(128,128,128,0.08)'
// The slot Buttons keep their resting look under the pointer: dim, no
// background. The desktop builds the pane's page nodes anew on every drawing
// (once a second while runs work), so a Button under the pointer lost its
// hover look and faded back in: a flash. With the same look either way, a new
// drawing has nothing to fade. Needs the row's keyed Box.
const SLOT_HOVER = { dimColor: true, backgroundColor: 'rgba(0,0,0,0)' } as const
// The stop's slot lights while hovered, on the keyed Box around its Button. A
// Box draws as a page node with no fade, so its hover comes back at once on a
// new drawing; the Button's eases in, hence SLOT_HOVER. Darker than ROW_HOVER.
const STOP_HOVER = 'rgba(128,128,128,0.2)'
// Widths also fit the usage card's bold totals (bold runs ~6% wider); its
// SIZE_KEY USD shrinks where it would not fit (`usageCost`).
const HEADER_BOLD = 1.06
const METRIC_COLS: [number, number, number] = [
  Math.max(textWidth('888k', SIZE_SMALL), textWidth('8.8M', SIZE_KEY) * HEADER_BOLD),
  Math.max(textWidth('in 8.8M', SIZE_SMALL), textWidth('$88.88', SIZE_KEY) * HEADER_BOLD),
  Math.max(textWidth('out 888k', SIZE_SMALL), textWidth('8:88:88', SIZE_KEY) * HEADER_BOLD),
]
// Right edge of each column, from the row's right edge.
const metricEdges = (RX: number): [number, number, number] => {
  const [, w2, w3] = METRIC_COLS
  const c3 = RX
  const c2 = c3 - w3 - COL_GAP
  return [c2 - w2 - COL_GAP, c2, c3]
}

const altOf = (r: TreeRow, state: string): string =>
  `${r.depth > 0 ? '↳ ' : ''}${r.a.description || r.a.type}: ${modelName(r.a.model)}, ${state}${r.kids > 0 ? `, ${r.kids} ${S.sub}` : ''}` +
  // A folded row still says its cost and tokens to a screen reader.
  `, ${fmtCost(r.a.costUsd)}, ${fmtTokens(r.a.tokens)} ${S.tokensWord}`

// Steps as small blocks after "3/5" (a thin bar past 8 steps). Returns the markup
// and the width it took.
const MAX_STEP_BLOCKS = 8
const stepBlocks = (x: number, base: number, done: number, total: number): [string, number] => {
  if (total > MAX_STEP_BLOCKS) {
    const w = 48
    const fill = Math.round((w * Math.min(done, total)) / total)
    return [`<rect class="k" x="${x}" y="${base - 6}" width="${w}" height="3" rx="1.5"/><rect class="cR" x="${x}" y="${base - 6}" width="${fill}" height="3" rx="1.5"/>`, w]
  }
  const blocks = Array.from({ length: total }, (_, k) => `<rect class="${k < done ? 'cR' : 'k'}" x="${x + k * 8}" y="${base - 7}" width="6" height="4" rx="1"/>`)
  return [blocks.join(''), total * 8 - 2]
}

// A row knows its place in the tree of spawns. Subagents draw smaller,
// indented under the run that spawned them, joined to it by tree lines.
// The "two densities" layout. In full, the left block (title; type,
// model and effort; steps) faces the metrics table (cost, time; context;
// total, sent and generated tokens). Folded, the title faces cost and time.
const agentSvg = (W: number, row: TreeRow, at: number, bodyIdx: number, isFold = false): string => {
  const { a } = row
  const d = Math.min(row.depth, MAX_DEPTH)
  const isSub = d > 0
  const ind = d * INDENT
  const g = geomOf(row, isFold)
  const { H, scale: sc } = g
  const crabY = crabTop(H, sc)
  const x0 = ind + g.textX
  const [c1, c2, c3] = rowEdges(W)
  const crabBottom = crabY + Math.round(28 * sc)

  // Tree lines: ancestors with later siblings keep their rail; this row's own
  // elbow; a stub down from the crab when children follow.
  const railX = (level: number): number => (level - 1) * INDENT + RAIL_OFFSET
  const midY = crabY + Math.round(14 * sc)
  const lines: string[] = []
  for (let level = 1; level < d; level++) {
    if (row.rails[level]) lines.push(`<line class="tr" x1="${railX(level)}" y1="0" x2="${railX(level)}" y2="${H}"/>`)
  }
  if (isSub) {
    const x = railX(d)
    lines.push(`<path class="tr" d="M${x} 0V${row.isLast ? midY - 4 : H}"/>`)
    lines.push(`<path class="tr" d="M${x} ${midY - 4}q0 4 4 4H${ind - 2}"/>`)
  }
  if (row.kids > 0 && row.depth < MAX_DEPTH) {
    const x = railX(d + 1)
    lines.push(`<line class="tr" x1="${x}" y1="${crabBottom + 2}" x2="${x}" y2="${H}"/>`)
  }

  const text = (x: number, y: number, size: number, cls: string, body: string, extra = ''): string =>
    `<text class="${cls}" x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" font-variant-numeric="tabular-nums"${extra}>${body}</text>`
  const end = ' text-anchor="end"'
  const cell = (x: number, y: number, size: number, cls: string, body: string): string => (body ? text(x, y, size, cls, body, end) : '')
  const cost = fmtCost(a.costUsd)
  const time = fmtTime(elapsed(a, at))
  const crabSvg = `<g class="b${bodyIdx}">${crab(ind, crabY, costumeOf(a.type), a.status === 'running', sc)}</g>`
  const groupEnd = row.isGroupEnd ? `<line class="ln" x1="0" y1="${H - 0.5}" x2="${W - ARROW_W}" y2="${H - 0.5}"/>` : ''
  const mark = a.status === 'failed' ? failedMark(W - ARROW_W / 2, Math.round(H / 2)) : ''

  if (isFold) {
    const [y] = baselines(H, 1, 0)
    const size = isSub ? 11 : 12
    // A stopped or interrupted run keeps saying so after its title, bold in the light `.mk` grey.
    const endWord = endWordOf(a)
    const stopped = endWord ? ` · ${endWord}` : ''
    const titleW = Math.max(0, c2 - METRIC_COLS[1] - x0 - 12 - textWidth(stopped, 11))
    const title = xml(fitText(a.description || a.type, size, titleW)) + (stopped ? `<tspan class="mk" font-size="11" font-weight="600">${xml(stopped)}</tspan>` : '')
    return svg(
      W,
      H,
      `${lines.join('')}${crabSvg}
${text(x0, y ?? 0, size, 's', title, ' font-weight="500"')}
${text(c2, y ?? 0, 11, 'ml', xml(cost), `${end} font-weight="600"`)}${cell(c3, y ?? 0, 11, 'ml', xml(time))}
${mark}${groupEnd}`,
    )
  }

  const ctx = ctxOf(a)
  const fmtSplit = (n: number | undefined): string => (n === undefined ? '—' : fmtTokens(n))
  const [titleSize, s1] = isSub ? [11, 11] : [12, 12]
  const [r1 = 0, r2 = 0, r3 = 0] = baselines(H, 3, g.gap)
  // Tokens: the total bare, then sent and generated, each after its label. Only
  // cost and context percentage stand out, bold; the rest share the labels' grey.
  const labelled = (label: string, v: string): string => `<tspan class="mk">${label}</tspan> ${xml(v)}`
  const metrics = [
    text(c2, r1, s1, 'ml', xml(cost), `${end} font-weight="600"`),
    cell(c3, r1, s1, 'ml', xml(time)),
    cell(c1, r2, 11, 'mk', 'ctx'),
    text(c2, r2, 11, 'ml', `${ctx}%`, `${end} font-weight="600"`),
    cell(c3, r2, 11, 'ml', xml(fmtTokens(a.contextTokens))),
    cell(c1, r3, 11, 'ml', xml(fmtTokens(a.tokens))),
    cell(c2, r3, 11, 'ml', labelled('in', fmtSplit(a.inputTokens))),
    cell(c3, r3, 11, 'ml', labelled('out', fmtSplit(a.outputTokens))),
  ].join('')

  // How far each left line may run before it meets the metrics beside it: row 1
  // leaves column 1 empty, row 2 holds only "ctx" there, row 3 is full width.
  const roomTo = (edge: number): number => Math.max(0, edge - x0 - 12)
  const titleW = roomTo(c2 - METRIC_COLS[1])
  const metaW = roomTo(c1 - textWidth('ctx', 11))
  const leftW = roomTo(c1 - METRIC_COLS[0])

  // Three lines, centred. Line 2 is the model and its effort (plus
  // round, subagents and failure); line 3 the agent type, then the steps.
  const [l1 = 0, l2 = 0, l3 = 0] = baselines(H, 3, g.gap)
  // The model in the row's grey; its effort and the round in the lighter `.mk`
  // grey, as on the main thread's line.
  const meta: [string, string][] = [[modelName(a.model), 's']]
  if (a.effort) meta.push([` · ${a.effort}`, 'mk'])
  if (a.round > 1) meta.push([` · ${S.round} ${a.round}`, 'mk'])
  if (row.kids > 0) meta.push([` · ↳ ${row.kids} ${S.sub}`, 's'])
  // The run's end, when it is not a plain finish, bold: a failure in red, a stop
  // or an interruption in the light `.mk` grey.
  const [tail, tailCls] =
    a.status === 'failed'
      ? [` · ${S.failed}`, 'cF']
      : endWordOf(a)
        ? [` · ${endWordOf(a)}`, 'mk']
        : a.isStopRequested
          ? [` · ${S.stopping}…`, 'mk']
          : ['', '']
  // Each part in its grey while the line fits; past that, the whole cut in the row's grey.
  const metaPlain = meta.map(([t]) => t).join('')
  const metaRoom = Math.max(0, metaW - textWidth(tail, 11))
  const metaRich =
    (textWidth(metaPlain, 11) <= metaRoom
      ? meta.map(([t, cls]) => `<tspan class="${cls}">${xml(t)}</tspan>`).join('')
      : xml(fitText(metaPlain, 11, metaRoom))) + (tail ? `<tspan class="${tailCls}" font-weight="600">${xml(tail)}</tspan>` : '')

  let line3 = ''
  if (a.stepTotal) {
    const total = a.stepTotal
    const done = a.stepDone ?? 0
    const count = `${done}/${total}`
    const [, bw] = stepBlocks(0, 0, done, total)
    // The steps come first in priority: the type gets what they leave.
    const stepsW = textWidth(count, 11) + 6 + bw
    const typeRoom = leftW - stepsW - 10
    const typeText = typeRoom >= 30 ? fitText(a.type, 11, typeRoom) : ''
    let x = x0 + (typeText ? textWidth(typeText, 11) + 10 : 0)
    if (typeText) line3 += text(x0, l3, 11, 'mk', xml(typeText))
    line3 += text(x, l3, 11, 't', count, ' font-weight="600"')
    x += textWidth(count, 11) + 6
    // The count and its blocks alone: the step's note made the line too long.
    if (x + bw <= x0 + leftW) line3 += stepBlocks(x, l3, done, total)[0]
  } else {
    line3 = text(x0, l3, 11, 'mk', xml(fitText(a.type, 11, leftW)))
  }

  return svg(
    W,
    H,
    `${lines.join('')}${crabSvg}
${text(x0, l1, titleSize, 't', xml(fitText(a.description || a.type, titleSize, titleW)), ' font-weight="600"')}
${text(x0, l2, 11, 's', metaRich)}
${line3}
${metrics}
${mark}${groupEnd}`,
  )
}

// --- terminal drawing: the same rows in text.

const ctxBar = (pct: number, width: number): string => {
  const filled = Math.round((width * pct) / 100)
  return '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled))
}

const STATUS_GLYPH: Record<AgentStatus, string> = { running: '●', done: '✓', failed: '✗', stopped: '■', interrupted: '◌' }

// Opens the agents pane, or closes it when it is up; true when it ends up open.
async function togglePane($: EngineInterface): Promise<boolean> {
  const isOpen = (await $.ui.panes()).some(p => p.id === PANE)
  if (isOpen) {
    await $.ui.close({ id: PANE })
    return false
  }
  const at = await $.clock.now()
  await update($, now, () => at)
  await $.ui.open({ id: PANE, title: S.pane })
  return true
}

// Folder, parent path and branch, read from the session and git. Runs
// at start, after each Bash call (a checkout moves the branch) and when the main
// thread ends a turn; never while drawing, which happens once a second.
async function refreshEnv($: EngineInterface): Promise<void> {
  const root = (await $.session.root()).replace(/\/+$/, '')
  const home = ((await $.env.get('HOME')) ?? '').replace(/\/+$/, '')
  const cut = root.lastIndexOf('/')
  const folder = root.slice(cut + 1) || root
  const parent = cut > 0 ? root.slice(0, cut) : '/'
  const path = home && (parent === home || parent.startsWith(`${home}/`)) ? `~${parent.slice(home.length)}` : parent
  let branch: string | undefined
  try {
    const git = (args: string[]) => $.process.run(['git', ...args], { cwd: root, timeoutMs: 2000 })
    const r = await git(['branch', '--show-current'])
    if (r.exitCode === 0) branch = r.stdout.trim()
    if (r.exitCode === 0 && !branch) {
      const h = await git(['rev-parse', '--short', 'HEAD'])
      branch = h.exitCode === 0 ? `@${h.stdout.trim()}` : undefined
    }
  } catch {
    branch = undefined
  }
  await update($, env, prev => (prev.folder === folder && prev.path === path && prev.branch === branch ? prev : { ...prev, folder, path, branch }))
}

const mainModel = (m: Main): string => (m.model ? (m.effort ? `${modelName(m.model)} · ${m.effort}` : modelName(m.model)) : '—')

// The main thread's cost; `~` when it starts from the engine's restored total.
const mainCost = (m: Main): string => `${m.isCostRestored ? '~' : ''}${fmtCost(m.costUsd)}`

// The main thread's section in words: for a screen reader and the terminal.
const mainSummary = (m: Main): string[] => [
  `${S.context} ${Math.round(m.ctxPct ?? 0)}%`,
  `${mainCost(m)} · ${fmtTokens(m.tokens)} ${S.tokensWord} · in ${fmtTokens(m.inputTokens)} out ${fmtTokens(m.outputTokens)}`,
  ...limitsOf(m.limits).map(l => `${l.label} ${S.limit} ${l.pct}%`),
]

// The main thread's context and the account's limits, as the engine measured them.
const measured = (prev: Main, u: Pick<SessionUsage, 'context' | 'rateLimits'>): Main => ({
  ...prev,
  ctxPct: u.context.percent,
  limits: u.rateLimits.map(r => ({ kind: r.kind, pct: r.percentUsed })),
})

// ---------------------------------------------------------------------------
// The panel across resumes. `$.state` lives as long as the session in its
// process: a resumed conversation runs in a new process and starts empty, and
// the history it loads raises no `turn.step` or `agent.spawn` again. So each
// session's figures are kept in `$.store` under `session:<id>` and put back
// when the session comes back under the same id. A fork gets a new id and no
// snapshot: like a session from before snapshots, it starts from the engine's
// own cost total, marked as restored.

const SNAP_PREFIX = 'session:'
const SNAP_VERSION = 1
// The store holds 4 MiB for the plugin, prices included: snapshots keep to at
// most this many, and this many bytes of JSON in all, the oldest going first.
const SNAP_MAX_COUNT = 200
const SNAP_MAX_BYTES = 1_500_000
// The clock's ticks (one a second) between writes while something changed.
const SNAP_EVERY_TICKS = 3
// Snapshots older than the person's `cleanupPeriodDays` go too, as their
// transcripts do; this many days when the setting cannot be read.
const SNAP_DEFAULT_DAYS = 30
// `session.end` writes only with at least this much of its short bound left.
const SNAP_END_MIN_MS = 300
const MAX_RUNS = 200

type SavedMain = Pick<Main, 'model' | 'effort' | 'tokens' | 'inputTokens' | 'outputTokens' | 'costUsd' | 'isCostRestored' | 'spans' | 'isTurnsRebuilt'>
type Snapshot = { v: typeof SNAP_VERSION; savedAt: number; agents: AgentRun[]; main: SavedMain; expanded: string[] }

// Something a snapshot holds may have changed since the last write. True at
// load, so a hot reload keeps a change from just before it; an empty session
// writes nothing anyway.
let isDirty = true
// The session last checked and its check, shared by every caller. A session
// under another id (a `/clear`, `/resume` or `/branch` in the process) is
// checked anew.
let checked: { id: string; done: Promise<void> } | undefined
// Whether each session's snapshot could be read in this module copy. One that
// could not is never written over; a new copy reads again before writing.
const readable = new Map<string, boolean>()
let ticks = 0
// Ticks between writes kept for the clock alone, while something works.
const CLOCK_WRITE_TICKS = 30
let clockTicks = 0

const markDirty = (): void => {
  isDirty = true
}

const STATUSES: readonly AgentStatus[] = ['running', 'done', 'failed', 'stopped', 'interrupted']
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const countOf = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)
const textOf = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const statusOf = (v: unknown): AgentStatus | undefined => STATUSES.find(s => s === v)

// A run's earlier spans as a snapshot kept them: absent stays absent, anything
// off is null, so the run and its snapshot are refused whole.
const savedSpans = (v: unknown, max = MAX_SPANS): [number, number][] | undefined | null => {
  if (v === undefined) return undefined
  if (!Array.isArray(v) || v.length > max) return null
  const spans: [number, number][] = []
  for (const pair of v) {
    const s = Array.isArray(pair) && pair.length === 2 ? countOf(pair[0]) : undefined
    const e = Array.isArray(pair) && pair.length === 2 ? countOf(pair[1]) : undefined
    const before = spans[spans.length - 1]?.[1] ?? 0
    if (s === undefined || e === undefined || e < s || s < before) return null
    spans.push([s, e])
  }
  return spans
}

// A run as a snapshot kept it; undefined when a field it needs is off. A stop
// asked for in an earlier process is never carried over: the run would refuse
// its tools when its parent resumes it.
const savedRun = (v: unknown): AgentRun | undefined => {
  if (!isRecord(v)) return undefined
  const id = textOf(v.id)
  const type = textOf(v.type)
  const description = textOf(v.description)
  const model = textOf(v.model)
  const status = statusOf(v.status)
  const startedAt = countOf(v.startedAt)
  const contextTokens = countOf(v.contextTokens)
  const contextMax = countOf(v.contextMax)
  const tokens = countOf(v.tokens)
  const costUsd = countOf(v.costUsd)
  const steps = countOf(v.steps)
  const round = countOf(v.round)
  const spans = savedSpans(v.spans)
  const resumedAt = countOf(v.resumedAt)
  // The last span opens after the earlier ones close.
  const lastEnd = spans?.[spans.length - 1]?.[1]
  if (
    spans === null ||
    (v.resumedAt !== undefined && resumedAt === undefined) ||
    (lastEnd !== undefined && (resumedAt === undefined || resumedAt < lastEnd)) ||
    id === undefined ||
    type === undefined ||
    description === undefined ||
    model === undefined ||
    status === undefined ||
    startedAt === undefined ||
    contextTokens === undefined ||
    contextMax === undefined ||
    tokens === undefined ||
    costUsd === undefined ||
    steps === undefined ||
    round === undefined
  )
    return undefined
  return {
    id,
    agentId: textOf(v.agentId),
    parentAgentId: textOf(v.parentAgentId),
    type,
    description,
    model,
    effort: textOf(v.effort),
    status,
    startedAt,
    resumedAt,
    endedAt: countOf(v.endedAt),
    spans,
    contextTokens,
    contextMax,
    tokens,
    inputTokens: countOf(v.inputTokens),
    outputTokens: countOf(v.outputTokens),
    costUsd,
    steps,
    round,
    stepDone: countOf(v.stepDone),
    stepTotal: countOf(v.stepTotal),
    stepNote: textOf(v.stepNote),
  }
}

// What `$.store` gave back as a snapshot; undefined when any part is off, so
// a damaged one is never shown in part.
const snapshotOf = (v: unknown): Snapshot | undefined => {
  if (!isRecord(v) || v.v !== SNAP_VERSION || !Array.isArray(v.agents) || v.agents.length > MAX_RUNS || !isRecord(v.main)) return undefined
  const m = v.main
  const savedAt = countOf(v.savedAt)
  const tokens = countOf(m.tokens)
  const inputTokens = countOf(m.inputTokens)
  const outputTokens = countOf(m.outputTokens)
  const costUsd = countOf(m.costUsd)
  const mainSpans = savedSpans(m.spans, MAX_MAIN_SPANS)
  if (savedAt === undefined || tokens === undefined || inputTokens === undefined || outputTokens === undefined || costUsd === undefined || mainSpans === null) return undefined
  const runs = v.agents.map(savedRun)
  const agents = runs.filter((a): a is AgentRun => a !== undefined)
  if (agents.length !== runs.length) return undefined
  const expanded = Array.isArray(v.expanded) ? v.expanded.filter((x): x is string => typeof x === 'string').slice(-MAX_RUNS) : []
  return {
    v: SNAP_VERSION,
    savedAt,
    agents,
    main: {
      model: textOf(m.model),
      effort: textOf(m.effort),
      tokens,
      inputTokens,
      outputTokens,
      costUsd,
      isCostRestored: m.isCostRestored === true ? true : undefined,
      spans: mainSpans,
      isTurnsRebuilt: m.isTurnsRebuilt === true ? true : undefined,
    },
    expanded,
  }
}

// A run still working when its process ended did not finish there.
const restoredRun = (a: AgentRun, at: number): AgentRun =>
  a.status === 'running' ? { ...a, status: 'interrupted', endedAt: a.endedAt ?? at } : a

// The session's snapshot; undefined when absent, damaged or unreadable. Notes
// whether the store could be read for it.
async function readSnapshot($: EngineInterface, id: string): Promise<Snapshot | undefined> {
  try {
    const v = await $.store.get(SNAP_PREFIX + id)
    readable.set(id, true)
    return snapshotOf(v)
  } catch {
    readable.set(id, false)
    return undefined
  }
}

// Puts the session's snapshot back, once per session and before its figures
// move: at `session.start`, and at any tick, model request or write that
// finds the session under a new id (a `/clear`, `/resume` or `/branch` in the
// process raises no `session.start`). Atoms
// that already belong to the session (a hot reload) are left alone. With no
// snapshot, a session that already cost something the panel did not see shows
// the engine's own total, marked as restored. A session with no snapshot, or
// one still marked restored, is then rebuilt from its transcript files beside
// the rest (rebuildSession).
async function ensureSession($: EngineInterface): Promise<void> {
  const id = await $.session.id()
  if (checked?.id !== id) checked = { id, done: restoreSession($, id).catch(() => undefined) }
  return checked.done
}

async function restoreSession($: EngineInterface, id: string): Promise<void> {
  const current = await read($, main)
  if (current.sessionId === id) {
    // A hot reload: the atoms are this session's already. A copy that never
    // read the main thread's turns back (before 0.9.8): read them now.
    if (!current.isTurnsRebuilt) void rebuildTurns($, id, await $.clock.now()).catch(() => undefined)
    return
  }
  const snap = await readSnapshot($, id)
  const engineCost = (await $.session.usage().catch(() => undefined))?.cost?.usd ?? 0
  // No request of this process has run yet: the transcript holds all before it.
  const cutAt = await $.clock.now()
  let isRestored = false
  // What the figures took from outside the transcript files; absent: no rebuild.
  let base: Figures | undefined
  await update($, main, was => {
    base = undefined
    if (was.sessionId === id) return was
    // Time measured under another session never carries over.
    const prev = was.sessionId === undefined ? was : { ...was, spans: undefined, turnId: undefined, turnAt: undefined, waits: undefined, isTurnsRebuilt: undefined }
    if (snap) {
      isRestored = true
      if (snap.main.isCostRestored) base = snap.main
      // Anything counted before the snapshot came back adds to it.
      return {
        ...prev,
        sessionId: id,
        model: prev.model ?? snap.main.model,
        effort: prev.effort ?? snap.main.effort,
        tokens: prev.tokens + snap.main.tokens,
        inputTokens: prev.inputTokens + snap.main.inputTokens,
        outputTokens: prev.outputTokens + snap.main.outputTokens,
        costUsd: prev.costUsd + snap.main.costUsd,
        isCostRestored: snap.main.isCostRestored,
        spans: joinSpans(snap.main.spans, prev.spans),
        isTurnsRebuilt: snap.main.isTurnsRebuilt,
      }
    }
    const isEstimate = engineCost > 0 && prev.tokens === 0 && prev.costUsd === 0
    base = { ...NO_FIGURES, costUsd: isEstimate ? engineCost : 0 }
    if (isEstimate) return { ...prev, sessionId: id, costUsd: engineCost, isCostRestored: true }
    return { ...prev, sessionId: id }
  })
  if (base) void rebuildSession($, id, base, cutAt).catch(() => undefined)
  // A snapshot from before the main thread's time was kept: its turns come from the transcript.
  else if (snap && !snap.main.isTurnsRebuilt) void rebuildTurns($, id, cutAt).catch(() => undefined)
  if (!isRestored || !snap) return
  const { agents: runs, savedAt, expanded } = snap
  await update($, agents, list => {
    const have = new Set(list.map(a => a.id))
    return [...runs.filter(a => !have.has(a.id)).map(a => restoredRun(a, savedAt)), ...list].slice(-MAX_RUNS)
  })
  await update($, panel, prev => ({ ...prev, expanded: [...new Set([...(prev.expanded ?? []), ...expanded])].slice(-MAX_RUNS) }))
  await update($, now, prev => Math.max(prev, savedAt))
}

// Writes the snapshot when something changed; an empty session writes none.
// `id`, the ending session's at `session.end`. Else the current session, checked
// first, so a session under a new id has its snapshot back before any write.
async function persist($: EngineInterface, id?: string): Promise<void> {
  if (!isDirty) return
  if (id === undefined) await ensureSession($)
  const owner = id ?? (await $.session.id())
  // Cleared before the reads: a change made while they run marks it again.
  isDirty = false
  const [m, list, p] = await Promise.all([read($, main), read($, agents), read($, panel)])
  // Atoms of another session are never written under this id.
  if (m.sessionId !== undefined && m.sessionId !== owner) return
  if (!readable.has(owner)) await readSnapshot($, owner)
  if (readable.get(owner) !== true) return
  if (list.length === 0 && m.tokens === 0 && !m.isCostRestored) return
  const savedAt = await $.clock.now()
  // A turn in progress is kept up to now: a process that ends mid-turn ends it here.
  const turns = m.turnAt === undefined ? m.spans : capSpans(orderedSpans(mainSpans(m, savedAt)), MAX_MAIN_SPANS)
  const snap: Snapshot = {
    v: SNAP_VERSION,
    savedAt,
    agents: list,
    main: { model: m.model, effort: m.effort, tokens: m.tokens, inputTokens: m.inputTokens, outputTokens: m.outputTokens, costUsd: m.costUsd, isCostRestored: m.isCostRestored, spans: turns, isTurnsRebuilt: m.isTurnsRebuilt },
    expanded: p.expanded ?? [],
  }
  try {
    await $.store.set(SNAP_PREFIX + owner, snap)
  } catch {
    // Most likely the store is full: the next tick tries again after the oldest go.
    isDirty = true
    if (id === undefined) await evict($)
  }
}

// Drops the oldest snapshots past SNAP_MAX_COUNT or SNAP_MAX_BYTES (characters
// of JSON, close enough to bytes for the margin under 4 MiB), and those older
// than `cleanupPeriodDays`. One that cannot be read counts as the oldest.
async function evict($: EngineInterface): Promise<void> {
  const days = await $.settings.read({ key: 'cleanupPeriodDays' }).catch(() => undefined)
  const maxAgeMs = (typeof days === 'number' && days > 0 ? days : SNAP_DEFAULT_DAYS) * 86_400_000
  const at = await $.clock.now()
  const keys = (await $.store.keys()).filter(k => k.startsWith(SNAP_PREFIX))
  const found = await Promise.all(
    keys.map(async key => {
      const v = await $.store.get(key).catch(() => undefined)
      return { key, savedAt: (isRecord(v) ? countOf(v.savedAt) : undefined) ?? 0, bytes: JSON.stringify(v ?? null).length }
    }),
  )
  found.sort((a, b) => b.savedAt - a.savedAt)
  let bytes = 0
  for (const [i, s] of found.entries()) {
    bytes += s.bytes
    if (i >= SNAP_MAX_COUNT || bytes > SNAP_MAX_BYTES || at - s.savedAt > maxAgeMs) await $.store.delete(s.key).catch(() => undefined)
  }
}

// ---------------------------------------------------------------------------
// The panel rebuilt from the transcript files. A session with no snapshot (a
// fork, or one from before snapshots) or one still marked restored is read
// back from Claude Code's own files: the main transcript and, beside it,
// `subagents/agent-<id>.jsonl` with its `.meta.json`. Those files are Claude
// Code's, not part of the mod API, so every field is checked and the rebuild
// lands whole or not at all: on any surprise the panel keeps what it had.
// Only rows from before the session was restored count; the live hooks count
// the rest. What leaves the files: titles, types, model ids, times and counts.

// `$.fs.read` answers at most 4 MiB at a time.
const REBUILD_CHUNK = 4 * 1024 * 1024
// The largest session seen on disk ran to 147 MB in 82 files, read in 0.4 s.
const REBUILD_MAX_BYTES = 256 * 1024 * 1024
const REBUILD_MAX_MS = 10_000
// A meta file runs near 400 bytes.
const META_MAX_BYTES = 64 * 1024
// A title read from a file, not handed over by the engine, is cut to this.
const TITLE_MAX = 200
// No response counts more tokens of one kind than this.
const USAGE_MAX = 10_000_000
const AGENT_FILE = /^agent-([A-Za-z0-9_-]{1,64})\.jsonl$/
const AGENT_ID = /^[A-Za-z0-9_-]{1,64}$/
const SESSION_ID = /^[0-9a-f-]{36}$/
// A tool result's id, outside any quoted text (that one has its quotes escaped).
const ANSWERED = /"tool_use_id":"(toolu_[A-Za-z0-9_-]{1,64})"/g
const NOTICE = /<task-id>([A-Za-z0-9_-]{1,64})<\/task-id>[\s\S]*?<status>([a-z_]{1,20})<\/status>/g
// A row's first timestamp: in a tool result row, the row's own.
const RESULT_TIME = /"timestamp":"([^"]{1,40})"/
const NOTICE_ENDS = new Map<string, AgentStatus>([
  ['completed', 'done'],
  ['failed', 'failed'],
  ['killed', 'failed'],
  ['stopped', 'stopped'],
])

type Figures = Pick<Main, 'tokens' | 'inputTokens' | 'outputTokens' | 'costUsd'>
const NO_FIGURES: Figures = { tokens: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }

/** One model request as a transcript kept it. */
type Request = { readonly model: string; readonly usage: Usage; readonly effort?: string; readonly at: number }
/**
 * One mark of the main thread's file for its turns: a row that opens a turn,
 * an answer (with a tool call, or one that waits on the person or on a
 * subagent), or a tool's result.
 */
type TurnMark = {
  readonly at: number
  readonly kind: 'open' | 'answer' | 'result'
  /** An answer that calls a tool. */
  readonly isCall?: boolean
  /** An answer's calls that wait on the person or on a subagent, or the calls a result answers. */
  readonly ids?: readonly string[]
}
/**
 * One file's requests by request id; for the main thread its turn marks and
 * the runs it launched before the cut; for a subagent its first row's time
 * and session.
 */
type Thread = {
  readonly requests: Map<string, Request>
  readonly marks: TurnMark[]
  readonly launched: Set<string>
  firstAt?: number
  originId?: string
}
/** How a run ended, as a task notification said it. */
type Notice = { readonly agentId: string; readonly status: AgentStatus; readonly at: number }
/** What every file read so far said of the runs. */
type Seen = { readonly notices: Notice[]; readonly answered: Set<string> }
type Meta = {
  readonly type: string
  readonly description: string
  readonly parentAgentId?: string
  readonly model?: string
  readonly effort?: string
  readonly toolUseId?: string
  readonly isFinished: boolean
  readonly isStoppedByUser: boolean
}
type History = {
  readonly main: Figures & { readonly model?: string; readonly requests: number; readonly spans: [number, number][] }
  readonly runs: AgentRun[]
  /** Runs the main thread launched before the cut with no file in the session's folder. */
  readonly missing: readonly string[]
  /** When the rebuild's time runs out, by `$.clock.now()`. */
  readonly until: number
}

// Sessions rebuilt in this module copy: each lands once.
const rebuilt = new Set<string>()
// A rebuild that found no transcript yet (a fork's is written only after its
// start) tries again when the main thread ends a turn, until it finds one.
let waiting: { readonly id: string; readonly base: Figures; readonly cutAt: number } | undefined
const NO_TRANSCRIPT = 'no-transcript'

const tokenCount = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= USAGE_MAX ? v : undefined

const timeOf = (v: unknown): number | undefined => {
  const at = typeof v === 'string' ? Date.parse(v) : Number.NaN
  return Number.isFinite(at) ? at : undefined
}

const parsed = (line: string): Record<string, unknown> | undefined => {
  try {
    const v: unknown = JSON.parse(line)
    return isRecord(v) ? v : undefined
  } catch {
    return undefined
  }
}

// A response's usage as the transcript keeps it; undefined when a count is off.
const usageOf = (v: unknown): Usage | undefined => {
  if (!isRecord(v)) return undefined
  const input = tokenCount(v.input_tokens)
  const output = tokenCount(v.output_tokens)
  const reads = tokenCount(v.cache_read_input_tokens ?? 0)
  const writes = tokenCount(v.cache_creation_input_tokens ?? 0)
  const hourly = isRecord(v.cache_creation) ? (v.cache_creation.ephemeral_1h_input_tokens ?? undefined) : undefined
  const hour = hourly === undefined ? undefined : tokenCount(hourly)
  if (input === undefined || output === undefined || reads === undefined || writes === undefined || (hourly !== undefined && hour === undefined)) return undefined
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: reads,
    cache_creation_input_tokens: writes,
    ...(hour === undefined ? {} : { ephemeral_1h_input_tokens: hour }),
  }
}

// An assistant row into the thread. One response is kept in several rows, the
// last with the final counts, so rows share their request's id. False when a
// row is off; rows after the cut, of a side chain, or of an API error are left out.
const addRequest = (row: Record<string, unknown>, thread: Thread, cutAt: number, isMain: boolean): boolean => {
  if (row.type !== 'assistant') return true
  const at = timeOf(row.timestamp)
  if (at === undefined) return false
  if (at >= cutAt || (isMain && row.isSidechain === true) || row.isApiErrorMessage === true) return true
  const message = row.message
  if (!isRecord(message)) return false
  const model = textOf(message.model)
  if (model === undefined) return false
  if (model === '<synthetic>') return true
  const usage = usageOf(message.usage)
  const key = textOf(row.requestId) ?? textOf(message.id)
  if (!usage || key === undefined) return false
  thread.requests.set(key, { model, usage, effort: textOf(row.effort), at })
  return true
}

// Task notifications, from the queued prompt or from the user row that
// delivered it: which run and how it ended. Their other text is left there.
const addNotices = (row: Record<string, unknown>, seen: Seen, cutAt: number): void => {
  const isQueued = row.type === 'queue-operation' && row.operation === 'enqueue'
  const isDelivered = row.type === 'user' && isRecord(row.origin) && row.origin.kind === 'task-notification'
  const text = isQueued ? textOf(row.content) : isDelivered && isRecord(row.message) ? textOf(row.message.content) : undefined
  const at = timeOf(row.timestamp)
  if (text === undefined || at === undefined || at >= cutAt || (isQueued && !text.startsWith('<task-notification>'))) return
  for (const [, agentId, word] of text.matchAll(NOTICE)) {
    const status = NOTICE_ENDS.get(word ?? '')
    if (agentId && status) seen.notices.push({ agentId, status, at })
  }
}

// Reads `path` up to `size` bytes, a range at a time, handing each whole line
// to `onLine`; the last is marked when no newline ends it (a write cut short).
// False when the time runs out or `onLine` refuses a line.
async function readLines(
  $: EngineInterface,
  path: string,
  size: number,
  until: number,
  onLine: (line: string, isLast: boolean) => boolean,
): Promise<boolean> {
  let carry = ''
  for (let offset = 0; offset < size; offset += REBUILD_CHUNK) {
    if ((await $.clock.now()) > until) return false
    const text = await $.fs.read(path, { offset, length: Math.min(REBUILD_CHUNK, size - offset) })
    const lines = (carry + text).split('\n')
    carry = lines.pop() ?? ''
    if (!lines.every(line => onLine(line, false))) return false
  }
  return carry === '' || onLine(carry, true)
}

// One transcript file: its requests, and what it says of the runs into `seen`.
// Only lines that can matter are parsed. `agentId` names a subagent's file,
// whose first row gives its start and the session that wrote it.
async function readThread(
  $: EngineInterface,
  file: { path: string; size: number; agentId?: string },
  cutAt: number,
  until: number,
  seen: Seen,
): Promise<Thread | undefined> {
  const thread: Thread = { requests: new Map(), marks: [], launched: new Set() }
  const isMain = file.agentId === undefined
  let isFirst = file.agentId !== undefined
  const isRead = await readLines($, file.path, file.size, until, (line, isLast) => {
    const isStart = isFirst
    isFirst = false
    if (line.includes('"type":"user"')) for (const [, id] of line.matchAll(ANSWERED)) if (id) seen.answered.add(id)
    const isRequest = line.includes('"type":"assistant"')
    const isNotice = line.includes('<task-notification>')
    // In the main file, a user row that is no tool result opens a turn: a
    // prompt, a notification, a message from a subagent.
    const isResult = isMain && line.includes('"type":"user"') && line.includes('"type":"tool_result"')
    const isTurn = isMain && line.includes('"type":"user"') && !isResult
    // A result row can hold a whole file: its time is its first timestamp, read
    // without parsing the row (the row's own comes before its tool's output).
    if (isResult) {
      const at = timeOf(RESULT_TIME.exec(line)?.[1])
      const ids = [...line.matchAll(ANSWERED)].flatMap(([, id]) => (id ? [id] : []))
      if (at !== undefined && at < cutAt && !line.includes('"isSidechain":true')) thread.marks.push({ at, kind: 'result', ids })
    }
    // An Agent call's result names the run it launched (`toolUseResult.agentId`,
    // whether it ran in the background or not). A fork that copied the main
    // thread but no run files (`--fork-session`, a rewind in the desktop app)
    // still names its origin's runs there. A quoted key has its quotes escaped,
    // so only rows with a real one are parsed.
    const isLaunch = isResult && line.includes('"toolUseResult":{') && line.includes('"agentId":"')
    if (!isStart && !isRequest && !isNotice && !isTurn && !isLaunch) return true
    const row = parsed(line)
    if (!row) return isLast
    if (isLaunch && row.type === 'user' && row.isSidechain !== true && isRecord(row.toolUseResult)) {
      const at = timeOf(row.timestamp)
      if (at === undefined) return false
      const agentId = textOf(row.toolUseResult.agentId)
      if (at < cutAt && agentId !== undefined && AGENT_ID.test(agentId)) thread.launched.add(agentId)
    }
    if (isTurn && row.type === 'user' && row.isSidechain !== true) {
      const at = timeOf(row.timestamp)
      if (at === undefined) return false
      if (at < cutAt) thread.marks.push({ at, kind: 'open' })
    }
    // An engine's own answer (`<synthetic>`, as after an interruption) marks no work.
    const message = isRecord(row.message) ? row.message : undefined
    if (isMain && isRequest && row.type === 'assistant' && row.isSidechain !== true && row.isApiErrorMessage !== true && message?.model !== '<synthetic>') {
      const at = timeOf(row.timestamp)
      const calls = (Array.isArray(message?.content) ? message.content : []).filter(
        (b): b is Record<string, unknown> => isRecord(b) && b.type === 'tool_use',
      )
      const ids = calls.flatMap(b => (typeof b.id === 'string' && WAIT_TOOLS.some(name => name === b.name) ? [b.id] : []))
      if (at !== undefined && at < cutAt) thread.marks.push({ at, kind: 'answer', isCall: calls.length > 0, ids })
    }
    if (isStart) {
      thread.firstAt = timeOf(row.timestamp)
      thread.originId = textOf(row.sessionId)
      if (thread.firstAt === undefined || (row.agentId !== undefined && row.agentId !== file.agentId)) return false
    }
    if (isNotice) addNotices(row, seen, cutAt)
    return isRequest ? addRequest(row, thread, cutAt, isMain) : true
  })
  return isRead ? thread : undefined
}

// A subagent's meta file; undefined when it is not one.
const metaOf = (v: unknown): Meta | undefined => {
  if (!isRecord(v)) return undefined
  const type = textOf(v.agentType)
  const parentAgentId = textOf(v.parentAgentId)
  if (!type || (v.parentAgentId !== undefined && (parentAgentId === undefined || !AGENT_ID.test(parentAgentId)))) return undefined
  return {
    type,
    description: (textOf(v.description) ?? '').slice(0, TITLE_MAX),
    parentAgentId,
    model: textOf(v.model),
    effort: textOf(v.effort),
    toolUseId: textOf(v.toolUseId),
    isFinished: v.finished === true,
    isStoppedByUser: v.stoppedByUser === true,
  }
}

async function readMeta($: EngineInterface, path: string): Promise<Meta | undefined> {
  return metaOf(parsed(await $.fs.read(path, { length: META_MAX_BYTES })))
}

// How a run ended: its last notification; else its meta; else a result for
// its tool call; else it was cut off with its process.
const endOf = (agentId: string, meta: Meta, ends: ReadonlyMap<string, AgentStatus>, answered: ReadonlySet<string>): AgentStatus =>
  ends.get(agentId) ??
  (meta.isStoppedByUser
    ? 'stopped'
    : meta.isFinished || (meta.toolUseId !== undefined && answered.has(meta.toolUseId))
      ? 'done'
      : 'interrupted')

// A thread's sums, as the live hooks add them, and its last request.
const figuresOf = (thread: Thread): Figures & { last?: Request } => {
  const all = [...thread.requests.values()]
  return {
    tokens: all.reduce((s, r) => s + inputOf(r.usage) + r.usage.output_tokens, 0),
    inputTokens: all.reduce((s, r) => s + inputOf(r.usage), 0),
    outputTokens: all.reduce((s, r) => s + r.usage.output_tokens, 0),
    costUsd: all.reduce((s, r) => s + costOf(r.model, r.usage), 0),
    last: all.reduce<Request | undefined>((l, r) => (l === undefined || r.at >= l.at ? r : l), undefined),
  }
}

// Between two answers of a run, a gap longer than this is time it waited for
// its parent to resume it, not work. Shorter gaps hold tool calls (Bash waits
// up to 10 min) and long model requests. In Claude Code's own files, about 9
// in 10 gaps past 15 min end in a message from the parent or a notification;
// the rest are tool calls that long (a foreground subagent), left out too.
const IDLE_GAP_MS = 15 * 60_000

// A rebuilt run's spans of work: from its first row, cut at every idle gap
// between answers. A later span starts at its first answer, so the request
// that opened it is left out.
const workSpans = (startedAt: number, times: readonly number[]): [number, number][] => {
  const spans: [number, number][] = []
  let start = startedAt
  let end = startedAt
  let hasAnswer = false
  for (const at of [...times].sort((x, y) => x - y)) {
    if (hasAnswer && at - end > IDLE_GAP_MS) {
      spans.push([start, end])
      start = at
    }
    end = Math.max(end, at)
    hasAnswer = true
  }
  spans.push([start, end])
  return capSpans(spans, MAX_SPANS + 1)
}

// The main thread's turns from its file. A span opens at the row that opened
// a turn and ends at its last answer or tool result, so the wait for the next
// message is left out, and a turn with nothing after its opening row too.
// The engine's own answers (`<synthetic>`) are no work. Within a turn it is cut:
// - from an answer whose calls wait on the person or on a subagent until the
//   last of those calls has its result, however many run in parallel;
// - before an answer that comes more than IDLE_GAP_MS after a result, a row
//   that opened a turn or an answer with no tool call: a turn that went on
//   with no row of its own (a fork resumed hours later). A long tool call,
//   from its answer to its result, is never cut.
// A message that comes in mid-turn opens a span there, leaving out the tool
// time before it.
const turnSpans = (marks: readonly TurnMark[]): [number, number][] => {
  const spans: [number, number][] = []
  let start: number | undefined
  let end: number | undefined
  let prev: TurnMark | undefined
  // Calls that wait and have no result yet: the span stays shut until none is left.
  const waiting = new Set<string>()
  const close = (): void => {
    if (start !== undefined && end !== undefined) spans.push([start, end])
    start = undefined
    end = undefined
  }
  for (const mark of [...marks].sort((x, y) => x.at - y.at)) {
    if (mark.kind === 'open') {
      close()
      start = mark.at
      waiting.clear()
    } else if (mark.kind === 'result') {
      const wasWaiting = waiting.size > 0
      for (const id of mark.ids ?? []) waiting.delete(id)
      if (wasWaiting && waiting.size === 0) {
        close()
        start = mark.at
        end = mark.at
      } else if (!wasWaiting && start !== undefined) {
        // A tool's work counts up to its result.
        end = Math.max(end ?? mark.at, mark.at)
      }
    } else if (waiting.size > 0) {
      // Another call of the same answer, written while the wait goes on.
      for (const id of mark.ids ?? []) waiting.add(id)
    } else {
      const isIdle = prev !== undefined && mark.at - prev.at > IDLE_GAP_MS && !(prev.kind === 'answer' && prev.isCall)
      if (start === undefined || isIdle) {
        close()
        start = mark.at
      }
      end = mark.at
      for (const id of mark.ids ?? []) waiting.add(id)
    }
    prev = mark
  }
  close()
  return capSpans(orderedSpans(spans), MAX_MAIN_SPANS)
}

const runOf = (agentId: string, meta: Meta, thread: Thread, status: AgentStatus, startedAt: number): AgentRun => {
  const { last, ...sums } = figuresOf(thread)
  const all = workSpans(startedAt, [...thread.requests.values()].map(r => r.at))
  const [resumedAt, endedAt] = all.pop() ?? [startedAt, startedAt]
  const model = last?.model ?? meta.model ?? ''
  return {
    id: agentId,
    agentId,
    parentAgentId: meta.parentAgentId,
    type: meta.type,
    description: meta.description,
    model,
    effort: last?.effort ?? meta.effort,
    status,
    startedAt,
    ...(all.length ? { resumedAt, spans: all } : {}),
    endedAt,
    contextTokens: last ? inputOf(last.usage) + last.usage.output_tokens : 0,
    contextMax: windowOf(model),
    ...sums,
    steps: thread.requests.size,
    round: 1,
  }
}

// Every file of the session as it stood at `cutAt`; undefined on any surprise.
// A run whose own meta was not copied (a fork made in the desktop app) takes
// the one its first row's session kept. Runs born after the cut are the live
// hooks'; past MAX_RUNS the newest are kept, as in the live list.
async function readHistory($: EngineInterface, id: string, cutAt: number): Promise<History | typeof NO_TRANSCRIPT | undefined> {
  const { transcriptPath: path } = await $.session.info()
  const name = `${id}.jsonl`
  if (!path.endsWith(`/${name}`)) return undefined
  if (!(await $.fs.exists(path))) return NO_TRANSCRIPT
  const size = (await $.fs.stat(path)).size
  if (size === 0) return NO_TRANSCRIPT
  const project = path.slice(0, -name.length - 1)
  const dir = `${project}/${id}/subagents`
  const entries = (await $.fs.exists(dir)) ? await $.fs.list(dir) : []
  const names = new Set(entries.map(e => e.name))
  const files = entries
    .flatMap(e => {
      const agentId = e.kind === 'file' ? AGENT_FILE.exec(e.name)?.[1] : undefined
      return agentId ? [{ agentId, path: `${dir}/${e.name}`, size: e.size, mtimeMs: e.mtimeMs }] : []
    })
    .sort((a, b) => a.mtimeMs - b.mtimeMs)
    .slice(-MAX_RUNS)
  if (files.reduce((sum, f) => sum + f.size, size) > REBUILD_MAX_BYTES) return undefined

  const until = (await $.clock.now()) + REBUILD_MAX_MS
  const seen: Seen = { notices: [], answered: new Set() }
  const mainThread = await readThread($, { path, size }, cutAt, until, seen)
  if (!mainThread) return undefined
  const found: { agentId: string; meta: Meta; thread: Thread; startedAt: number }[] = []
  for (const f of files) {
    const thread = await readThread($, f, cutAt, until, seen)
    if (!thread || thread.firstAt === undefined) return undefined
    if (thread.firstAt >= cutAt) continue
    const origin = thread.originId
    const metaPath = names.has(`agent-${f.agentId}.meta.json`)
      ? `${dir}/agent-${f.agentId}.meta.json`
      : origin !== undefined && origin !== id && SESSION_ID.test(origin)
        ? `${project}/${origin}/subagents/agent-${f.agentId}.meta.json`
        : undefined
    const meta = metaPath === undefined ? undefined : await readMeta($, metaPath)
    if (!meta) return undefined
    found.push({ agentId: f.agentId, meta, thread, startedAt: thread.firstAt })
  }

  // A nested run's notification sits in its parent's file: ends are known
  // once every file is read. The last one before the cut wins.
  const ends = new Map([...seen.notices].sort((a, b) => a.at - b.at).map(n => [n.agentId, n.status]))
  const ordered = found
    .map(f => runOf(f.agentId, f.meta, f.thread, endOf(f.agentId, f.meta, ends, seen.answered), f.startedAt))
    .sort((a, b) => a.startedAt - b.startedAt)
  const runs = ordered.map((a, i) => ({
    ...a,
    round: 1 + ordered.slice(0, i).filter(b => a.description !== '' && norm(b.description) === norm(a.description)).length,
  }))
  const { last, ...sums } = figuresOf(mainThread)
  const spans = turnSpans(mainThread.marks)
  const missing = [...mainThread.launched].filter(agentId => !names.has(`agent-${agentId}.jsonl`))
  return { main: { ...sums, model: last?.model, requests: mainThread.requests.size, spans }, runs, missing, until }
}

// A run's ids: its own, and the agent id the engine gave it.
const idsOf = (a: AgentRun): string[] => (a.agentId ? [a.id, a.agentId] : [a.id])

// Runs a fork's main thread launched before the fork whose files were not
// copied (`--fork-session`, a rewind in the desktop app): the origin's
// snapshot, when the panel saved one, still holds them with their figures,
// and the runs they started. The main thread's figures leave subagents'
// requests out, so nothing counts twice. Other sessions' snapshots are only
// read, straight from the store: `readable` stays this process's own, so a
// borrow never opens or closes another session's writes. An absent or damaged
// snapshot is skipped. A refused call or the rebuild's time running out
// throws or answers undefined, so the rebuild lands whole or not at all and a
// marked session tries again. `keys()` lists the oldest first and the origin
// is most often among the newest: the newest SNAP_MAX_COUNT, newest first,
// stopping once every run is found.
async function borrowedRuns($: EngineInterface, id: string, missing: readonly string[], until: number): Promise<AgentRun[] | undefined> {
  const wanted = new Set(missing)
  const found: AgentRun[] = []
  // Ids taken, and the agent ids a nested run can name as its parent.
  const taken = new Set<string>()
  const parents = new Set<string>()
  const keys = (await $.store.keys())
    .filter(k => k.startsWith(SNAP_PREFIX) && k !== SNAP_PREFIX + id)
    .slice(-SNAP_MAX_COUNT)
    .reverse()
  for (const key of keys) {
    if (wanted.size === 0) break
    if ((await $.clock.now()) > until) return undefined
    const snap = snapshotOf(await $.store.get(key))
    if (!snap) continue
    // The runs asked for, then every run they started, at any depth.
    let isMore = true
    while (isMore) {
      isMore = false
      for (const a of snap.agents) {
        if (taken.has(a.id) || (a.agentId !== undefined && parents.has(a.agentId))) continue
        const named = [a.agentId, a.id].find(x => x !== undefined && wanted.has(x))
        const isNested = a.parentAgentId !== undefined && parents.has(a.parentAgentId)
        if (named === undefined && !isNested) continue
        if (named !== undefined) wanted.delete(named)
        taken.add(a.id)
        if (a.agentId !== undefined) parents.add(a.agentId)
        found.push(restoredRun(a, snap.savedAt))
        isMore = true
      }
    }
  }
  return found
}

// Rebuilds the session and puts it in place of what came from outside
// (`base`: the engine's total, or a snapshot still marked restored), keeping
// what the live hooks added since. Runs first: a snapshot written between
// the two writes keeps the runs and its mark, and the next resume completes
// it without doubles. A rebuild that does not check out is tried again at
// the next resume, as long as the mark stays. Runs a fork did not copy come
// from its origin's snapshot (borrowedRuns).
async function rebuildSession($: EngineInterface, id: string, base: Figures, cutAt: number): Promise<void> {
  await storedRead
  const history = await readHistory($, id, cutAt)
  if (history === NO_TRANSCRIPT) {
    waiting = { id, base, cutAt }
    return
  }
  if (!history || (history.main.requests === 0 && history.runs.length === 0)) return
  // An estimate with no request behind it: a file the rebuild cannot read.
  if (base.costUsd > 0 && history.main.requests === 0) return
  const listed = new Set([...(await read($, agents)), ...history.runs].flatMap(idsOf))
  const missing = history.missing.filter(agentId => !listed.has(agentId))
  const lent = missing.length > 0 ? await borrowedRuns($, id, missing, history.until) : []
  // A refused read of the store or no time left: nothing changes, as for the files.
  if (!lent) return
  // A nested run borrowed may have a file of its own here: the file wins.
  const fromFiles = new Set(history.runs.flatMap(idsOf))
  const borrowed = lent.filter(a => !idsOf(a).some(x => fromFiles.has(x)))
  if ((await read($, main)).sessionId !== id || rebuilt.has(id)) return
  rebuilt.add(id)
  await update($, agents, list => {
    const have = new Set(list.flatMap(idsOf))
    const runs = [...history.runs, ...borrowed].filter(a => !idsOf(a).some(x => have.has(x)))
    return [...runs.sort((a, b) => a.startedAt - b.startedAt), ...list].slice(-MAX_RUNS)
  })
  const more = (is: number, was: number): number => Math.max(0, is - was)
  await update($, main, prev =>
    prev.sessionId !== id
      ? prev
      : {
          ...prev,
          model: prev.model ?? history.main.model,
          tokens: history.main.tokens + more(prev.tokens, base.tokens),
          inputTokens: history.main.inputTokens + more(prev.inputTokens, base.inputTokens),
          outputTokens: history.main.outputTokens + more(prev.outputTokens, base.outputTokens),
          costUsd: history.main.costUsd + more(prev.costUsd, base.costUsd),
          isCostRestored: undefined,
          // The rebuilt turns, then the ones the live hooks saw after the cut.
          spans: joinSpans(history.main.spans, afterCut(prev.spans, cutAt)),
          isTurnsRebuilt: true,
        },
  )
  markDirty()
}

// The main thread's turns of a session whose panel never read them back
// (saved or loaded before 0.9.8), from its main transcript file alone. They
// take the place of every span before `cutAt`, kept or not; the ones after it
// stay. The figures stay as they were. On any surprise nothing changes and the
// mark stays off, so the next resume or reload tries again; once per session
// and module copy.
const turnsRebuilt = new Set<string>()
async function rebuildTurns($: EngineInterface, id: string, cutAt: number): Promise<void> {
  if (turnsRebuilt.has(id)) return
  turnsRebuilt.add(id)
  const { transcriptPath: path } = await $.session.info()
  if (!path.endsWith(`/${id}.jsonl`) || !(await $.fs.exists(path))) return
  const size = (await $.fs.stat(path)).size
  if (size === 0 || size > REBUILD_MAX_BYTES) return
  const until = (await $.clock.now()) + REBUILD_MAX_MS
  const thread = await readThread($, { path, size }, cutAt, until, { notices: [], answered: new Set() })
  if (!thread) return
  const spans = turnSpans(thread.marks)
  await update($, main, prev =>
    prev.sessionId !== id ? prev : { ...prev, spans: joinSpans(spans, afterCut(prev.spans, cutAt)) ?? [], isTurnsRebuilt: true },
  )
  markDirty()
}

// What a run stopped from the panel answers to the agent that spawned it.
const STOP_ANSWER = 'Stopped by the person from the Mission Control panel before finishing.'

const isStopRequested = async ($: EngineInterface, agentId: string): Promise<boolean> =>
  (await read($, agents)).some(a => a.agentId === agentId && a.isStopRequested === true)

// A run's stop Button is keyed STOP_KEY + the run's id, its fold arrow FOLD_KEY + the id,
// and the Box that holds either SLOT_KEY + the id.
const STOP_KEY = 'stop-'
const FOLD_KEY = 'fold-'
const SLOT_KEY = 'slot-'

// Marks a running run to stop; a run that already ended is left alone.
const requestStop = async ($: EngineInterface, id: string): Promise<void> => {
  await update($, agents, rows => rows.map(x => (x.id === id && x.status === 'running' ? { ...x, isStopRequested: true } : x)))
  markDirty()
}

// Unfolds a finished run, or folds it back.
const toggleRun = async ($: EngineInterface, id: string): Promise<void> => {
  await update($, panel, prev => {
    const open = prev.expanded ?? []
    return { ...prev, expanded: open.includes(id) ? open.filter(x => x !== id) : [...open, id].slice(-200) }
  })
  markDirty()
}

// The desktop's row Buttons, kept from one drawing to the next. The host
// gives a Button a new handle for every new element, and drops the old handle
// as soon as the next drawing is made. The page sends a click with the handle
// it drew, so a click that lands after a redraw names a handle the host no
// longer holds: the engine drops it before any `ui.press` hook runs. While
// runs work the pane redraws several times a second, so most clicks on the
// stop were lost. The same element, drawn again, keeps its handle.
// Keyed by the Button's key; a new label (the fold arrow's ▸ / ▾) makes a new one.
const keptButtons = new Map<string, { label: string; element: RenderElement }>()

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    // Prices load beside the rest; until they do, the built-in PRICES count.
    void loadPrices($).catch(() => undefined)
    // The session's snapshot comes back before anything adds to its figures;
    // old snapshots go beside the rest.
    await ensureSession($).catch(() => undefined)
    void evict($).catch(() => undefined)
    await refreshEnv($).catch(() => undefined)
    const usage = await $.session.usage()
    // The model before the first response; each request names it from then on.
    const model = await $.session.model()
    await update($, main, prev => ({ ...measured(prev, usage), model }))
    await $.tool.register({
      name: 'step',
      description:
        'For subagents: report progress on your own task to the Mission Control panel. ' +
        'Right after reading the brief, call it with `total` (your plan in 3-8 steps) and `done: 0`; ' +
        'call it again as each step finishes. Cheap and silent: it only draws a bar.',
      inputSchema: {
        type: 'object',
        properties: {
          done: { type: 'integer', minimum: 0, description: 'Steps finished so far.' },
          total: { type: 'integer', minimum: 1, description: 'Steps planned; may change if the plan changes.' },
          note: { type: 'string', description: 'The step in progress, a few words.' },
        },
        required: ['done'],
      },
    })
    await $.command.register({
      name: 'mission-control',
      description: 'Show or hide Mission Control: the session and its subagents, with model, context, cost and time',
    })

    // Ticks the running agents' clocks and the main thread's turn in progress;
    // quiet when nothing works. Every few
    // ticks it writes the snapshot if something changed, and it checks a
    // session that started with no `session.start` (after a `/clear`).
    $.clock.every(1000, () => {
      void (async () => {
        await ensureSession($).catch(() => undefined)
        ticks = (ticks + 1) % SNAP_EVERY_TICKS
        if (ticks === 0) await persist($).catch(() => undefined)
        const list = await read($, agents)
        if (!list.some(a => a.status === 'running') && (await read($, main)).turnAt === undefined) return
        // Time moves while something works: a write now and then keeps the open spans saved.
        clockTicks = (clockTicks + 1) % CLOCK_WRITE_TICKS
        if (clockTicks === 0) markDirty()
        const at = await $.clock.now()
        await update($, now, () => at)
      })()
    })

    // Open the agents panel by default on every session, right away.
    const isOpen = (await $.ui.panes()).some(p => p.id === PANE)
    if (!isOpen) void $.ui.open({ id: PANE, title: S.pane })
    return started
  })

  on('command.run', { command: 'mission-control' }, async $ => {
    const isOpen = await togglePane($)
    return { text: isOpen ? S.opened : S.closed }
  })

  // A press on a run's stop or fold arrow, taken here by its key: a kept
  // Button's own handler holds the `$` of the drawing that first made it.
  on('ui.press', { plugin: 'mission-control' }, async ($, e, next) => {
    if (e.element.startsWith(STOP_KEY)) await requestStop($, e.element.slice(STOP_KEY.length))
    else if (e.element.startsWith(FOLD_KEY)) await toggleRun($, e.element.slice(FOLD_KEY.length))
    else return next(e)
    return { element: e.element }
  })

  // A stopped run's tool calls are refused while its last model request ends.
  on('tool.call', async ($, e, next) => {
    if (e.agentId && (await isStopRequested($, e.agentId))) return { deny: STOP_ANSWER }
    return next(e)
  })

  // A worker's own progress: the call runs in the worker's loop, so agentId names it.
  on('tool.call', { tool: STEP_TOOL }, async ($, e) => {
    const input = e as unknown as { done?: number; total?: number; note?: string }
    const agentId = e.agentId
    if (!agentId) return { result: 'ignored: only subagents report steps' }
    await update($, agents, list =>
      list.map(a => {
        if (a.agentId !== agentId) return a
        const total = Math.max(0, Math.round(input.total ?? a.stepTotal ?? 0))
        const done = Math.max(0, Math.round(input.done ?? a.stepDone ?? 0))
        return { ...a, stepTotal: total, stepDone: total ? Math.min(total, done) : done, stepNote: input.note?.trim() || undefined }
      }),
    )
    markDirty()
    return { result: 'ok' }
  })

  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    if (started.deny !== undefined) return started

    const at = await $.clock.now()
    await update($, agents, list => {
      const round = 1 + list.filter(a => norm(a.description) === norm(e.description) && e.description).length
      const run: AgentRun = {
        id: started.agentId ?? e.tool_use_id,
        agentId: started.agentId,
        parentAgentId: e.parentAgentId,
        type: e.subagentType,
        description: e.description,
        model: started.model,
        status: 'running',
        startedAt: at,
        contextTokens: 0,
        contextMax: windowOf(started.model),
        tokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        steps: 0,
        round,
      }
      return [...list.filter(a => a.id !== run.id), run].slice(-200)
    })
    markDirty()
    await update($, now, () => at)
    return started
  })

  // A main-thread turn starts: its time runs until its `turn.complete`. The
  // waits between turns, for the person or for a notification, are left out.
  on('turn.start', async ($, e, next) => {
    const started = await next(e)
    if (e.agentId !== undefined) return started
    const at = await $.clock.now()
    await ensureSession($).catch(() => undefined)
    if (endedTurns.has(e.turnId)) return started
    await update($, main, prev => openTurn(prev, e.turnId, at))
    markDirty()
    await update($, now, prev => Math.max(prev, at))
    return started
  })

  // A main-thread call that waits on the person or on a subagent pauses the turn.
  for (const tool of WAIT_TOOLS) {
    on('tool.call', { tool }, async ($, e, next) => {
      const turnId = e.agentId === undefined ? (await read($, main)).turnId : undefined
      if (turnId === undefined) return next(e)
      const pausedAt = await $.clock.now()
      await update($, main, prev => pauseTurn(prev, turnId, pausedAt))
      markDirty()
      try {
        return await next(e)
      } finally {
        const at = await $.clock.now()
        await update($, main, prev => resumeTurn(prev, turnId, at))
        markDirty()
      }
    })
  }

  // Each model request: a subagent's live context, tokens and cost, or the
  // main thread's model, tokens and cost.
  on('turn.step', async function* ($, e, next) {
    // A run stopped from the panel asks for nothing more: its turn ends here,
    // and the agent that spawned it reads STOP_ANSWER as its answer.
    if (e.agentId && (await isStopRequested($, e.agentId))) {
      return { turnId: e.turnId, index: e.index, answer: STOP_ANSWER, toolUses: [], stopReason: 'end_turn', usage: null }
    }
    // Before the request, so the engine's cost total holds none of it yet.
    await ensureSession($).catch(() => undefined)
    // A run that had ended works again from the moment its request goes out,
    // even if the request fails or brings no usage.
    const resumedId = e.agentId
    if (resumedId && (await read($, agents)).some(a => a.agentId === resumedId && a.status !== 'running')) {
      const askedAt = await $.clock.now()
      await update($, agents, list => list.map(a => (a.agentId === resumedId && a.status !== 'running' ? resumedRun(a, askedAt) : a)))
      markDirty()
    }
    const result = yield* next(e)
    const agentId = e.agentId
    const usage = result.usage
    if (!usage) return result

    const model = usage.model || e.model
    if (!agentId) {
      await update($, main, prev => ({
        ...prev,
        model,
        effort: typeof e.effort === 'string' ? e.effort : prev.effort,
        tokens: prev.tokens + inputOf(usage) + (usage.output_tokens || 0),
        inputTokens: prev.inputTokens + inputOf(usage),
        outputTokens: prev.outputTokens + (usage.output_tokens || 0),
        costUsd: prev.costUsd + costOf(model, usage),
      }))
      markDirty()
      return result
    }
    await update($, agents, list =>
      list.map(a =>
        a.agentId !== agentId
          ? a
          : {
              ...a,
              model,
              effort: typeof e.effort === 'string' ? e.effort : a.effort,
              status: 'running' as const,
              endedAt: undefined,
              contextTokens:
                (usage.input_tokens || 0) +
                (usage.cache_read_input_tokens || 0) +
                (usage.cache_creation_input_tokens || 0) +
                (usage.output_tokens || 0),
              contextMax: windowOf(model),
              tokens: a.tokens + inputOf(usage) + (usage.output_tokens || 0),
              // The same sum split into sent and generated.
              inputTokens: (a.inputTokens ?? 0) + inputOf(usage),
              outputTokens: (a.outputTokens ?? 0) + (usage.output_tokens || 0),
              costUsd: a.costUsd + costOf(model, usage),
              steps: a.steps + 1,
            },
      ),
    )
    markDirty()
    return result
  })

  // The main thread's context and the account's limits, pushed after each main-thread turn.
  on('session.measure', async ($, e, next) => {
    const result = await next(e)
    if (e.changed.includes('context') || e.changed.includes('rateLimits')) await update($, main, prev => measured(prev, e))
    return result
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const result = await next(e)
    await refreshEnv($).catch(() => undefined)
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const agentId = e.agentId
    if (!agentId) {
      const at = await $.clock.now()
      endedTurns.add(e.turnId)
      if (endedTurns.size > ENDED_TURNS_MAX) endedTurns.delete(endedTurns.values().next().value ?? '')
      await update($, main, prev => closeTurn(prev, e.turnId, at, e.durationMs))
      markDirty()
      await update($, now, prev => Math.max(prev, at))
      await refreshEnv($).catch(() => undefined)
    }
    // The transcript a rebuild did not find at the start exists by now.
    const retry = waiting
    if (!agentId && retry) {
      waiting = undefined
      if ((await $.session.id().catch(() => undefined)) === retry.id) void rebuildSession($, retry.id, retry.base, retry.cutAt).catch(() => undefined)
    }
    if (agentId) {
      const at = await $.clock.now()
      await update($, agents, list =>
        list.map(was => {
          if (was.agentId !== agentId) return was
          // A resumed turn whose steps went unseen opens its span from the turn's length.
          const a = was.status === 'running' ? was : resumedRun(was, at - Math.max(0, e.durationMs || 0))
          // A run whose steps went unseen still gets the turn's own sum.
          const fallback = a.steps === 0 && e.usage
          return {
            ...a,
            status: a.isStopRequested ? ('stopped' as const) : e.reason === 'answer' ? ('done' as const) : ('failed' as const),
            // The stop ends with the turn: a run its parent resumes later works again.
            isStopRequested: undefined,
            endedAt: at,
            ...(fallback && e.usage
              ? {
                  model: e.usage.model || a.model,
                  tokens: inputOf(e.usage) + e.usage.output_tokens,
                  inputTokens: inputOf(e.usage),
                  outputTokens: e.usage.output_tokens,
                  costUsd: costOf(e.usage.model || a.model, e.usage),
                }
              : {}),
          }
        }),
      )
      markDirty()
      await update($, now, () => at)
    }
    // A turn's end is a good moment to keep what it added.
    await persist($).catch(() => undefined)
    return next(e)
  })

  // The ending session's figures are written under its own id before the
  // process ends or goes on under another (`/clear`, a resume). One write, and
  // only with time left: the whole chain shares one short bound.
  on('session.end', async ($, e, next) => {
    if (next.budget.remainingMs >= SNAP_END_MIN_MS) await persist($, e.sessionId).catch(() => undefined)
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui = $.ui.resolve(e)
    const { Box, Text, Button } = ui
    const list = await read($, agents)
    const p: Panel = await read($, panel)
    const where: Env = await read($, env)
    const m: Main = await read($, main)
    const at = Math.max(await read($, now), ...list.map(spanStart), m.turnAt ?? 0, 0)

    // Families, newest first; a family stays together under Running
    // while any of its runs works, then moves to Finished as a whole.
    const families = familiesOf(list).reverse()
    const runningFams = families.filter(fm => fm.isRunning)
    const finishedFams = families.filter(fm => !fm.isRunning)
    const runningRows = runningFams.flatMap(fm => fm.rows)
    const finishedRows = finishedFams.flatMap(fm => fm.rows)
    const runningCount = list.filter(a => a.status === 'running').length
    const t = totals(list, at)

    const toggleCompact = (
      <Button
        key="compact"
        label={p.isCompact ? S.expand : S.collapse}
        plain
        onPress={() => update($, panel, prev => ({ ...prev, isCompact: !prev.isCompact }))}
      />
    )
    const toggleDone = (
      <Button
        key="done"
        label={`${p.isDoneCollapsed ? '▸' : '▾'} ${S.finished} · ${finishedRows.length}`}
        plain
        onPress={() => update($, panel, prev => ({ ...prev, isDoneCollapsed: !prev.isDoneCollapsed }))}
      />
    )
    const isEmpty = list.length === 0

    if (e.surface === 'desktop' && 'Svg' in ui) {
      const { Svg } = ui
      // Drawn a little wider than the pane, then fitted to it: with no width
      // given, the app shrinks the markup to the slot, so every section ends at
      // the same right edge, and the side padding stays equal on both sides.
      const cols = Math.max(24, e.props.bodyColumns || 40)
      const pad = sidePadding(cols)
      const paneW = Math.max(240, Math.min(1400, Math.round((cols - 2 * pad) * PX_PER_COLUMN)))
      // Every drawing is laid out W wide and boxed `scale` times larger, at paneW.
      const scale = drawScale(paneW)
      const W = Math.round(paneW / scale)
      const fit = (source: string): string => scaled(source, scale)
      const note = (key: string, text: string) => <Svg key={key} source={fit(noteSvg(W, text))} alt={text} />

      // The desktop panel never collapses: no Collapse button, and
      // Finished always shows. A run still working or finished has a Button in
      // the slot right of its drawing: the stop, or the fold arrow; the others
      // draw their status mark there.
      // The row Buttons this drawing holds, kept for the next one (keptButtons).
      const drawnKeys = new Set<string>()
      const kept = (key: string, label: string, onPress: () => void): RenderElement => {
        drawnKeys.add(key)
        const prev = keptButtons.get(key)
        if (prev?.label === label) return prev.element
        const element = <Button key={key} label={label} plain dimColor hover={SLOT_HOVER} onPress={onPress} />
        keptButtons.set(key, { label, element })
        return element
      }
      // The slot's keyed Box: the stop and the fold arrow sit at the same place,
      // over the blank slot at the row's right edge, centred on the row's height.
      // Over the drawing, not beside it, so every row's drawing is W wide and
      // shrinks alike: the columns stay lined up with no pixel width guessed.
      const slot = (id: string, button: RenderElement, hover?: { backgroundColor: string }) => (
        <Box position="absolute" top={0} bottom={0} right={0} flexDirection="column" justifyContent="center">
          <Box key={`${SLOT_KEY}${id}`} hover={hover}>
            {button}
          </Box>
        </Box>
      )
      // One press of the stop stops the run. A run already stopping keeps the
      // same Button, so the square does not move; it no longer lights, and a
      // second press changes nothing.
      // The `ui.press` hook takes the press first; this handler is the fallback.
      const stopSlot = (a: AgentRun) =>
        slot(a.id, kept(`${STOP_KEY}${a.id}`, '■', () => void requestStop($, a.id)), a.isStopRequested ? undefined : { backgroundColor: STOP_HOVER })
      const agentRow = (r: TreeRow) => {
        const isFold = isFolded(r.a, p)
        const art = <Svg source={fit(agentSvg(W, r, at, bodyIndexOf(list, r.a), isFold))} alt={altOf(r, stateOf(r.a))} />
        return (
          <Box key={r.a.id} flexDirection="column" hover={isFoldable(r.a) ? { backgroundColor: ROW_HOVER } : undefined}>
            {art}
            {/* A run that ended well folds itself; its arrow unfolds it. An SVG
                takes no press, so the arrow is a one-glyph Button over the row's slot. */}
            {isFoldable(r.a) && slot(r.a.id, kept(`${FOLD_KEY}${r.a.id}`, isFold ? '▸' : '▾', () => void toggleRun($, r.a.id)))}
            {r.a.status === 'running' && stopSlot(r.a)}
          </Box>
        )
      }
      const runningEls = runningRows.map(agentRow)
      const finishedEls = finishedRows.map(agentRow)
      // Buttons no longer drawn are let go.
      for (const key of keptButtons.keys()) if (!drawnKeys.has(key)) keptButtons.delete(key)
      // Sections PANE_GAP rows apart. Inside a section nothing comes between:
      // the header's drawing ends with the gap above the usage card, and each
      // list's rows stack right under its title.
      return (
        <Box flexDirection="column" gap={PANE_GAP} paddingX={pad} paddingTop={PANE_TOP}>
          <Box key="head" flexDirection="column">
            <Svg
              source={fit(headerSvg(W, where, m))}
              alt={[`${S.repo}: ${where.folder}`, where.path, where.branch, `${S.mainThread}: ${mainModel(m)}`, ...mainSummary(m)].filter(Boolean).join(', ')}
            />
            <Svg source={fit(usageSvg(W, m, t, list, at))} alt={usageAlt(m, t, list, at)} />
          </Box>
          {isEmpty && note('empty', S.empty)}
          {runningRows.length > 0 && (
            <Box key="running" flexDirection="column">
              {note('h-run-text', `${S.running} · ${runningCount}`)}
              {runningEls}
            </Box>
          )}
          {finishedRows.length > 0 && (
            <Box key="finished" flexDirection="column">
              {note('h-done-text', `${S.finished} · ${finishedRows.length}`)}
              {finishedEls}
            </Box>
          )}
        </Box>
      )
    }

    // Terminal: the same content in text rows.
    const cols = Math.max(24, e.props.bodyColumns || 40)
    const barW = Math.max(6, Math.min(20, cols - 34))
    const row = (r: TreeRow) => {
      const { a } = r
      // Tree prefix: ancestors' rails, then this run's elbow; the rows below it carry on its rail.
      const d = Math.min(r.depth, MAX_DEPTH)
      const rails = Array.from({ length: Math.max(0, d - 1) }, (_, i) => (r.rails[i + 1] ? '│ ' : '  ')).join('')
      const lead = d > 0 ? rails + (r.isLast ? '└ ' : '├ ') : ''
      const cont = d > 0 ? rails + (r.isLast ? '  ' : '│ ') : ''
      const color = bodyOf(list, a)
      const ctx = ctxOf(a)
      const progress = progressOf(a)
      const model = a.effort ? `${modelName(a.model)} · ${a.effort}` : modelName(a.model)
      const steps = a.stepTotal ? `${a.stepDone ?? 0}/${a.stepTotal} · ` : ''
      return (
        <Box key={a.id} flexDirection="column" marginBottom={r.isGroupEnd ? 1 : 0}>
          <Box flexDirection="row" gap={1}>
            {lead ? <Text dimColor>{lead.trimEnd()}</Text> : null}
            <Text color={color}>{d > 0 ? '▪' : '▣'}</Text>
            <Text bold wrap="truncate-end">
              {a.description || a.type}
            </Text>
            <Text color={a.status === 'failed' ? 'red' : a.status === 'done' ? 'green' : a.status === 'stopped' || a.status === 'interrupted' ? 'gray' : color}>{STATUS_GLYPH[a.status]}</Text>
          </Box>
          <Text dimColor wrap="truncate-end">
            {cont}
            {'  '}
            {a.type} · {model}
            {a.round > 1 ? ` · ${S.round} ${a.round}` : ''}
            {r.kids > 0 ? ` · ↳ ${r.kids} ${S.sub}` : ''}
          </Text>
          <Text wrap="truncate-end">
            <Text dimColor>{cont}</Text>
            {'  '}
            {progress === null ? <Text dimColor>{ctxBar(ctx, barW)}</Text> : <Text color={color}>{ctxBar(progress * 100, barW)}</Text>}
            <Text dimColor>
              {' '}
              {steps}ctx {ctx}% · {fmtTokens(a.contextTokens)} · {fmtTokens(a.tokens)} in {a.inputTokens === undefined ? '—' : fmtTokens(a.inputTokens)}{' '}
              out {a.outputTokens === undefined ? '—' : fmtTokens(a.outputTokens)} · {fmtCost(a.costUsd)} {fmtTime(elapsed(a, at))}
            </Text>
          </Text>
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        <Text dimColor>
          {S.mainThread}
          {hasMainTime(m) ? ` · ${fmtTime(mainTime(m, at))}` : ''}
        </Text>
        <Text wrap="truncate-end">{mainModel(m)}</Text>
        <Text dimColor wrap="truncate-end">
          {mainSummary(m).join(' · ')}
        </Text>
        <Box flexDirection="row" justifyContent="space-between" marginTop={1}>
          {/* Before any subagent the main thread's figures above are the session's. */}
          <Text dimColor wrap="truncate-end">
            {hasSubagents(list) ? `${S.subagents} · ${fmtCost(t.cost)} · ${fmtTokens(t.tokens)} ${S.tokensWord} · ${fmtTime(t.time)}` : ''}
          </Text>
          {toggleCompact}
        </Box>
        {hasSubagents(list) && (
          <Text bold wrap="truncate-end">
            {S.total} · {sessionTotal(m, t).cost} · {fmtTokens(sessionTotal(m, t).tokens)} {S.tokensWord}
            {hasMainTime(m) ? ` · ${fmtTime(sessionTime(m, list, at))}` : ''}
          </Text>
        )}
        {p.isCompact ? (
          <Text wrap="truncate-end">
            {[...runningRows, ...finishedRows].map(({ a }) => (
              <Text key={a.id} color={bodyOf(list, a)}>
                {STATUS_GLYPH[a.status]}{' '}
              </Text>
            ))}
          </Text>
        ) : (
          <Box flexDirection="column" marginTop={1}>
            {isEmpty && <Text dimColor>{S.empty}</Text>}
            {runningRows.length > 0 && <Text dimColor>{S.running} · {runningCount}</Text>}
            {runningRows.map(row)}
            {finishedRows.length > 0 && toggleDone}
            {!p.isDoneCollapsed && finishedRows.map(row)}
          </Box>
        )}
      </Box>
    )
  })
}
