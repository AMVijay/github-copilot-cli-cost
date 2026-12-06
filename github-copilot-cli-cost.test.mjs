import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  commands, formatUsage, install, integer, metadata, render, scan, sessionPath,
  summarize, uninstall,
} from './github-copilot-cli-cost.mjs';

const sid = 'test-session';
const event = (type, id, parentId, data = {}) => ({ type, id, parentId, data });
const user = (id, interactionId, parentId) => event('user.message', id, parentId, { interactionId });
const turn = (id, interactionId, parentId) => event('assistant.turn_start', id, parentId, { interactionId });
const usage = (id, parentId, usageId, nano = 12500000000, overrides = {}) => event(
  'session.usage_record', id, parentId, {
    usage: {
      accounting: { sourceSessionId: sid, usageId }, provider: { kind: 'copilot' },
      copilotUsage: { totalNanoAiu: nano }, model: 'actual-model',
      aiCreditsStatus: 'complete', cost: 1, ...overrides,
    },
  },
);
const message = (id, parentId, interactionId, usageId, toolRequests = []) => event(
  'assistant.message', id, parentId, { interactionId, apiCallId: usageId, toolRequests },
);
const checkpoint = (id, parentId, totalNanoAiu) => event(
  'session.usage_checkpoint', id, parentId, { totalNanoAiu },
);
const summary = events => summarize(events.map(metadata), sid);
const complete = () => [
  user('u1', 'i1'), turn('t1', 'i1', 'u1'), usage('r1', 't1', 'key1'),
  message('m1', 't1', 'i1', 'key1'), checkpoint('c1', 'm1', 12500000000),
];

test('reported credit conversion and integer precision', () => {
  assert.equal(formatUsage('12500000000'), '12.5 AIC / $0.125');
  assert.equal(formatUsage('240000000000'), '240 AIC / $2.400');
  assert.equal(formatUsage('1'), '0 AIC / <$0.001');
  assert.equal(formatUsage('0'), '0 AIC / $0.000');
  assert.equal(integer(Number.MAX_SAFE_INTEGER + 1), null);
  assert.equal(integer('-1'), null);
  assert.equal(integer('9999999999999999999999999'), 9999999999999999999999999n);
});

test('metadata never retains prompt, tool arguments, signed usage IDs, or response text', () => {
  const input = event('user.message', 'u', null, { interactionId: 'i', content: 'SECRET' });
  assert.ok(!JSON.stringify(metadata(input)).includes('SECRET'));
  const record = usage('r', 't', 'SIGNED-SECRET');
  assert.ok(!JSON.stringify(metadata(record)).includes('SIGNED-SECRET'));
  assert.ok(!JSON.stringify(metadata(message('m', 't', 'i', 'SIGNED-SECRET'))).includes('SIGNED-SECRET'));
});

test('malformed runtime metadata does not masquerade as a valid event', () => {
  assert.equal(metadata(null).type, 'invalid');
  assert.equal(metadata({ type: 42, data: [] }).type, 'invalid');
  assert.equal(metadata({ type: 'session.usage_record', data: { usage: [] } }).nano, undefined);
  assert.equal(summary([null]).quality, 'unavailable');
});

