'use strict';
const fs = require('fs');
const {
  C, SEP, EFFORT_CONFIG, colorByPace, formatDuration, logError, safeSlice, redact,
  ESTIMATED_STARTING_TOKENS, AGENT_WARN_SECS, AGENT_CRIT_SECS,
  MAX_RL_RESET_MINUTES, FIVE_HOURS_MS, CACHE_TTL_MS,
} = require('./utils');
const { detectContextSize } = require('./models');

const path = require('path');
const { pathToFileURL } = require('url');

// Absolute filesystem path -> file:// URL. pathToFileURL handles Windows drive
// letters (C:\ -> file:///C:/), backslashes, and percent-encoding cross-platform.
// We render this URL as PLAIN TEXT (no OSC 8): Claude Code strips OSC 8 escapes
// from the statusline, but auto-detecting terminals (Windows Terminal, iTerm2)
// linkify plain URLs and open the folder on Ctrl/Cmd+click.
function _fileUrl(absPath) {
  try { return pathToFileURL(absPath).href; } catch { return null; }
}

// Local config — `clickablePath` (wrap the cwd in an OSC 8 hyperlink so terminals
// that support it open the folder on Ctrl/Cmd+click).
const _CONFIG_PATH = path.join(__dirname, 'config.json');
const _CONFIG_DEFAULTS = { clickablePath: true };
let _configCache = null;
let _configMtime = 0;
function _readConfig() {
  try {
    const st = fs.statSync(_CONFIG_PATH);
    if (_configCache && st.mtimeMs === _configMtime) return _configCache;
    const raw = JSON.parse(fs.readFileSync(_CONFIG_PATH, 'utf8'));
    const out = { ..._CONFIG_DEFAULTS };
    if (typeof raw.clickablePath === 'boolean') out.clickablePath = raw.clickablePath;
    _configCache = out;
    _configMtime = st.mtimeMs;
    return out;
  } catch (e) {
    if (e.code !== 'ENOENT') logError('config', e);
    return _configCache || { ..._CONFIG_DEFAULTS };
  }
}

// Added-directory chip. `/add-dir` and `--add-dir` extend the session workspace
// beyond cwd, and nothing else on the line reveals it — the dir chip only ever
// shows cwd. Renders basenames so the chip answers WHICH directories, not just
// how many, and stays hidden when none were added. Splits on both separators
// instead of path.basename: the payload can carry win32 paths on any platform.
const MAX_ADDED_DIRS_SHOWN = 3;
const MAX_ADDED_DIRS_CHARS = 40;
function buildAddedDirsStr(addedDirs) {
  if (!Array.isArray(addedDirs)) return '';
  const names = addedDirs
    .filter(d => typeof d === 'string' && d.trim())
    .map(d => d.trim().replace(/[\\/]+$/, ''))
    .map(d => d.split(/[\\/]/).pop() || d)
    .filter(Boolean);
  if (names.length === 0) return '';
  const hidden = names.length - MAX_ADDED_DIRS_SHOWN;
  const list = names.slice(0, MAX_ADDED_DIRS_SHOWN).join(',') + (hidden > 0 ? `,+${hidden}` : '');
  return `${SEP}\ud83d\udcc2${C.soft}+${names.length} ${safeSlice(list, MAX_ADDED_DIRS_CHARS)}${C.reset}`;
}

