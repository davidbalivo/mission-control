# mission-control

A Claude Code mod that shows your session and its subagents in a live side panel.

## What it shows

- Workspace: folder, parent path and git branch.
- Main agent (the main thread): model and effort, then one row each for the context used and the 5-hour and 7-day limits, with a bar and the percentage on the right. The context's row comes first and looks like the others; its bar and percentage turn from green to red. The limits are grey below 75 %, amber from 75 % and red from 90 %. At the bottom, the tokens sent and generated.
- Usage: a small table with tokens, time and estimated cost in USD for the main agent ("Main") and for the subagents, and a band at the bottom with the whole session's. Only the session's cost is in color, in the same green as a healthy context. Before any subagent the table shows the main thread alone, its cost then in green. In a wide enough panel the subagents' line also says how many are running or failed. Their time counts only the spans with at least one subagent working: runs in parallel count once and the gaps between runs do not count. The main thread's time counts only its own work: never the wait for your next message, for your answer to a question or plan, or for a subagent it started. The session's time counts the main thread and the subagents together, once where they overlap. A session from before version 0.9.8 gets its main-thread time back from its transcript files. A permission prompt inside a turn still counts as work.
- A subagent its parent resumes later counts its spans of work, not the wait between them, in its own time and in the session's. In a session rebuilt from its transcript files, only waits over 15 minutes are left out.
- One row per subagent, under "Running" or "Finished", indented under the agent that started it. Each row has a pixel crab, the title, model, effort, agent type, steps, cost, time, context and tokens.

## Using the panel

- The panel opens when a session starts. `/mission-control` opens and closes it.
- Finished, stopped and interrupted runs fold to one line. The ▸ arrow unfolds them.
- The ■ button stops a running subagent once its current request or tool call ends. The agent that started it reads that it was stopped. The button exists only in the desktop app.
- The terminal shows the same data as text.
- In the desktop app a wider panel draws everything a little larger, up to 35 % past about 800 px, so the text does not look small on a large screen.

## Resumed conversations

The panel keeps each session's figures on disk and shows them again when you resume that conversation.

- Subagents that were still running when the session closed come back as "interrupted".
- A fork, or a session from before version 0.8.0, has no saved figures. The panel rebuilds them from Claude Code's own transcript files: the main thread's tokens and cost, and each subagent with its title, type, model, effort, how it ended, times, tokens and cost. While it reads, and whenever those files cannot be read whole and consistent, the main thread shows Claude Code's own cost total with a `~` in front (`~$3.25`): an estimate that also includes the subagents of that time. A session still showing `~` tries again the next time you resume it.
- Those transcript files are internal to Claude Code and may change. The rebuild only reads them, takes titles and figures, and sends nothing anywhere.
- A fork made in the desktop app carries the origin's history up to the fork point, its subagents included. A fork made with `--fork-session` carries the origin's main thread but not its subagents' files. So does a rewind in the desktop app: interrupting a message, or editing and resending an earlier one. Their subagents come back from the origin's saved figures when the panel saved the origin; otherwise their rows and costs are missing.
- Up to 200 sessions are kept, about 1.5 MB in all, and none older than Claude Code's `cleanupPeriodDays` (30 days by default). The oldest go first.
- What is kept: the figures, plus each subagent's title and step note, in plain text, in the plugin's store under `~/.claude/plugins/store/`. One store for all projects on the machine.
- The same conversation open in two windows at once: each writes over the other, and the last one to write wins.

## Install

```text
/plugin marketplace add davidbalivo/mission-control
/plugin install mission-control@mission-control
```

Then run `/reload-plugins`.

## Cost is an estimate

Tokens from Claude Code × a price table. Price sources, first valid one wins:

1. Official pricing page, fetched at session start: `https://platform.claude.com/docs/en/about-claude/pricing.md`.
2. Last valid fetch, kept across sessions, if newer than the built-in table.
3. Built-in table `PRICES` in `hooks/register.tsx`, copied from that page on 2026-10-17.

A fetch with any doubtful value: discarded whole. No credentials and no user data in the request.

1-hour cache writes cost twice the input price, as on that page. The main thread asks for them; subagents use 5-minute writes.

Not priced: fast mode, US-only inference. No signal from Claude Code for them.

## Step tool

Subagents report progress with the `step` tool, sending `done` and `total`. The panel draws it on the row as `3/5` and small blocks.

## Credits

mission-control started as a fork of `savvy-progress` from [johnnyvizz/claude-kit](https://github.com/johnnyvizz/claude-kit) (MIT).

## License

MIT. See [LICENSE](LICENSE).
