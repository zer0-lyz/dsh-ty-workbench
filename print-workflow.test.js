import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runManualWorkflow } from './export-workflow.js';
import { PRINT_SCRIPTS } from './print-scripts.js';

test('手动格式整理调用解析出的模拟脚本，不覆盖输入', async () => {
  const root = await mkdtemp(join(tmpdir(), 'print-workflow-'));
  const prior = process.env.TIANYUAN_PRINT_SKILLS_DIR;
  const previousPython = process.env.WORKBENCH_PYTHON;
  try {
    const scripts = join(root, 'skills'), script = join(scripts, PRINT_SCRIPTS.detail);
    await mkdir(dirname(script), { recursive: true });
    await writeFile(script, 'import sys\nassert sys.argv[2:] == ["--no-backup"]\n');
    process.env.TIANYUAN_PRINT_SKILLS_DIR = scripts;
    process.env.WORKBENCH_PYTHON = 'python3';
    const source = join(root, 'sample.xlsx');
    execFileSync('python3', ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr("mock.txt","example"); z.close()', source]);
    const before = await readFile(source);
    const result = await runManualWorkflow({ sourcePath: source, outputDir: root, kind: 'detail', applyFormat: true });
    assert.equal(result.successCount, 1);
    assert.deepEqual(result.results[0].stages, ['apply_format']);
    assert.deepEqual(await readFile(source), before);
    assert.deepEqual(await readFile(result.results[0].outputPath), before);
  } finally {
    if (prior === undefined) delete process.env.TIANYUAN_PRINT_SKILLS_DIR; else process.env.TIANYUAN_PRINT_SKILLS_DIR = prior;
    if (previousPython === undefined) delete process.env.WORKBENCH_PYTHON; else process.env.WORKBENCH_PYTHON = previousPython;
    await rm(root, { recursive: true, force: true });
  }
});

test('探测运行时可取消且事件循环保持响应', { skip: process.platform === 'win32', timeout: 4000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'print-probe-cancel-'));
  const prev = { skills: process.env.TIANYUAN_PRINT_SKILLS_DIR, python: process.env.DSH_WORKBENCH_PYTHON };
  try {
    const scripts = join(root, 'skills'), script = join(scripts, PRINT_SCRIPTS.detail);
    await mkdir(dirname(script), { recursive: true }); await writeFile(script, '# mock\n');
    const source = join(root, 'input.xlsx'); await writeFile(source, 'mock');
    const fake = join(root, 'python'); await writeFile(fake, '#!/bin/sh\nexec /bin/sleep 20\n', { mode: 0o755 });
    process.env.TIANYUAN_PRINT_SKILLS_DIR = scripts; process.env.DSH_WORKBENCH_PYTHON = fake;
    let cancelled = false;
    const task = runManualWorkflow({ sourcePath: source, outputDir: root, kind: 'detail', applyFormat: true, cancel: () => cancelled });
    const timer = setTimeout(() => { cancelled = true; }, 200);
    try { await assert.rejects(task, /导出已取消/); } finally { clearTimeout(timer); }
  } finally {
    if (prev.skills === undefined) delete process.env.TIANYUAN_PRINT_SKILLS_DIR; else process.env.TIANYUAN_PRINT_SKILLS_DIR = prev.skills;
    if (prev.python === undefined) delete process.env.DSH_WORKBENCH_PYTHON; else process.env.DSH_WORKBENCH_PYTHON = prev.python;
    await rm(root, { recursive: true, force: true });
  }
});

test('缺解释器或 openpyxl 时在创建输出批次前报错', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'print-missing-python-'));
  try {
    const scripts = join(root, 'skills'), script = join(scripts, PRINT_SCRIPTS.detail);
    await mkdir(dirname(script), { recursive: true });
    await writeFile(script, '# mock\n');
    const source = join(root, 'input.xlsx');
    await writeFile(source, 'mock');
    const fake = join(root, 'python');
    await writeFile(fake, '#!/bin/sh\necho \'{"python":"3.11.0","error":"No module named openpyxl"}\'\nexit 3\n', { mode: 0o755 });
    const moduleUrl = pathToFileURL(join(process.cwd(), 'export-workflow.js')).href;
    const code = `import {runManualWorkflow} from ${JSON.stringify(moduleUrl)}; try { await runManualWorkflow({sourcePath:process.env.SOURCE,outputDir:process.env.HOME,kind:'detail',applyFormat:true}); process.exit(2); } catch(e) { console.log(e.message); }`;
    const env = { HOME: root, PATH: '', TIANYUAN_PRINT_SKILLS_DIR: scripts, SOURCE: source };
    const noPython = execFileSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8' });
    assert.match(noPython, /未找到可用的 Python 3\.10\+/);
    const noDependency = execFileSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...env, WORKBENCH_PYTHON: fake }, encoding: 'utf8' });
    assert.match(noDependency, /未找到安装了 openpyxl/);
    const { readdir } = await import('node:fs/promises');
    assert.ok(!(await readdir(root)).some(name => name.startsWith('manual-workflow-')));
  } finally { await rm(root, { recursive: true, force: true }); }
});
