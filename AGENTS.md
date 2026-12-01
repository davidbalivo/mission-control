# mission-control

## Version

`MAJOR.MINOR.PATCH` ([Semantic Versioning](https://semver.org)), same value in both files:

- `.claude-plugin/marketplace.json`
- `plugins/mission-control/.claude-plugin/plugin.json`

Bumps:

- One bump per published change: without it, no update for installed copies.
- Default: PATCH only (`0.6.1` → `0.6.2`).
- MINOR or MAJOR (`0.7.0`, `1.0.0`): never an own decision. If the changes seem to need one, ask first, with the reason: "I think this needs a MINOR bump because …, but it's your call. Otherwise, PATCH." No clear yes: PATCH.

## Prices

- Source: `https://platform.claude.com/docs/en/about-claude/pricing.md`, table "Model pricing".
- Order: this session's fetch → last valid fetch in `$.store` → `PRICES` in `plugins/mission-control/hooks/register.tsx`.
- Fetch: at session start, never blocking the panel. Fixed URL, GET, no `auth`, no user data.
- Validation: size limit, at most 200 table rows, text content type, table found, opus, sonnet and haiku present, Haiku 5.5 with its long-prompt tier, no model twice, values in range and in order (cache read < input < output, cache write ≥ input). Any failure: whole fetch discarded, never mixed with `PRICES`.
- Stored table: same checks on read. Older than `PRICES_CHECKED_AT`: ignored. Unreadable store: fetch still tried.
- Model missing from the fetched table: its `PRICES` match.
- 1-hour cache writes: `ephemeral_1h_input_tokens` at `CACHE_1H_FACTOR` (2) × input, as the page's "Cache write" table says; the rest of `cache_creation_input_tokens` at the 5-minute price. More hour-long writes than writes: clamped, never refused.
- Fetched text: numbers only past the parser. Never to the model, never into the SVG.
- `PRICES`: refresh on a new model or a price change, with the check date in its comment, in `PRICES_CHECKED_AT` and in the README.
- Tests: `tests/prices.test.ts`, each source and the main discard reasons.

## Snapshots across resumes

- Why: `$.state` lives as long as the session in its process. A resume runs in a new process and starts empty, and the loaded history raises no `turn.step` or `agent.spawn` again.
- Key: `session:<id>` in `$.store`, one per session, no shared index (several processes write the store at once). Shape `{ v, savedAt, agents, main, expanded }`, `v` = `SNAP_VERSION`.
- Write: only when something changed (`markDirty` after every write to `agents`, `main` or `expanded`; `isDirty` starts true for hot reloads), every `SNAP_EVERY_TICKS` ticks of the clock, at each `turn.complete` and in `session.end` with `e.sessionId` while `next.budget` has `SNAP_END_MIN_MS` left. `isDirty` is cleared before the reads. An empty session writes nothing. A write never goes under an id other than `main.sessionId`.
- Restore: `ensureSession`, keyed by `$.session.id()`, so a new id is always checked anew. Called at `session.start`, at each tick (`/clear`, `/resume` and `/branch` in the process raise no `session.start` and reset `$.state`), before each model request and before each write. Atoms whose `main.sessionId` already matches are left alone (hot reload), but for the main thread's turns when they have none (see Time). Runs left `running` become `interrupted`; `isStopRequested` is never restored.
- Read checks: whole snapshot or nothing, as for prices. Each module copy reads a session's key before its first write; a read that fails blocks writes for that id.
- No snapshot and engine cost > 0 (fork, older session): `main.costUsd` = `$.session.usage().cost.usd`, `isCostRestored`, drawn with `~` until the rebuild below replaces it.
- Eviction: at session start and after a failed write, oldest first, past `SNAP_MAX_COUNT`, `SNAP_MAX_BYTES` or `cleanupPeriodDays`. Never in `session.end`.
- No `classic.SessionStart` hook: on Team and Enterprise plans the built-in guard `cc-plugin-sec-default` skips it for user-installed plugins and Claude Code shows a notice in every session. The next tick restores the session within a second.
- Known limit: the same session open in two processes. Both restore one snapshot and the last write wins.
- Tests: `tests/resume.test.ts`. The in-process session switch fakes `$.state` (`heldState`) to reset it as the engine does.

## Time

- Run: sum of its spans of work. `spans` = earlier spans, `[resumedAt ?? startedAt, endedAt ?? now]` = the last one.
- Live: a run not `running` that sends a request (`turn.step`, before the request) closes its last span and opens one there (`resumedAt`). A `turn.complete` for a run not `running` (no step seen) opens it at `durationMs` before the end. Any wait between turns is cut, however short.
- Rebuild: spans cut only where two answers are more than `IDLE_GAP_MS` (15 min) apart, so shorter waits count. A later span starts at its first answer. A foreground tool call that long is cut out too. No cut between the first row and the first answer. Row markers (`origin.kind`, `stop_reason`) were checked and are not reliable enough: messages reach a run mid-turn and many answers carry no `stop_reason`.
- At most `MAX_SPANS` earlier spans, plus the last: past it the two with the shortest gap merge, gap included.
- Subagent total: union of every run's spans, never the sum.
- Main thread live: `main.spans`, one span per stretch of work. `turn.start` opens one (`turnId`, `turnAt`); `turn.complete` of that id closes it. A start with another turn still open drops the open one, never stretches it. A start heard after its own end (`endedTurns`) opens nothing. A `turn.complete` with no start heard takes `durationMs` back, never into the span before.
- Pauses: a main-thread `tool.call` of `WAIT_TOOLS` (`AskUserQuestion`, `ExitPlanMode`, `Agent`, `Task`) closes the span before `next(e)` and reopens it when the call returns; calls in parallel keep it shut until the last returns (`waits`). The person's answer and a foreground subagent's run are waits for the main thread; the subagent's time counts in its row and the total. A hook's budget does not run while `next(e)` is in flight, so a long wait is safe.
- Writes: a turn open at a write is saved up to then; a process that ends mid-turn ends it at its last write. While anything works the clock marks the snapshot dirty every `CLOCK_WRITE_TICKS` (30) ticks.
- Main thread rebuilt (`turnSpans`): a span opens at each user row of the main file that is no tool result (prompt, notification, subagent message) and ends at the turn's last answer or tool result. `<synthetic>` answers (the engine's, after an interruption) are no work. Cut from an answer calling a `WAIT_TOOLS` tool until every such call has its result (by `tool_use_id`), and before an answer more than `IDLE_GAP_MS` after a result, an opening row or an answer with no tool call (a turn that went on with no row, a fork resumed hours later). A long tool call is never cut. A message mid-turn cuts the tool time before it. A result row's time is its first `timestamp` (`RESULT_TIME`), read without parsing the row.
- Turns read back: `main.isTurnsRebuilt`, saved, is set once the main thread's turns came from the transcript (`rebuildSession` or `rebuildTurns`). A snapshot without it, or a hot reload that finds the atoms without it (a copy before 0.9.8 ran), reads them back with `rebuildTurns`: the main file alone, never the subagents'. They replace every span before `cutAt` (0.9.7 kept only the live ones); the ones after stay. Figures stay. On any surprise nothing changes and the mark stays off: the next resume or reload tries again.
- Rebuild and live spans: live spans are clipped at `cutAt` (`afterCut`), never dropped whole. A session switch in the process drops `spans`, `turnId` and `turnAt` of the session before.
- Main row: union of its spans, so a turn read back never counts twice with the turn still open. Session total: union of the main thread's spans and every run's spans. No main-thread time: no time in the main row nor in the total.
- Not measured: a permission prompt inside a turn counts as work, since nothing marks it. At most `MAX_MAIN_SPANS` (500) spans: past it the two with the shortest gap merge, gap included.
- Snapshot: spans in order, no overlap, at most `MAX_SPANS` per run and `MAX_MAIN_SPANS` for the main thread, and `resumedAt` after the last one ends. Anything off refuses the whole snapshot.
- Known limit: a run resumed and saved before 0.9.3 keeps its gap inside one span. The rebuild skips runs already listed, so it does not fix it.
- Tests: `tests/resume.test.ts`.

## Rebuild from transcripts

- Why: a session with no snapshot (fork, session from before 0.8.0) or a snapshot still marked `isCostRestored` shows only the engine's `~` total. Its figures come back from Claude Code's own files.
- Files: `$.session.info().transcriptPath` (`<project>/<id>.jsonl`) and `<project>/<id>/subagents/agent-<agentId>.jsonl` with `agent-<agentId>.meta.json`. A run with no own meta (desktop fork) takes `<project>/<sessionId of its first row>/subagents/agent-<agentId>.meta.json`. Workflow runs (`subagents/workflows/`) are left out, as live.
- Runs with no file (`--fork-session`, a rewind in the desktop app: the main thread copied under the new id, no run file): the main file's Agent results name them (`toolUseResult.agentId`, rows before the cut, only those rows parsed). Those with no `agent-<agentId>.jsonl` in the session's folder (nor among the runs read from files or listed) are taken from other sessions' snapshots (`borrowedRuns`), with every run they started (`parentAgentId`), through `restoredRun`.
  - Read only, straight from `$.store` (`snapshotOf`), never through `readSnapshot`: `readable` stays this process's own.
  - Newest `SNAP_MAX_COUNT` keys, newest first, stopping once every run is found. Absent or damaged snapshot: skipped. Refused `keys()` or `get`, or the rebuild's `REBUILD_MAX_MS` gone with runs still missing: nothing changes, retried at the next resume.
  - Figures are the origin's latest saved, not those at the fork point: matters for `--fork-session` while the origin goes on; a desktop rewind ends the origin.
  - Known limits: origin with no snapshot, runs missing. A run whose Agent result has no `agentId` (an API error answered as text) is not recovered.
- Trigger: in `restoreSession`, no snapshot, or a snapshot with `isCostRestored`. A snapshot with neither but no `main.spans` reads the files for the main thread's turns alone (see Time). No dependence on the engine's cost. Started with `void`, never awaited by `session.start`, ticks or the pane. No transcript yet (a fork's is written after its start): tried again at each end of a main-thread turn (`waiting`) until one is found.
- Cut: `cutAt` = `$.clock.now()` before any request of the process. Rows at or after it are the live hooks'. Runs whose first row is after it are skipped.
- Apply: only while `main.sessionId` is the rebuilt id and the id is not in `rebuilt` (module set). Runs first, those from the files and those borrowed, by start (skip any whose `id` or `agentId` is listed), then `main` = rebuilt + (current − `base`), `base` being what came from outside (engine total or the marked snapshot), and `isCostRestored` cleared.
- Requests: `type: assistant` rows, deduplicated by `requestId` (else `message.id`), last row wins. Left out: `isSidechain` in the main file, `isApiErrorMessage`, model `<synthetic>`. Usage counts: integers 0 to 10M; `ephemeral_1h` clamped to the cache writes.
- How a run ended: last task notification before the cut (`user` rows with `origin.kind` `task-notification`, and `queue-operation` `enqueue` rows; by timestamp): completed → done, failed or killed → failed, stopped → stopped. Else `stoppedByUser` → stopped, `finished` → done, a `tool_result` for the meta's `toolUseId` → done. Else interrupted. Never running.
- Whole or nothing: any refused call, unreadable line (except a last line with no newline), bad usage or timestamp, missing meta or wrong `agentId` → nothing changes. A marked session then tries again at each resume.
- Limits: 4 MiB ranges, 256 MiB per session (checked from sizes before reading), 10 s by `$.clock.now()` between reads, the 200 newest runs by `mtimeMs`, meta 64 KiB, title 200 characters.
- Privacy: out of the files come titles, types, model ids, effort, ids, times and counts. Notification text yields its id and status only. Nothing goes to the model or the network.
- Prices: waits for the stored price table (`storedRead`), not for the page.
- Tests: `tests/resume.test.ts`, the `transcripts` helper fakes `session.info` and `fs.*`, cutting reads by bytes.
