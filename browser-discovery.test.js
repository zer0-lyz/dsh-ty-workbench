import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseVersion, parseDaemonStatus, parseDoctor, parseProfiles, cmpVersion, diagnoseBrowserChannel,
} from './browser-discovery.js';

function fixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'browser-discovery-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('parseVersion reads bare and prefixed versions', () => {
  assert.equal(parseVersion('1.8.6\n'), '1.8.6');
  assert.equal(parseVersion('opencli v1.8.6 doctor\n'), null); // 不以行首开头
  assert.equal(parseVersion('\n2.0.3\n'), '2.0.3');
  assert.equal(parseVersion(''), null);
});

test('parseDaemonStatus distinguishes running / not-running / unknown', () => {
  assert.equal(parseDaemonStatus('Daemon: running (PID 1)\n'), 'running');
  assert.equal(parseDaemonStatus('Daemon: not running\n'), 'not-running');
  assert.equal(parseDaemonStatus('Daemon: running on port 19825\n'), 'running');
  assert.equal(parseDaemonStatus('something else'), 'unknown');
});

test('parseDoctor reads daemon / extension / connectivity flags', () => {
  const good = [
    '[OK] Daemon: running on port 19825 (v1.8.6)',
    '[OK] Extension: connected (v1.0.27)',
    '[OK] Connectivity: connected in 0.4s',
  ].join('\n');
  const p = parseDoctor(good);
  assert.equal(p.daemonRunning, true);
  assert.equal(p.extensionConnected, true);
  assert.equal(p.connectivityOk, true);

  const bad = [
    '[OK] Daemon: running on port 19825 (v1.8.6)',
    '[MISSING] Extension: not connected',
    '[FAIL] Connectivity: failed (Browser Bridge extension not connected)',
  ].join('\n');
  const q = parseDoctor(bad);
  assert.equal(q.daemonRunning, true);
  assert.equal(q.extensionConnected, false);
  assert.equal(q.extensionMissing, true);
  assert.equal(q.connectivityFailed, true);
});

test('parseProfiles only reads the Connected Browser Bridge section', () => {
  const text = [
    'Connected Browser Bridge profiles',
    '',
    '  c92tsdbd — connected v1.0.27',
    '  abc12345 - disconnected',
    '',
  ].join('\n');
  assert.deepEqual(parseProfiles(text), [
    { id: 'c92tsdbd', alias: null, connected: true },
    { id: 'abc12345', alias: null, connected: false },
  ]);
  assert.deepEqual(parseProfiles('no such section'), []);
});

function diagnosticProbe({ profileExitCode = 0, profileOutput = 'Connected Browser Bridge profiles', versionExitCode = 0 } = {}) {
  const calls = [];
  const probe = async args => {
    calls.push(args.join(' '));
    if (args[0] === '--version') return { code: versionExitCode, stdout: versionExitCode === 0 ? '2.0.3' : '', stderr: '' };
    if (args[0] === 'daemon') return { code: 0, stdout: 'Daemon: running', stderr: '' };
    if (args[0] === 'doctor') return { code: 0, stdout: ['[OK] Daemon: running', '[OK] Extension: connected', '[OK] Connectivity: connected'].join(String.fromCharCode(10)), stderr: '' };
    if (args[0] === 'profile') return { code: profileExitCode, stdout: profileOutput, stderr: '' };
    throw new Error('Unexpected probe args: ' + args.join(' '));
  };
  return { probe, calls };
}

test('diagnoseBrowserChannel distinguishes successful empty profile list from failed query', async () => {
  const empty = diagnosticProbe({ profileOutput: 'Connected Browser Bridge profiles\\n' });
  const emptyResult = await diagnoseBrowserChannel({ bin: '/fake/opencli', root: '/fake/root', probe: empty.probe });
  assert.equal(emptyResult.profilesChecked, true);
  assert.deepEqual(emptyResult.profiles, []);

  const failed = diagnosticProbe({ profileExitCode: 2 });
  const failedResult = await diagnoseBrowserChannel({ bin: '/fake/opencli', root: '/fake/root', probe: failed.probe });
  assert.equal(failedResult.checked, true);
  assert.equal(failedResult.profilesChecked, false);
  assert.deepEqual(failedResult.profiles, []);
});

test('diagnoseBrowserChannel leaves profilesChecked false when profile enumeration is skipped', async () => {
  const notRunnable = diagnosticProbe({ versionExitCode: 1 });
  const result = await diagnoseBrowserChannel({ bin: '/fake/opencli', root: '/fake/root', probe: notRunnable.probe });
  assert.equal(result.runnable, false);
  assert.equal(result.profilesChecked, false);
  assert.equal(notRunnable.calls.includes('profile list'), false);
});

test('cmpVersion orders versions and returns null when unparseable', () => {
  assert.equal(cmpVersion('1.8.6', '2.0.3'), -1);
  assert.equal(cmpVersion('2.0.3', '1.8.6'), 1);
  assert.equal(cmpVersion('1.8.6', '1.8.6'), 0);
  assert.equal(cmpVersion('1.8', '1.8.6'), -1);
  assert.equal(cmpVersion('', '1.8.6'), null);
});
