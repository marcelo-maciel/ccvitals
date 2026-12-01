# ccvitals

> Operational HUD statusline for [Claude Code](https://docs.anthropic.com/claude/docs/claude-code) — live session vitals: effort, subagents, rate-limit burn rate, context. Incremental transcript parsing, plugin system.

<!-- TODO: add demo GIF here -->

## What you get

A two-line statusline that surfaces the signals a heavy Claude Code user actually needs:

Fields are separated by a single space, no pipes, so both lines fit narrow terminals such as a phone.

**Line 1**: update alert · model · effort · Claude Code version · account badge (name in blue for a personal plan, green for team/enterprise, then the plan) · cwd · added directories · branch (uncommitted, push/pull) · current task.

**Line 2**: context bar (% used) · prompt-cache countdown · rate limits with burn-rate delta · compact count · todo progress.

Plus optional extra lines: live subagents (spinner, model · effort, elapsed, slow/stuck warnings) and the last user message echoed back (with secret redaction), opened by `⏰ HH:MM` while a session wakeup (`ScheduleWakeup`) is pending and by `🕐` (`🕐 N` for more than one) while session crons (`CronCreate`) are pending, so you know the session must stay open.

## Differentiators

- **Incremental transcript parsing** — caches per-session state (mtime/size + SHA1 head fingerprint); only the delta is parsed each render.
- **Burn-rate delta on rate limits** — `tokens%_used − time%_elapsed`. Positive = burning faster than the window allows. The chip is colored by pace, not by raw usage: the lead it tolerates is a share of the window still left, so an early burst stays green while the same lead near the reset turns red, and high usage behind pace stays green.
- **Prompt-cache countdown** — shows `42m` (whole minutes, rounded up), green above 1/3 of the TTL, yellow up to 1/3, red up to 10%, hidden once expired. It advances on `refreshInterval` (see the alarm section). Expiry comes from Claude Code's `prompt_cache` stdin field (2.1.251+), so the 1h subscription TTL and the 5m drop on usage credits are both reflected; older versions show no cache segment.
- **Subagent tracking** — spinner, model badge, effort, elapsed, zombie cleanup, slow/stuck warnings, worktree marker.
- **Secret redaction** — postgres/mysql/mongo URLs, sk-/sk-ant-/ghp_/AKIA/SG./JWT tokens, Bearer/x-api-key headers, password assignments are scrubbed from the echoed last-user-message.
- **Compact-boundary multi-flag** — resilient to Claude Code schema drift across versions.
- **Effort capture from the transcript** — reads the `effort` Claude Code stamps on every assistant record (2.1.223+) plus `/effort` commands, and resolves the per-model default from `modelSettings` in `settings.json` before the first response. Works around CC 2.1.112+ removing `effortLevel` from the statusline stdin.
- **Added-directory chip** — `/add-dir` and `--add-dir` extend the workspace beyond cwd, and the dir chip only ever shows cwd. Renders count plus basenames, hidden when nothing was added.

## Install

Clone and run from source (not published to npm):

```bash
git clone https://github.com/marcelo-maciel/ccvitals.git ~/.claude/ccvitals
```

Then point Claude Code at it via `~/.claude/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "node \"/absolute/path/to/ccvitals/index.js\""
  }
}
```

## Configuration

All optional. Add a `statusline` block to `~/.claude/settings.json`:

```json
{
  "statusline": {
    "accent": "blue",
    "thresholds": {
      "rateLimit": [10, 20],
      "push": [3, 10]
    }
  }
}
```

| Field | Type | Default | Description |
|---|---|---|---|
| `accent` | string | `blue` | One of: `orange`, `blue`, `teal`, `green`, `lavender`, `rose`, `gold`, `slate`, `cyan`. |
| `thresholds.rateLimit` | `[low, high]` | `[10, 20]` | Percent of the window still left. The `5h`/`7d` chip turns warn when the burn-rate delta exceeds `low`% of the time left, danger past `high`%. Example: halfway through, warn above +5, danger above +10. |
| `thresholds.push` | `[low, high]` | `[3, 10]` | Commit count. Coloring for git push/pull indicators. |

### Prompt-cache alarm (`config.json`)

Opt-in, Windows only. Plays a sound once per cache window, `leadMinutes` before the prompt cache expires, so you can send a message before the next request has to re-cache the whole context. Set it in the statusline's own `config.json` (next to `index.js`):

```json
{
  "cacheAlarm": { "leadMinutes": 20, "sound": "C:/Windows/Media/Alarm01.wav" }
}
```

`sound` must be a `.wav` (played with `Media.SoundPlayer`); a missing file is logged and the window's alarm is skipped. The expiry comes from Claude Code's `prompt_cache` stdin field (2.1.251+). A lead that doesn't fit the TTL window (20 min on a 5m TTL) never fires. An idle session only re-runs the statusline if `refreshInterval` is set on `statusLine` in `settings.json` (e.g. `"refreshInterval": 60`, which makes the alarm at most 60 s late); without it the alarm fires only on the next event.

### Environment variables

| Var | Effect |
|---|---|
| `STATUSLINE_DISABLE=1` | Skip rendering entirely. |
| `STATUSLINE_STDIN_TIMEOUT=ms` | Bail out if Claude Code doesn't pipe stdin within `ms` (default: 5000, range 500-30000). |
| `DEBUG_STATUSLINE=1` | Persist per-context errors to `cache/statusline-errors.log`. |
| `CLAUDE_CONFIG_DIR` | Override the `~/.claude` location (mirrors Claude Code's own var). |
| `STATUSLINE_ACCOUNT=<name>:<plan>` | Account badge for sessions authenticated by `CLAUDE_CODE_OAUTH_TOKEN`. Claude Code strips that token from the statusline env, so without this the badge shows the `/login` account from `~/.claude.json`. Also keys the cross-session rate-limit aggregation. Set it in whatever launches `claude` with the token. |

## Requirements

- Node.js ≥ 20
- Claude Code (any recent version)
- A terminal that renders 256-color ANSI and emoji

## Performance

The whole render runs in a few milliseconds on a warm cache. Slow renders (>500ms) are logged so regressions are visible. The bridge file at `os.tmpdir()/claude-ctx-${sessionId}.json` exposes the current context-window percentage to other tools.

## Contributing

Issues and PRs welcome. Keep changes surgical, tests next to the code where possible, and don't refactor adjacent code that wasn't asked.

## License

MIT — see [LICENSE](LICENSE).
