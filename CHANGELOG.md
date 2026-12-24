# Changelog

All notable changes to this project will be documented in this file. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning follows [SemVer](https://semver.org/).

## [1.0.0] - Unreleased

First public release.

### Highlights
- Two-line dense layout, fields separated by a single space (no pipes) to fit narrow terminals.
- Added-directory chip from `workspace.added_dirs`: count plus basenames of the directories brought in with `/add-dir` or `--add-dir`, capped at 3 names with the remainder aggregated, hidden when none were added.
- Incremental transcript parsing with mtime/size/SHA1 head-fingerprint cache invalidation and a schema-versioned per-session state cache.
- Effort level tracking: the `effort` stamped on each assistant transcript record (CC 2.1.223+, sidechains excluded), typed `/effort` args, picker confirmations, and inheritance across `/clear` (exact same-process predecessor via pid → sessionId history, mtime heuristic fallback; chained `/clear` supported). Before the first response the persisted default comes from `modelSettings[<model>].effortLevel` (CC 2.1.251+, matched on the canonical name with `[1m]`/date suffixes stripped), falling back to `effortLevel` — a fresh session no longer shows the global default when the model has its own saved level. Levels: auto/low/medium/high/xhigh/max/ultracode.
- Subagent tracking with spinner, per-agent context bar, model · effort badge, zombie cleanup, slow/stuck warnings, worktree marker.
- Rate limits with cross-session aggregation (MAX across parallel sessions of the same account and org; switching login never shows the previous account's quota; sessions authenticated by `CLAUDE_CODE_OAUTH_TOKEN` and by `/login` are kept apart by their 7-day reset; a quota reset mid-window is detected from a reading well below the peers and discards the earlier ones) and burn-rate delta (`tokens%_used − time%_elapsed`). Usage and delta share one pace color: the lead tolerated is a share of the window still left (`thresholds.rateLimit`, default 10% warn / 20% danger), so early bursts stay calm and high usage behind pace stays green.
- One status palette: ok/warn/danger in 256-color, so signals don't shift with the terminal theme.
- Prompt-cache countdown (`42m`) colored by the share of the TTL left, read from Claude Code's `prompt_cache` stdin field (CC 2.1.251+).
- Opt-in prompt-cache alarm (`cacheAlarm` in `config.json`, Windows only): one sound per cache window, `leadMinutes` before expiry, deduplicated across concurrent renders by an exclusive-create lock file.
- Compact counter resilient to Claude Code schema drift (JSONL flags OR PreCompact hook, whichever observes more).
- Account/plan badge with subscription type; the name is blue for a personal plan and green for team/enterprise. `STATUSLINE_ACCOUNT=<name>:<plan>` overrides it for sessions on `CLAUDE_CODE_OAUTH_TOKEN`, which the `/login` files cannot see.
- Secret redaction in last-user-message display (postgres/mysql/mongo URLs, tokens, JWTs, Bearer/x-api-key headers).
- Todo progress display with active task label.
- Pending session wakeup: `⏰ HH:MM` opens the last line while a `ScheduleWakeup` is pending (the latest schedule wins; cleared by `stop`, by a `scheduled_task_fire` record that is not one of the session's crons, or once the time passes). The wakeup only fires while the session stays open.
- Pending session crons: `🕐` for one `CronCreate` job, `🕐 N` for more, next to the wakeup on the last line; a one-shot leaves when its `scheduled_task_fire` (matched by `taskId`) lands, any job when `CronDelete` succeeds, and the clock disappears at zero. Crons die with the process without a record, so a one-shot also leaves an hour after its pinned time (minute and hour, with or without day and month; any other expression counts for a day) and a recurring one after Claude Code's 30-day expiry.
- Active session time via hooks (UserPromptSubmit→Stop deltas) instead of wall clock. A prompt arriving mid-turn closes the open span instead of discarding it, and the first-run bootstrap sums the gaps between transcript events — each capped at 5 minutes, and the gap that ends at a human prompt excluded — so tool execution counts as work while an idle session does not. The earlier bootstrap read every tool result as a human prompt (measured on a real transcript: 123 of 123 `user` lines, against 5 actual prompts), which dropped all tool time and reported 28m for a session that had worked 53m.
- Zero hook registration required to install — just the `statusLine` command.
