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
- Restore: `ensureSession`, keyed by `$.session.id()`, so a new id is always checked anew. Called at `session.start`, at each tick (`/clear`, `/resume` and `/branch` in the process raise no `session.start` and reset `$.state`), before each model request and before each write. Atoms whose `main.sessionId` already matches are left alone (hot reload). Runs left `running` become `interrupted`; `isStopRequested` is never restored.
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
- Snapshot: spans in order, no overlap, at most `MAX_SPANS`, and `resumedAt` after the last one ends. Anything off refuses the whole snapshot.
- Known limit: a run resumed and saved before 0.9.3 keeps its gap inside one span. The rebuild skips runs already listed, so it does not fix it.
- Tests: `tests/resume.test.ts`.

## Rebuild from transcripts

- Why: a session with no snapshot (fork, session from before 0.8.0) or a snapshot still marked `isCostRestored` shows only the engine's `~` total. Its figures come back from Claude Code's own files.
- Files: `$.session.info().transcriptPath` (`<project>/<id>.jsonl`) and `<project>/<id>/subagents/agent-<agentId>.jsonl` with `agent-<agentId>.meta.json`. A run with no own meta (desktop fork) takes `<project>/<sessionId of its first row>/subagents/agent-<agentId>.meta.json`. Workflow runs (`subagents/workflows/`) are left out, as live.
- Trigger: in `restoreSession`, no snapshot, or a snapshot with `isCostRestored`. No dependence on the engine's cost. Started with `void`, never awaited by `session.start`, ticks or the pane. No transcript yet (a fork's is written after its start): tried again at each end of a main-thread turn (`waiting`) until one is found.
- Cut: `cutAt` = `$.clock.now()` before any request of the process. Rows at or after it are the live hooks'. Runs whose first row is after it are skipped.
- Apply: only while `main.sessionId` is the rebuilt id and the id is not in `rebuilt` (module set). Runs first (skip any whose `id` or `agentId` is listed), then `main` = rebuilt + (current − `base`), `base` being what came from outside (engine total or the marked snapshot), and `isCostRestored` cleared.
- Requests: `type: assistant` rows, deduplicated by `requestId` (else `message.id`), last row wins. Left out: `isSidechain` in the main file, `isApiErrorMessage`, model `<synthetic>`. Usage counts: integers 0 to 10M; `ephemeral_1h` clamped to the cache writes.
- How a run ended: last task notification before the cut (`user` rows with `origin.kind` `task-notification`, and `queue-operation` `enqueue` rows; by timestamp): completed → done, failed or killed → failed, stopped → stopped. Else `stoppedByUser` → stopped, `finished` → done, a `tool_result` for the meta's `toolUseId` → done. Else interrupted. Never running.
- Whole or nothing: any refused call, unreadable line (except a last line with no newline), bad usage or timestamp, missing meta or wrong `agentId` → nothing changes. A marked session then tries again at each resume.
- Limits: 4 MiB ranges, 256 MiB per session (checked from sizes before reading), 10 s by `$.clock.now()` between reads, the 200 newest runs by `mtimeMs`, meta 64 KiB, title 200 characters.
- Privacy: out of the files come titles, types, model ids, effort, ids, times and counts. Notification text yields its id and status only. Nothing goes to the model or the network.
- Prices: waits for the stored price table (`storedRead`), not for the page.
- Tests: `tests/resume.test.ts`, the `transcripts` helper fakes `session.info` and `fs.*`, cutting reads by bytes.
