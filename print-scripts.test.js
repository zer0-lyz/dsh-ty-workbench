import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PRINT_SCRIPTS, resolvePrintScripts } from './print-scripts.js';

test('按已选步骤在同一资源目录解析，支持覆盖、包内和兼容位置', async () => {
  const root = await mkdtemp(join(tmpdir(), 'print-resolver-'));
  const home = join(root, 'home'), packageDir = join(root, 'package');
  const explicit = join(root, 'override'), bundled = join(packageDir, 'resources', 'print-format-skills');
  const local = join(root, 'local'), windows = join(local, 'AppraisalToolbox', 'skills');
  const legacy = join(home, '.tianyuan-workbench', 'dependencies', '天源评估系统', 'print-format-skills');
  const project = join(home, 'Projects', 'tianyuan-workbench-release-20261001', 'skills');
  async function install(dir, ...scripts) {
    for (const script of scripts) { const file = join(dir, script); await mkdir(dirname(file), { recursive: true }); await writeFile(file, '# mock\n'); }
  }
  const options = { kind: 'detail', restore: false, format: true, env: { TIANYUAN_PRINT_SKILLS_DIR: explicit, LOCALAPPDATA: local }, home, packageDir };
  try {
    await assert.rejects(resolvePrintScripts(options), /未找到所需处理脚本/);
    await install(project, PRINT_SCRIPTS.detail);
    assert.equal((await resolvePrintScripts(options)).root, project);
    await install(legacy, PRINT_SCRIPTS.detail);
    assert.equal((await resolvePrintScripts(options)).root, legacy);
    await install(windows, PRINT_SCRIPTS.detail);
    assert.equal((await resolvePrintScripts(options)).root, windows);
    await install(bundled, PRINT_SCRIPTS.detail);
    assert.equal((await resolvePrintScripts(options)).root, windows);
    await install(explicit, PRINT_SCRIPTS.detail);
    assert.equal((await resolvePrintScripts(options)).root, explicit);
    await install(bundled, PRINT_SCRIPTS.restore);
    assert.equal((await resolvePrintScripts({ ...options, restore: true })).root, bundled);
    assert.equal((await resolvePrintScripts({ ...options, restore: true, format: false })).root, bundled);
    await install(explicit, PRINT_SCRIPTS.declare);
    assert.equal((await resolvePrintScripts({ ...options, kind: 'declare' })).root, explicit);
    // A declaration script in one tree and its base in another is insufficient.
    const isolated = join(root, 'isolated');
    await install(isolated, PRINT_SCRIPTS.declare);
    await assert.rejects(resolvePrintScripts({ ...options, kind: 'declare', env: { TIANYUAN_PRINT_SKILLS_DIR: isolated }, home: join(root, 'empty-home'), packageDir: join(root, 'empty-package') }), /adjust_appraisal_detail_print/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
