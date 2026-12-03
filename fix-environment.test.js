import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEnvironmentFix } from './fix-environment.js';

// 这些用例只验证「分流 / 失败语义 / 取消」，不真的去 pip / npm 装东西。
// 通过临时 HOME（隔离 ~/.dsh/workbench-venv 与 ~/.local/bin/~/.npm-global/bin）+ 空 PATH
// + 不存在的 ComSpec / 强制基础解释器，让两条分支都走到可控的失败路径，全程无网络副作用。

// Windows 上 os.homedir() 读 USERPROFILE（HOMEDRIVE+HOMEPATH 作回退），不读 HOME。
// 只改 HOME 会让 VENV_DIR() 仍指向真实 ~/.dsh/workbench-venv，隔离形同虚设：
// 一旦本机真有可用的 venv，fixPython 会直接走「已就绪」短路，用例就再也测不到 python-unavailable。
const HOME_KEYS = ['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH'];

function isolateHome() {
  const home = mkdtempSync(join(tmpdir(), 'fixenv-home-'));
  const old = { PATH: process.env.PATH, DSH_HOME: process.env.DSH_HOME, DSH_WORKBENCH_PYTHON: process.env.DSH_WORKBENCH_PYTHON, WORKBENCH_PYTHON: process.env.WORKBENCH_PYTHON, PYTHON: process.env.PYTHON, DSH_WORKBENCH_BASE_PYTHON: process.env.DSH_WORKBENCH_BASE_PYTHON, ComSpec: process.env.ComSpec };
  for (const k of HOME_KEYS) old[k] = process.env[k];
  for (const k of HOME_KEYS) process.env[k] = home;
  process.env.PATH = '';
  delete process.env.DSH_HOME;
  delete process.env.DSH_WORKBENCH_PYTHON;
  delete process.env.WORKBENCH_PYTHON;
  delete process.env.PYTHON;
  delete process.env.DSH_WORKBENCH_BASE_PYTHON;
  return { home, old };
}

function restoreHome({ old, home }) {
  for (const k of [...HOME_KEYS, 'PATH', 'DSH_HOME', 'DSH_WORKBENCH_PYTHON', 'WORKBENCH_PYTHON', 'PYTHON', 'DSH_WORKBENCH_BASE_PYTHON', 'ComSpec']) {
    if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k];
  }
  rmSync(home, { recursive: true, force: true });
}

test('runEnvironmentFix aborts cleanly when signal is already aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  const r = await runEnvironmentFix({ targets: ['python', 'opencli'], signal: controller.signal });
  assert.equal(r.python && r.python.ok, false);
  assert.equal(r.opencli && r.opencli.ok, false);
});

test('runEnvironmentFix reports python-unavailable when no interpreter exists', async () => {
  const iso = isolateHome();
  try {
    process.env.DSH_WORKBENCH_BASE_PYTHON = '/nonexistent/no-such-python';
    const r = await runEnvironmentFix({ targets: ['python'], signal: undefined });
    assert.equal(r.python.ok, false);
    assert.equal(r.python.reason, 'python-unavailable');
  } finally {
    restoreHome(iso);
  }
});

test('runEnvironmentFix returns ok:false for opencli when npm is unavailable', async () => {
  const iso = isolateHome();
  try {
    if (process.platform === 'win32') process.env.ComSpec = 'C:\\nonexistent\\cmd.exe';
    const r = await runEnvironmentFix({ targets: ['opencli'], signal: undefined });
    assert.equal(r.opencli.ok, false);
    assert.ok(['npm-unavailable', 'npm-failed'].includes(r.opencli.reason));
  } finally {
    restoreHome(iso);
  }
});