function buildContextBar(data, lastUsage, compactState) {
  const maxContext = detectContextSize(data.model?.id, data.context_window?.context_window_size);
  let pct = 0, pctPrefix = '', pctEstimated = false;
  const remainingPct = data.context_window?.remaining_percentage;

  // Post-compact transient: CC stdin briefly reports near-fresh remaining_percentage
  // (~100) until the next API turn lands, which would flash 0%. If a compact_boundary
  // exists with no API turn after it, estimate pct from the compact summary size +
  // a small system-prompt allowance so the bar reflects reality.
  const postCompact = compactState
    && compactState.lastCompactBoundaryTs
    && compactState.compactSummaryTokens > 0
    && (!compactState.lastApiTimestamp
      || new Date(compactState.lastCompactBoundaryTs).getTime()
         > new Date(compactState.lastApiTimestamp).getTime());

  // Real token occupancy of the live context window — the exact figure /context
  // reports. CC ships context_window.current_usage (cache_read + cache_creation +
  // input of the last API turn); between turns it briefly zeroes context_window,
  // so fall back to the transcript's last observed usage (also real) before any
  // estimate. No source available only on a genuine cold start (no API turn yet).
  const cu = data.context_window?.current_usage;
  const cuTotal = cu ? (cu.input_tokens || 0) + (cu.cache_read_input_tokens || 0)
    + (cu.cache_creation_input_tokens || 0) : 0;
  const luTotal = lastUsage ? (lastUsage.input_tokens || 0) + (lastUsage.cache_read_input_tokens || 0)
    + (lastUsage.cache_creation_input_tokens || 0) : 0;
  const realTokens = cuTotal > 0 ? cuTotal : luTotal;

  if (postCompact) {
    // Narrow window right after /compact, before the next API turn lands: no source
    // is trustworthy (transcript still holds the pre-compact size, CC's current_usage
    // is still the pre-compact turn). Estimate from session baseline + compact
    // summary. Only `~` left — takes priority since realTokens would be stale here.
    const base = compactState.sessionBaselineTokens > 0
      ? compactState.sessionBaselineTokens
      : ESTIMATED_STARTING_TOKENS;
    const estTokens = base + compactState.compactSummaryTokens;
    pct = estTokens * 100 / maxContext;
    pctPrefix = '~'; pctEstimated = true;
  } else if (realTokens > 0) {
    pct = realTokens * 100 / maxContext;
  } else {
    // Genuine cold start: no measurement exists anywhere yet (CC hasn't built the
    // prompt). Show the calibrated baseline estimate (~6.7% on 600k) until the first
    // turn lands and current_usage fills in the real number.
    pct = ESTIMATED_STARTING_TOKENS * 100 / maxContext;
    pctPrefix = '~'; pctEstimated = true;
  }
  if (pct > 100) pct = 100;
  pct = Math.round(pct * 10) / 10; // 1-decimal precision for display + bridge
  const pctStr = pct.toFixed(1);
  let bar = '';
  for (let i = 0; i < 10; i++) {
    const progress = pct - (i * 10);
    if (progress >= 8) bar += `${C.accent}\u2588${C.reset}`;
    else if (progress >= 3) bar += `${C.accent}\u2584${C.reset}`;
    else bar += `${C.barEmpty}\u2591${C.reset}`;
  }
  return { ctx: `${bar} ${C.gray}${pctPrefix}${pctStr}%`, pct, pctEstimated, remainingPct };
}

function _renderRl(rl, label, windowMs, apiAge, now, thresholds, agg) {
  // Cross-session aggregate (from rate-limit-snapshots.json) wins when present —
  // it reflects MAX(used_percentage) across all live sessions sharing the quota.
  let used = rl?.used_percentage;
  let resets = rl?.resets_at;
  if (agg && agg.used_percentage != null && agg.resets_at) {
    used = agg.used_percentage;
    resets = agg.resets_at;
  }
  if (used == null) return '';
  const stale = (resets && resets * 1000 < now) ||
    (!resets && apiAge != null && apiAge > windowMs);
  if (stale) return ` ${C.soft}${label}:?${C.reset}`;
  const p = Math.round(used);
  // Without a reset time there is no pace to judge, so the chip stays neutral and shows no delta.
  if (!resets) return ` ${C.soft}${label}:${p}%${p >= 100 ? ' \u{1F4B8}' : ''}${C.reset}`;
  const resetMs = resets * 1000 - now;
  // Burn rate delta: tokens%_used - time%_elapsed. >0 = ahead of pace (burning fast).
  const elapsedPct = Math.max(0, Math.min(100, (1 - resetMs / windowMs) * 100));
  const delta = Math.round(p - elapsedPct);
  // Usage and delta share one pace color so the chip reads as a single signal.
  const c = colorByPace(delta, elapsedPct, thresholds.rateLimit);
  const sign = delta > 0 ? '+' : '';
  let s = ` ${c}${label}:${p}%${p >= 100 ? ' \u{1F4B8}' : ''}${C.reset}`
    + `${c}(${sign}${delta}%)${C.reset}`;
  const mins = Math.max(0, Math.round(resetMs / 60000));
  if (mins > 0 && mins <= MAX_RL_RESET_MINUTES) {
    const t = mins < 60 ? `${mins}m` : mins < 1440
      ? `${Math.floor(mins / 60)}h${mins % 60}m`
      : `${Math.floor(mins / 1440)}d${Math.floor((mins % 1440) / 60)}h`;
    s += `${C.soft}(${t})${C.reset}`;
  }
  return s;
}

