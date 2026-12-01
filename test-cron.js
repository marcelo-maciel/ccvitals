'use strict';
// Pending session crons (CronCreate) on the last statusline line: 🕐 for one, 🕐 N for more. Run: node --test
// Record shapes copied from real transcripts: the CronCreate result (2026-12-01) names the job id, and the
// firing is a system record scheduled_task_fire carrying taskId (2026-11-15). The recurring result wording
// was not observed yet; the parser accepts "task <id>" and "job <id>".
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { parseTranscript } = require('./transcript');
const { buildCronStr } = require('./display');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-cron-test-'));
const claudeDir = path.join(root, 'claude');
fs.mkdirSync(path.join(claudeDir, 'cache'), { recursive: true });
after(() => fs.rmSync(root, { recursive: true, force: true }));

const L = (o) => JSON.stringify(o) + '\n';
const use = (id, name, input, ts) => L({ type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const result = (id, content, ts, isError) => L({ type: 'user', timestamp: ts, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] } });
const fire = (taskId, ts) => L({ type: 'system', subtype: 'scheduled_task_fire', content: 'Claude resuming /loop wakeup', isMeta: false, timestamp: ts, taskId, cron: '12 23 * * *', taskKind: 'loop', cronKind: 'loop' });
const created = (job, cron) => `Scheduled one-shot task ${job} (${cron}). Next run: Dec 1 2:12pm. Session-only (not written to disk, dies when Claude exits). It will fire once then auto-delete.`;

// Local cron pinned at `ms` (minute precision), like CronCreate's one-shot expressions.
const pin = (ms) => { const d = new Date(ms); return `${d.getMinutes()} ${d.getHours()} ${d.getDate()} ${d.getMonth() + 1} *`; };
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const H = 60 * 60 * 1000;
const oneShot = (tid, job, atMs, ts) => use(tid, 'CronCreate', { cron: pin(atMs), recurring: false, prompt: 'x' }, ts)
  + result(tid, created(job, pin(atMs)), ts);

let n = 0;
const file = () => path.join(root, `s${++n}.jsonl`);
function parse(content) {
  const p = file();
  fs.writeFileSync(p, content);
  return parseTranscript(p, `s${n}`, claudeDir);
}

test('two one-shots count 2, each fire takes one off, none left is 0', () => {
  const p = file();
  fs.writeFileSync(p, oneShot('toolu_a', '766433f0', now + 2 * H, iso(now - 60000)) + oneShot('toolu_b', '4aa43f65', now + 20 * H, iso(now - 50000)));
  assert.strictEqual(parseTranscript(p, 'seq', claudeDir).cronCount, 2);
  fs.appendFileSync(p, fire('766433f0', iso(now - 1000)));
  assert.strictEqual(parseTranscript(p, 'seq', claudeDir).cronCount, 1);
  fs.appendFileSync(p, fire('4aa43f65', iso(now)));
  assert.strictEqual(parseTranscript(p, 'seq', claudeDir).cronCount, 0);
});

test('a one-shot pinning only minute and hour counts until it fires', () => {
  const at = now + 2 * H;
  const d = new Date(at);
  const cron = `${d.getMinutes()} ${d.getHours()} * * *`;
  const p = file();
  fs.writeFileSync(p, use('toolu_a', 'CronCreate', { cron, recurring: false }, iso(now - 9000)) + result('toolu_a', created('1234abcd', cron), iso(now - 9000)));
  assert.strictEqual(parseTranscript(p, 'hm', claudeDir).cronCount, 1);
  fs.appendFileSync(p, fire('1234abcd', iso(now)));
  assert.strictEqual(parseTranscript(p, 'hm', claudeDir).cronCount, 0);
});

test('a one-shot with an expression it cannot pin still counts', () => {
  assert.strictEqual(parse(use('toolu_a', 'CronCreate', { cron: '*/5 9 * * 1', recurring: false }, iso(now - 9000))
    + result('toolu_a', created('5678abcd', '*/5 9 * * 1'), iso(now - 9000))).cronCount, 1);
});

test('CronDelete removes it', () => {
  assert.strictEqual(parse(oneShot('toolu_a', 'aaaa1111', now + H, iso(now - 9000))
    + use('toolu_d', 'CronDelete', { id: 'aaaa1111' }, iso(now - 5000)) + result('toolu_d', 'Cancelled job aaaa1111.', iso(now - 5000))).cronCount, 0);
});

test('a failed CronDelete keeps it', () => {
  assert.strictEqual(parse(oneShot('toolu_a', 'aaaa1111', now + H, iso(now - 9000))
    + use('toolu_d', 'CronDelete', { id: 'aaaa1111' }, iso(now - 5000)) + result('toolu_d', 'No job aaaa1111', iso(now - 5000), true)).cronCount, 1);
});

test('a failed CronCreate does not count', () => {
  assert.strictEqual(parse(use('toolu_a', 'CronCreate', { cron: 'bad' }, iso(now - 9000))
    + result('toolu_a', 'InputValidationError: invalid cron', iso(now - 9000), true)).cronCount, 0);
});

test('a one-shot past its time plus an hour without a fire is gone (session that exited)', () => {
  assert.strictEqual(parse(oneShot('toolu_a', 'bbbb2222', now - 2 * H, iso(now - 3 * H))).cronCount, 0);
  assert.strictEqual(parse(oneShot('toolu_a', 'bbbb2223', now - H / 2, iso(now - 3 * H))).cronCount, 1);
});

test('a recurring cron stays after firing', () => {
  assert.strictEqual(parse(use('toolu_a', 'CronCreate', { cron: '7 * * * *', prompt: 'x' }, iso(now - 2 * H))
    + result('toolu_a', 'Scheduled recurring job cccc3333 (7 * * * *). Next run: Dec 1 3:07pm.', iso(now - 2 * H))
    + fire('cccc3333', iso(now - H))).cronCount, 1);
});

test('a cron fire leaves the wakeup; another fire clears it', () => {
  const wake = use('toolu_w', 'ScheduleWakeup', { delaySeconds: 3600 }, iso(now - 60000))
    + result('toolu_w', 'Next wakeup scheduled (in 3600s).', iso(now - 60000));
  const t = parse(wake + oneShot('toolu_a', 'dddd4444', now + H, iso(now - 50000)) + fire('dddd4444', iso(now - 1000)));
  assert.strictEqual(t.cronCount, 0);
  assert.ok(Number.isFinite(t.wakeupAt));
  assert.strictEqual(parse(wake + fire('eeee5555', iso(now - 1000))).wakeupAt, null);
});

test('use and result in different incremental reads', () => {
  const p = file();
  fs.writeFileSync(p, use('toolu_a', 'CronCreate', { cron: pin(now + H), recurring: false }, iso(now - 9000)));
  assert.strictEqual(parseTranscript(p, 'inc', claudeDir).cronCount, 0);
  fs.appendFileSync(p, result('toolu_a', created('ffff6666', pin(now + H)), iso(now - 8000)));
  assert.strictEqual(parseTranscript(p, 'inc', claudeDir).cronCount, 1);
});

test('text: clock alone for one, with the count for more, empty for none', () => {
  const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
  assert.strictEqual(buildCronStr(0), '');
  assert.strictEqual(buildCronStr(undefined), '');
  assert.strictEqual(plain(buildCronStr(1)), '🕐');
  assert.strictEqual(plain(buildCronStr(3)), '🕐 3');
});