test('completed prompt and session reconcile without double counting', () => {
  const s = summary(complete());
  assert.equal(s.totalNanoAiu, '12500000000');
  assert.equal(s.prompts[0].nano, '12500000000');
  assert.equal(s.prompts[0].completed, true);
  assert.match(render(s), /Last #1: 12.5 AIC \/ \$0.125/);
  assert.equal(s.quality, 'complete');
});

test('sequential multi-call prompts, models, and duplicate records', () => {
  const events = [
    ...complete(), user('u2', 'i2', 'c1'), turn('t2', 'i2', 'u2'),
    usage('r2', 't2', 'key2', 8000000000),
    message('m2', 't2', 'i2', 'key2', [{ name: 'tool' }]),
    turn('t3', 'i2', 'm2'),
    usage('r3', 't3', 'key3', 4500000000, { model: 'second-model' }),
    usage('duplicate', 't3', 'key3', 4500000000),
    message('m3', 't3', 'i2', 'key3'), checkpoint('c2', 'm3', 25000000000),
  ];
  const s = summary(events);
  assert.equal(s.totalNanoAiu, '25000000000');
  assert.deepEqual(s.prompts.map(p => p.nano), ['12500000000', '12500000000']);
  assert.deepEqual(s.prompts[1].models, ['actual-model', 'second-model']);
});

test('delayed usage links to its originating message rather than the latest prompt', () => {
  const s = summary([
    user('u1', 'i1'), turn('t1', 'i1', 'u1'), message('m1', 't1', 'i1', 'key1'),
    user('u2', 'i2', 'm1'), turn('t2', 'i2', 'u2'),
    usage('r1', 't2', 'key1'), usage('r2', 't2', 'key2', 1000000000),
    message('m2', 't2', 'i2', 'key2'), checkpoint('c', 'm2', 13500000000),
  ]);
  assert.deepEqual(s.prompts.map(p => p.nano), ['12500000000', '1000000000']);
});

test('a later complete report replaces a missing report with the same usage ID', () => {
  const s = summary([
    user('u1', 'i1'), turn('t1', 'i1', 'u1'),
    usage('r1', 't1', 'key1', undefined, {
      copilotUsage: undefined, aiCreditsStatus: 'unavailable',
    }),
    usage('r2', 't1', 'key1'),
    message('m1', 't1', 'i1', 'key1'), checkpoint('c1', 'm1', 12500000000),
  ]);
  assert.equal(s.totalNanoAiu, '12500000000');
  assert.equal(s.prompts[0].records, 1);
  assert.equal(s.quality, 'complete');
});

test('queued submission does not steal active-turn ownership', () => {
  const s = summary([
    user('u1', 'i1'), turn('t1', 'i1', 'u1'), user('u2', 'i2', 't1'),
    turn('t2', 'i1', 'u2'), usage('r1', 't2', 'key1'),
    message('m1', 't2', 'i1', 'key1'), checkpoint('c1', 'm1', 12500000000),
  ]);
  assert.equal(s.prompts[0].nano, '12500000000');
  assert.equal(s.prompts[1].nano, '0');
  assert.match(render(s), /Last #1/);
});

test('an executing prompt with no reported usage yet is not confused with a queued prompt', () => {
  const s = summary([
    ...complete(), user('u2', 'i2', 'c1'), turn('t2', 'i2', 'u2'),
    user('u3', 'i3', 't2'),
  ]);
  assert.match(render(s), /Current #2: unavailable \(running\)/);
});

test('child usage is not assigned to a main turn without verified linkage', () => {
  const child = { sourceSessionId: 'child-session', usageId: 'child-key' };
  const s = summary([
    ...complete(), usage('child-r', 'm1', 'child-key', 1000000000, { accounting: child }),
  ]);
  assert.equal(s.totalNanoAiu, '13500000000');
  assert.equal(s.unattributedNanoAiu, '1000000000');
  assert.equal(s.prompts[0].nano, '12500000000');
  assert.match(render(s), /partial.*Includes unassigned/);
});

test('linked child usage can be assigned using its actual message usage ID', () => {
  const s = summary([
    user('u1', 'i1'), turn('t1', 'i1', 'u1'),
    usage('r1', 't1', 'key1', 12500000000, {
      accounting: { sourceSessionId: 'child-session', usageId: 'key1' },
    }),
    message('m1', 't1', 'i1', 'key1'), checkpoint('c1', 'm1', 12500000000),
  ]);
  assert.equal(s.unattributedNanoAiu, '0');
  assert.equal(s.prompts[0].nano, '12500000000');
});

test('missing and partial reported costs are not treated as complete zero', () => {
  const s = summary([
    ...complete(), usage('missing', 'm1', 'missing-key', undefined, {
      copilotUsage: undefined, aiCreditsStatus: 'unavailable',
    }),
  ]);
  assert.equal(s.quality, 'partial');
  assert.equal(s.prompts[0].quality, 'partial');
  const partial = summary([
    user('u', 'i'), turn('t', 'i', 'u'),
    usage('r', 't', 'key', 1000000000, { aiCreditsStatus: 'partial' }),
  ]);
  assert.equal(partial.quality, 'partial');
});

test('unaccounted historical checkpoint usage is disclosed', () => {
  const s = summary([...complete(), checkpoint('c2', 'm1', 25000000000)]);
  assert.equal(s.totalNanoAiu, '25000000000');
  assert.equal(s.unattributedNanoAiu, '12500000000');
  assert.equal(s.prompts[0].quality, 'partial');
});

test('checkpoint regression is marked partial instead of silently clamping a delta', () => {
  const s = summary([...complete(), checkpoint('c2', 'm1', 1)]);
  assert.equal(s.totalNanoAiu, '12500000000');
  assert.equal(s.quality, 'partial');
});

test('no usage, missing model, and legacy/BYOK do not invent dollar amounts', () => {
  assert.match(render(summary([user('u', 'i')])), /unavailable/);
  const legacy = summary([
    user('u', 'i'), turn('t', 'i', 'u'),
    usage('r', 't', 'key', undefined, { copilotUsage: undefined, aiCreditsStatus: undefined }),
  ]);
  assert.equal(legacy.billing, 'legacy');
  assert.ok(!render(legacy).includes('$'));
  const legacyCheckpoint = summary([
    user('u', 'i'), turn('t', 'i', 'u'),
    usage('r', 't', 'key', undefined, { copilotUsage: undefined, aiCreditsStatus: undefined }),
    checkpoint('c', 't', 0),
  ]);
  assert.equal(legacyCheckpoint.billing, 'legacy');
  const byok = summary([
    user('u', 'i'), turn('t', 'i', 'u'),
    usage('r', 't', 'key', undefined, {
      copilotUsage: undefined, provider: { kind: 'custom' }, aiCreditsStatus: undefined,
    }),
  ]);
  assert.equal(byok.billing, 'unavailable');
  const missingModel = summary([
    user('u', 'i'), turn('t', 'i', 'u'), usage('r', 't', 'key', 1, { model: undefined }),
  ]);
  assert.match(render(missingModel), /model unknown/);
});

test('invalid session identifiers cannot escape the state directory', () => {
  assert.throws(() => sessionPath({ sessionId: '..\\escape' }, os.tmpdir()), /Invalid/);
  assert.throws(() => sessionPath({ sessionId: '../../escape' }, os.tmpdir()), /Invalid/);
  assert.throws(() => sessionPath(null, os.tmpdir()), /Invalid/);
});

test('portable commands correctly quote paths including spaces and apostrophes', () => {
  const win = commands('C:\\Program Files\\node.exe', "C:\\O'Brien\\cost.mjs", 'win32');
  assert.match(win.hook('submitted'), /^& 'C:\\Program Files\\node.exe'/);
  assert.ok(win.hook('submitted').includes("O''Brien"));
  const unix = commands('/usr/bin/node', "/tmp/O'Brien/cost.mjs", 'linux');
  assert.ok(unix.hook('stopped').includes("'\\''"));
  assert.ok(!unix.hook('stopped').startsWith('&'));
});

test('streamed scan handles malformed/truncated records and recovers on a later read', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'copilot-cost-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'events.jsonl');
  const content = complete().map(e => JSON.stringify(e)).join('\n');
  await writeFile(file, `${content}\n{"type":`);
  assert.equal((await scan(file, sid)).quality, 'partial');
  await writeFile(file, `${content}\n`);
  assert.equal((await scan(file, sid)).quality, 'complete');
  const directorySummary = await scan(dir, sid);
  assert.equal(directorySummary.quality, 'complete');
  assert.equal(directorySummary.totalNanoAiu, '12500000000');
});

test('installation preserves unrelated settings and uninstall restores modified fields', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'copilot-cost-install-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filename = path.join(dir, 'settings.json');
  const original = { model: 'auto', hooks: { custom: [] }, footer: { showQuota: true } };
  await writeFile(filename, JSON.stringify(original));
  await install(dir);
  const installed = JSON.parse(await readFile(filename, 'utf8'));
  assert.equal(installed.model, 'auto');
  assert.equal(installed.footer.showQuota, true);
  assert.equal(installed.statusLine.refreshInterval, 3);
  await assert.rejects(install(dir), /Already installed/);
  installed.newSetting = 'keep';
  installed.statusLine.padding = 4;
  await writeFile(filename, JSON.stringify(installed));
  await uninstall(dir);
  assert.deepEqual(JSON.parse(await readFile(filename, 'utf8')), {
    ...original, newSetting: 'keep', statusLine: { padding: 4 },
  });
});

test('installer refuses conflicting custom footers and disabled hooks', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'copilot-cost-conflict-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');
  await writeFile(file, JSON.stringify({ statusLine: { command: 'existing-command' } }));
  await assert.rejects(install(dir), /Existing custom footer/);
  await writeFile(file, JSON.stringify({ disableAllHooks: true }));
  await assert.rejects(install(dir), /Hooks disabled/);
});

