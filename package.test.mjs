import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));

test('packed npm executable installs, renders, and uninstalls in an isolated home', async t => {
  const npm = process.env.npm_execpath;
  if (!npm) {
    t.skip('Run via npm test or npm run test:package to locate npm');
    return;
  }
  const temp = await mkdtemp(path.join(os.tmpdir(), 'copilot-cost-package-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const prefix = path.join(temp, 'global prefix');
  const copilotHome = path.join(temp, 'copilot home');
  const env = { ...process.env, COPILOT_HOME: copilotHome };
  await mkdir(copilotHome, { recursive: true });

  const packed = JSON.parse(execFileSync(process.execPath, [
    npm, 'pack', '--json', '--pack-destination', temp, '--offline',
  ], { cwd: root, encoding: 'utf8' }));
  assert.deepEqual(packed[0].files.map(file => file.path).sort(), [
    'LICENSE', 'README.md', 'github-copilot-cli-cost.mjs', 'package.json',
  ]);
  const tarball = path.join(temp, packed[0].filename);
  execFileSync(process.execPath, [
    npm, 'install', '--global', '--prefix', prefix, tarball, '--offline',
    '--ignore-scripts', '--no-audit', '--no-fund',
  ], { cwd: root, env, encoding: 'utf8' });

  const bin = process.platform === 'win32'
    ? path.join(prefix, 'github-copilot-cli-cost.cmd')
    : path.join(prefix, 'bin', 'github-copilot-cli-cost');
  const runBin = mode => process.platform === 'win32'
    ? spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `""${bin}" ${mode}"`], {
      env, encoding: 'utf8', windowsVerbatimArguments: true,
    })
    : spawnSync(bin, [mode], { env, encoding: 'utf8' });
  const originalSettings = { model: 'auto', footer: { showQuota: true } };
  const settingsPath = path.join(copilotHome, 'settings.json');
  await writeFile(settingsPath, JSON.stringify(originalSettings));
  const installed = runBin('install');
  assert.equal(installed.status, 0, installed.stderr || installed.error?.message);
  const settings = JSON.parse(await readFile(settingsPath, 'utf8'));
  const hooks = JSON.parse(await readFile(path.join(copilotHome, 'hooks', 'prompt-cost.json'), 'utf8'));
  assert.ok(settings.statusLine.command.includes('github-copilot-cli-cost.mjs'));
  assert.equal(settings.footer.showQuota, true);
  assert.equal(settings.footer.showCustom, true);
  assert.ok(hooks.hooks.userPromptSubmitted.length);
  assert.ok(hooks.hooks.agentStop.length);

  const id = 'package-test';
  const sessionDir = path.join(copilotHome, 'session-state', id);
  await mkdir(sessionDir, { recursive: true });
  const events = [
    { type: 'user.message', id: 'u', data: { interactionId: 'i' } },
    { type: 'assistant.turn_start', id: 't', parentId: 'u', data: { interactionId: 'i' } },
    {
      type: 'session.usage_record', id: 'r', parentId: 't',
      data: { usage: {
        accounting: { sourceSessionId: id, usageId: 'key' },
        copilotUsage: { totalNanoAiu: 12500000000 }, aiCreditsStatus: 'complete',
        provider: { kind: 'copilot' }, model: 'test-model',
      } },
    },
    { type: 'assistant.message', id: 'm', parentId: 't', data: { interactionId: 'i', apiCallId: 'key' } },
    { type: 'session.usage_checkpoint', id: 'c', parentId: 'm', data: { totalNanoAiu: 12500000000 } },
  ];
  await writeFile(path.join(sessionDir, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n'));
  const shell = process.platform === 'win32' ? process.env.ComSpec ?? 'cmd.exe' : '/bin/sh';
  const args = process.platform === 'win32'
    ? ['/d', '/s', '/c', `"${settings.statusLine.command}"`]
    : ['-c', settings.statusLine.command];
  const footer = spawnSync(shell, args, {
    env, encoding: 'utf8', input: JSON.stringify({ session_id: id, transcript_path: sessionDir }),
    windowsVerbatimArguments: process.platform === 'win32',
  });
  assert.equal(footer.status, 0, footer.stderr || footer.error?.message);
  assert.match(footer.stdout, /Last #1: 12.5 AIC \/ \$0.125/);

  const removed = runBin('uninstall');
  assert.equal(removed.status, 0, removed.stderr || removed.error?.message);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), originalSettings);
  await assert.rejects(readFile(path.join(copilotHome, 'hooks', 'prompt-cost.json')), { code: 'ENOENT' });
});