function buildRateLimitsStr(rateLimits, thresholds, lastApiTimestamp, aggregated) {
  const now = Date.now();
  const apiAge = lastApiTimestamp ? now - new Date(lastApiTimestamp).getTime() : null;
  return _renderRl(rateLimits?.five_hour, '5h', FIVE_HOURS_MS, apiAge, now, thresholds, aggregated?.five_hour)
    + _renderRl(rateLimits?.seven_day, '7d', 7 * 86400000, apiAge, now, thresholds, aggregated?.seven_day);
}

function buildSubagentCtxBar(usage, modelId) {
  // Soft-gray placeholder when we have an agent but no usage data yet \u2014 makes
  // the slot visible so users notice when enrichSubagents fails to find the
  // subagent transcript (instead of the column silently being empty).
  if (!usage) return ` ${C.soft}ctx:?${C.reset}`;
  const max = detectContextSize(modelId);
  const total = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0)
    + (usage.cache_creation_input_tokens || 0);
  if (total <= 0) return ` ${C.soft}ctx:?${C.reset}`;
  let pct = Math.round(total * 100 / max);
  if (pct > 100) pct = 100;
  let bar = '';
  for (let i = 0; i < 5; i++) {
    const progress = pct - (i * 20);
    if (progress >= 16) bar += `${C.accent}\u2588${C.reset}`;
    else if (progress >= 6) bar += `${C.accent}\u2584${C.reset}`;
    else bar += `${C.barEmpty}\u2591${C.reset}`;
  }
  // Color the % by usage so high-context agents pop visually (mirrors main ctx bar).
  const pctColor = pct >= 80 ? C.danger : pct >= 50 ? C.warn : C.gray;
  return ` ${bar} ${pctColor}ctx:${pct}%${C.reset}`;
}

function buildAgentLines(agentMap, parentEffort, parentModel) {
  if (!agentMap || agentMap.size === 0) return '';
  const spin = ['\u280b','\u2819','\u2839','\u2838','\u283c','\u2834','\u2826','\u2827','\u2807','\u280f'];
  const out = [];
  for (const [, a] of agentMap) {
    const si = Math.floor(Date.now() / 200) % spin.length;
    const elapsed = a.startTime ? Math.floor((Date.now() - new Date(a.startTime).getTime()) / 1000) : 0;
    const label = a.name || a.desc;
    const typeStr = a.type ? ` ${C.gray}(${a.type})${C.reset}` : '';
    // Subagents inherit parent effort/model by default; explicit a.effort / a.model wins (future-proof).
    const effortKey = String(a.effort || parentEffort || '').toLowerCase();
    const effortLabel = EFFORT_CONFIG[effortKey]?.label || '';
    const modelLabel = a.model || parentModel || '';
    let badge = '';
    if (modelLabel && effortLabel) badge = ` ${C.accent}[${modelLabel} \u00b7 ${effortLabel}]${C.reset}`;
    else if (modelLabel) badge = ` ${C.accent}[${modelLabel}]${C.reset}`;
    else if (effortLabel) badge = ` ${C.accent}[${effortLabel}]${C.reset}`;
    const tc = elapsed >= AGENT_CRIT_SECS ? C.danger : elapsed >= AGENT_WARN_SECS ? C.warn : C.gray;
    const timeStr = a.startTime ? ` ${tc}${formatDuration(elapsed)}${C.reset}` : '';
    const stuck = elapsed >= AGENT_CRIT_SECS ? ` ${C.danger}\u26a0 stuck?${C.reset}`
      : elapsed >= AGENT_WARN_SECS ? ` ${C.warn}\u26a0 slow${C.reset}` : '';
    const wt = a.isolation ? ` ${C.warn}\u2442worktree${C.reset}` : '';
    const sc = elapsed >= AGENT_CRIT_SECS ? C.danger : elapsed >= AGENT_WARN_SECS ? C.warn : C.cyan;
    const icon = a.bg ? `${C.soft}\u23f3${C.reset}` : `${sc}${spin[si]}${C.reset}`;
    const ctxStr = buildSubagentCtxBar(a.lastUsage, a.runtimeModel || a.model || parentModel);
    out.push(`  ${icon} ${C.cyan}${label}${C.reset}${typeStr}${badge}${timeStr}${ctxStr}${wt}${stuck}`);
  }
  return out.join('\n');
}

function buildEffortStr(effort) {
  if (!effort) return '';
  const key = String(effort).toLowerCase();
  const cfg = EFFORT_CONFIG[key];
  if (!cfg) return ` ${C.gray}[${key.slice(0, 4)}]${C.reset}`;
  const bold = cfg.bold ? C.bold : '';
  const color = C[cfg.color] || C.gray;
  return ` ${color}${bold}[${cfg.label}]${C.reset}`;
}

