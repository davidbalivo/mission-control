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
- Restore: `ensureSession`, keyed by `$.session.id()`, so a new id is always checked anew. Called at `session.start`, at `classic.SessionStart` with a source other than `startup` (`/clear`, `/resume` and `/branch` in the process raise no `session.start` and reset `$.state`), at each tick, before each model request and before each write. Atoms whose `main.sessionId` already matches are left alone (hot reload). Runs left `running` become `interrupted`; `isStopRequested` is never restored.
- Read checks: whole snapshot or nothing, as for prices. Each module copy reads a session's key before its first write; a read that fails blocks writes for that id.
- No snapshot and engine cost > 0 (fork, older session): `main.costUsd` = `$.session.usage().cost.usd`, `isCostRestored`, drawn with `~`.
- Eviction: at session start and after a failed write, oldest first, past `SNAP_MAX_COUNT`, `SNAP_MAX_BYTES` or `cleanupPeriodDays`. Never in `session.end`.
- Known limit: the same session open in two processes. Both restore one snapshot and the last write wins.
- Tests: `tests/resume.test.ts`. The in-process session switch fakes `$.state` (`heldState`) to reset it as the engine does.
