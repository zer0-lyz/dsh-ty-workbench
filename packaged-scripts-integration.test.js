import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { diagnosePythonEnvironmentAsync } from './python-environment.js';

const source = dirname(fileURLToPath(import.meta.url));
function run(command, args, options) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 30000, ...options });
  assert.equal(result.status, 0, `${command}: ${result.error || ''}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

test('实际 npm 包中的脚本在隔离 HOME 使用合成工作簿处理', { timeout: 60000 }, async t => {
  const python = await diagnosePythonEnvironmentAsync();
  if (!python.ok) return t.skip('缺少可用的 Python 与 openpyxl，不能执行工作簿冒烟');
  const tmp = mkdtempSync(join(tmpdir(), 'workbench-package-integration-'));
  try {
    const home = join(tmp, 'home'), install = join(tmp, 'install');
    mkdirSync(home); mkdirSync(install);
    const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'), PYTHONDONTWRITEBYTECODE: '1' };
    for (const name of ['TIANYUAN_PRINT_SKILLS_DIR', 'TIANYUAN_RUNTIME_DIR', 'DSH_DT_TOOLBOX', 'LOCALAPPDATA', 'DSH_HOME', 'DSH_WORKBENCH_PYTHON', 'WORKBENCH_PYTHON', 'PYTHONPATH', 'PYTHONHOME']) delete env[name];
    const [pack] = JSON.parse(run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', tmp], { cwd: source, env }));
    run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', install, join(tmp, pack.filename)], { cwd: install, env });
    const pkg = join(install, 'node_modules', '@zer0_y', 'dsh-ty-workbench');
    run('npm', ['run', 'check'], { cwd: pkg, env });
    copyFileSync(join(source, 'mit-scripts-smoke.test.py'), join(pkg, 'mit-scripts-smoke.test.py'));
    run(python.executable, ['mit-scripts-smoke.test.py'], { cwd: pkg, env });
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});