function buildLine1(p) {
  let s = `${p.updateStr}${p.errStr}${C.accent}${p.model}${C.reset}${p.effortStr}${p.fastStr}${p.ccVerStr || ''}${p.accountStr || ''}`;
  // Directory chip. When clickablePath is on, render the cwd as a plain file://
  // URL so auto-detecting terminals (Windows Terminal, iTerm2) make it
  // Ctrl/Cmd+clickable and open the folder. Falls back to the friendly path
  // (worktree name when present) when disabled or cwd is unavailable.
  const dirUrl = _readConfig().clickablePath && p.cwd ? _fileUrl(p.cwd) : null;
  s += dirUrl
    ? `${SEP}\ud83d\udcc1 ${C.soft}${dirUrl}${C.reset}`
    : `${SEP}\ud83d\udcc1 ${p.dir}`;
  s += buildAddedDirsStr(p.addedDirs);
  if (p.branch) s += `${SEP}\ud83d\udd00${p.branch} ${p.gitStatus}`;
  s += p.taskStr;
  return s;
}

// Expiry and TTL come from CC's stdin `prompt_cache` (CC 2.1.251+): the TTL depends on
// billing (1h on a subscription, 5m on usage credits), so it can't be derived locally.
function buildCacheStr(promptCache) {
  if (!promptCache || promptCache.warm !== true) return '';
  const expiresAt = promptCache.expires_at;
  if (!Number.isFinite(expiresAt)) return '';
  const expMs = expiresAt * 1000;
  const remaining = expMs - Date.now();
  if (remaining <= 0) return '';
  // Whole minutes, rounded up: the countdown only advances on statusLine `refreshInterval`
  // (60 s here), so seconds would sit frozen between renders.
  const mins = Math.ceil(remaining / 60000);
  return ` ${cacheExpiryColor(remaining, promptCache.ttl)}${mins}m${C.reset}`;
}

// Thresholds scale with the TTL so 1h and 5m windows turn at the same point of their life;
// on 1h, warn starts at 20 min, the default cacheAlarm lead.
function cacheExpiryColor(remaining, ttl) {
  if (!Object.hasOwn(CACHE_TTL_MS, ttl)) return C.soft;
  const ttlMs = CACHE_TTL_MS[ttl];
  if (remaining <= ttlMs * 0.1) return C.danger;
  if (remaining <= ttlMs / 3) return C.warn;
  return C.ok;
}

// Pending session wakeup (ScheduleWakeup): it only fires while this Claude Code session stays open.
function buildWakeupStr(wakeupAt, now) {
  if (!Number.isFinite(wakeupAt) || wakeupAt <= now) return '';
  const at = new Date(wakeupAt);
  const hh = String(at.getHours()).padStart(2, '0');
  const mm = String(at.getMinutes()).padStart(2, '0');
  return `${C.warn}⏰ ${hh}:${mm}${C.reset}`;
}

// Pending session crons (CronCreate): the clock alone for one, with the count for more; gone at zero.
// They also fire only while this session stays open.
function buildCronStr(count) {
  if (!Number.isInteger(count) || count < 1) return '';
  return `${C.warn}🕐${count > 1 ? ' ' + count : ''}${C.reset}`;
}

function buildTodoStr(lastTodos) {
  if (!Array.isArray(lastTodos) || lastTodos.length === 0) return '';
  const total = lastTodos.length;
  const done = lastTodos.filter(t => t?.status === 'completed').length;
  if (done === total) return ` ${C.ok}▸ all done (${total}/${total})${C.reset}`;
  const active = lastTodos.find(t => t?.status === 'in_progress')
    || lastTodos.find(t => t?.status === 'pending');
  if (!active) return '';
  const label = redact(active.activeForm || active.content || '?');
  const trimmed = safeSlice(label, 30) + (label.length > 30 ? '…' : '');
  return ` ${C.cyan}▸ ${trimmed} (${done}/${total})${C.reset}`;
}

function buildLine2(p) {
  return `${p.ctx}${p.cacheStr}${p.rlStr}${p.compactStr}${p.todoStr || ''}`;
}

module.exports = {
  buildContextBar, buildRateLimitsStr,
  buildAgentLines, buildEffortStr, buildLine1, buildLine2,
  buildCacheStr, buildTodoStr, buildAddedDirsStr, buildWakeupStr, buildCronStr,
};
