import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diagnosePythonEnvironment, diagnosePythonEnvironmentAsync } from './python-environment.js';

// Portable filesystem layout tests run on Unix using temporary executable
// stand-ins. Windows paths are simulated without relying on a real Python.
const mockTest = process.platform === 'win32' ? test.skip : test;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'python-diagnostic-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function executable(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
}
const ready = `console.log(JSON.stringify({python:'3.12.0',openpyxl:'3.1.5'}));`;
const missing = `console.log(JSON.stringify({python:'3.12.0',error:"No module named 'openpyxl'"})); process.exit(3);`;

mockTest('override takes precedence and the actual probe runs', t => {
  const root = fixture(t), file = path.join(root, 'override python');
  executable(file, `if (process.argv[2] !== '-c' || !process.argv[3].includes('import openpyxl')) process.exit(9); ${ready}`);
  const result = diagnosePythonEnvironment({ cwd: root, homeDir: root, env: { PYTHON: file, PATH: '' } });
  assert.equal(result.ok, true); assert.equal(result.executable, file);
  assert.equal(result.openpyxlVersion, '3.1.5'); assert.equal(result.attempts[0].source, 'PYTHON');
});
mockTest('finds POSIX and Windows venv layout', t => {
  const root = fixture(t);
  for (const [platform, relative] of [['linux', 'bin/python3'], ['darwin', 'bin/python3'], ['win32', 'Scripts/python.exe']]) {
    const venv = path.join(root, platform); const file = path.join(venv, relative); executable(file, ready);
    const result = diagnosePythonEnvironment({ cwd: root, homeDir: root, env: { PATH: '' }, platform, venvPaths: [venv] });
    assert.equal(result.executable, file); assert.equal(result.ok, true);
  }
});
mockTest('dependency failure falls back to PATH candidate', t => {
  const root = fixture(t), override = path.join(root, 'bad'), bin = path.join(root, 'bin');
  executable(override, missing); executable(path.join(bin, 'python3'), ready);
  const result = diagnosePythonEnvironment({ cwd: root, homeDir: root, env: { PYTHON: override, PATH: bin }, venvPaths: [] });
  assert.equal(result.ok, true); assert.equal(result.executable, 'python3');
  assert.equal(result.attempts[0].status, 'dependency-error');
});
mockTest('workbench overrides precede dedicated venv, then generic override', t => {
  const root = fixture(t), dsh = path.join(root, 'dsh-python'), workbench = path.join(root, 'workbench-python');
  const generic = path.join(root, 'generic-python');
  const dedicated = path.join(root, '.dsh', 'workbench-venv', 'bin', 'python3');
  for (const file of [dsh, workbench, generic, dedicated]) executable(file, ready);
  const options = { cwd: root, homeDir: root, platform: 'linux', venvPaths: [] };
  let result = diagnosePythonEnvironment({ ...options, env: { DSH_WORKBENCH_PYTHON: dsh, WORKBENCH_PYTHON: workbench, PYTHON: generic, PATH: '' } });
  assert.equal(result.executable, dsh);
  result = diagnosePythonEnvironment({ ...options, env: { WORKBENCH_PYTHON: workbench, PYTHON: generic, PATH: '' } });
  assert.equal(result.executable, workbench);
  result = diagnosePythonEnvironment({ ...options, env: { PATH: '' } });
  assert.equal(result.executable, dedicated); assert.equal(result.attempts[0].source, 'workbench-venv');
});
mockTest('DSH_PYTHON legacy alias is honored after the new override chain', t => {
  const root = fixture(t), dshLegacy = path.join(root, 'dsh-legacy-python'), generic = path.join(root, 'generic-python');
  executable(dshLegacy, ready); executable(generic, ready);
  const options = { cwd: root, homeDir: root, platform: 'linux', venvPaths: [] };
  // 只有历史别名时仍被认（兼容），但被新变量 DSH_WORKBENCH_PYTHON 覆盖时让位。
  let result = diagnosePythonEnvironment({ ...options, env: { DSH_PYTHON: dshLegacy, PATH: '' } });
  assert.equal(result.executable, dshLegacy); assert.equal(result.attempts[0].source, 'DSH_PYTHON');
  result = diagnosePythonEnvironment({ ...options, env: { DSH_WORKBENCH_PYTHON: generic, DSH_PYTHON: dshLegacy, PATH: '' } });
  assert.equal(result.executable, generic);
});
mockTest('finds optional DSH workspace runtime without a PATH Python', async t => {
  const root = fixture(t);
  for (const [platform, relative] of [['darwin', 'bin/python3'], ['linux', 'bin/python3'], ['win32', 'python.exe']]) {
    const home = path.join(root, platform);
    const file = path.join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', relative);
    executable(file, ready);
    const options = { cwd: root, homeDir: home, platform, env: { PATH: '' }, venvPaths: [] };
    const sync = diagnosePythonEnvironment(options), asyncResult = await diagnosePythonEnvironmentAsync(options);
    assert.equal(sync.executable, file); assert.equal(asyncResult.executable, file);
    assert.equal(asyncResult.attempts.at(-1).source, 'dsh-runtime');
  }
});
mockTest('rejects old Python and falls back to a supported version', t => {
  const root = fixture(t), old = path.join(root, 'old'), bin = path.join(root, 'bin');
  executable(old, `console.log(JSON.stringify({python:'3.9.20',openpyxl:'3.1.5'}));`);
  const options = { cwd: root, homeDir: root, venvPaths: [] };
  let result = diagnosePythonEnvironment({ ...options, env: { PYTHON: old, PATH: '' } });
  assert.equal(result.reason, 'unsupported-version'); assert.equal(result.attempts[0].pythonVersion, '3.9.20');
  executable(path.join(bin, 'python3'), ready);
  result = diagnosePythonEnvironment({ ...options, env: { PYTHON: old, PATH: bin } });
  assert.equal(result.ok, true); assert.equal(result.executable, 'python3');
});
mockTest('async probe yields to event loop and times out then falls back', async t => {
  const root = fixture(t), slow = path.join(root, 'slow'), bin = path.join(root, 'bin');
  executable(slow, 'setTimeout(() => {}, 10000);'); executable(path.join(bin, 'python3'), ready);
  let ticked = false;
  setTimeout(() => { ticked = true; }, 10);
  const result = await diagnosePythonEnvironmentAsync({ cwd: root, homeDir: root, venvPaths: [], env: { PYTHON: slow, PATH: bin }, timeoutMs: 1000 });
  assert.equal(ticked, true); assert.equal(result.ok, true); assert.equal(result.executable, 'python3');
  assert.equal(result.attempts[0].status, 'timeout');
});
mockTest('async probe honors abort while child is running', async t => {
  const root = fixture(t), slow = path.join(root, 'slow');
  executable(slow, 'setTimeout(() => {}, 10000);');
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  const result = await diagnosePythonEnvironmentAsync({ cwd: root, homeDir: root, venvPaths: [], env: { PYTHON: slow, PATH: '' }, timeoutMs: 5000, signal: controller.signal });
  assert.equal(result.reason, 'cancelled'); assert.equal(result.ok, false);
});
mockTest('empty output, nonexistent python and missing dependency are safe', t => {
  const root = fixture(t), empty = path.join(root, 'empty'), noPackage = path.join(root, 'no-package');
  executable(empty, ''); executable(noPackage, missing);
  const env = { PATH: '' };
  let result = diagnosePythonEnvironment({ cwd: root, homeDir: root, env, venvPaths: [] });
  assert.equal(result.reason, 'python-unavailable'); assert.equal(result.ok, false);
  result = diagnosePythonEnvironment({ cwd: root, homeDir: root, env: { ...env, PYTHON: empty }, venvPaths: [] });
  assert.equal(result.reason, 'probe-failed');
  result = diagnosePythonEnvironment({ cwd: root, homeDir: root, env: { ...env, PYTHON: noPackage }, venvPaths: [] });
  assert.equal(result.reason, 'openpyxl-unavailable'); assert.match(result.attempts[0].error, /openpyxl/);
});