test('runtime CLI modes are silent for hooks and fail safely for malformed input', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'copilot-cost-process-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = fileURLToPath(new URL('./github-copilot-cli-cost.mjs', import.meta.url));
  const sessionDir = path.join(dir, 'session-state', sid);
  await mkdir(sessionDir, { recursive: true });
  await writeFile(path.join(sessionDir, 'events.jsonl'), complete().map(JSON.stringify).join('\n'));
  const run = async (mode, payload) => {
    const child = execFile(process.execPath, [source, mode], { env: { ...process.env, COPILOT_HOME: dir } });
    const result = new Promise((resolve, reject) => {
      let stdout = '', stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('error', reject);
      child.on('close', code => resolve({ code, stdout, stderr }));
    });
    child.stdin.end(payload);
    return result;
  };
  const submitted = await run('submitted', JSON.stringify({ sessionId: sid, prompt: 'DO NOT STORE' }));
  assert.deepEqual(submitted, { code: 0, stdout: '', stderr: '' });
  const state = await readFile(path.join(dir, 'prompt-cost', 'state', `${sid}.json`), 'utf8');
  assert.ok(!state.includes('DO NOT STORE'));
  const footer = await run('statusline', JSON.stringify({ session_id: sid, transcript_path: sessionDir }));
  assert.match(footer.stdout, /Last #1: 12.5 AIC/);
  const fileFooter = await run('statusline', JSON.stringify({
    session_id: sid, transcript_path: path.join(sessionDir, 'events.jsonl'),
  }));
  assert.match(fileFooter.stdout, /Last #1: 12.5 AIC/);
  const invalid = await run('statusline', '{');
  assert.equal(invalid.code, 0);
  assert.match(invalid.stdout, /unavailable/);
});
