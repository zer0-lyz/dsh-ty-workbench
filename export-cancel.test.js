// 导出任务终止（cancel）回归测试（不联网、不碰真实 Cookie）：
//   1) cancel 路由对未知 jobId → 404，不误伤任何任务
//   2) runManualWorkflow cancel: () => true → 抛「导出已取消」，不启动任何子进程
//   3) cancel/onSpawn 类型错误被拒绝
//   4) 手动整理路由 + 慢速 python（WORKBENCH_PYTHON stub）→ 中途 cancel：
//      响应 400「导出已取消」，进度快照保留 cancelled，再次 cancel 返回 404
//   5) 正常完成的任务：进度快照被删除（不残留）
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diagnosePythonEnvironmentAsync } from './python-environment.js';

const fakeSkillsRoot = mkdtempSync(join(tmpdir(), "ty-cancel-skills-"));
const priorSkills = process.env.TIANYUAN_PRINT_SKILLS_DIR;
const formatterFiles = [
  'appraisal-detail-print-format/scripts/adjust_appraisal_detail_print.py',
  'appraisal-declaration-print-format/scripts/adjust_appraisal_declaration_print.py',
];
for (const file of formatterFiles) {
  const path = join(fakeSkillsRoot, file);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, '# mock\n');
}
const pythonEnvironment = await diagnosePythonEnvironmentAsync({ timeoutMs: 1000 });
const pythonSkipReason = pythonEnvironment.ok ? false : 'Python >=3.10 with openpyxl is required for the subprocess export tests';
// 用真实解释器生成一个最小合法 xlsx（zipfile 校验需要），跨平台且不依赖手写二进制。
let minimalXlsx = null;
if (pythonEnvironment.ok) {
  const { execFileSync } = await import('node:child_process');
  const py = pythonEnvironment.executable;
  minimalXlsx = execFileSync(py, ['-c', 'import io,sys,openpyxl\nb=io.BytesIO()\nw=openpyxl.Workbook()\nw.save(b)\nsys.stdout.buffer.write(b.getvalue())'], { maxBuffer: 1 << 20 });
}
process.env.TIANYUAN_PRINT_SKILLS_DIR = fakeSkillsRoot;
after(() => {
  if (priorSkills === undefined) delete process.env.TIANYUAN_PRINT_SKILLS_DIR; else process.env.TIANYUAN_PRINT_SKILLS_DIR = priorSkills;
  rmSync(fakeSkillsRoot, { recursive: true, force: true });
});

const realFetch = globalThis.fetch;
globalThis.fetch = async () => ({ status: 200, text: async () => '{"code":200,"data":[]}', headers: new Map([['content-type','application/json']]) });
after(() => { globalThis.fetch = realFetch; });

const routes = [];
const mod = await import('./index.js');
mod.apply({
  connection: { fetch: { register: (r) => { routes.push(r); return () => {}; } } },
  logger: { warn: () => {}, info: () => {} },
  effect: (fn) => fn(),
});

const manualRoute = routes.find(r => r.path === '/api/workbench/ty/export/manual');
const cancelRoute = routes.find(r => r.path === '/api/workbench/ty/export/cancel');
const progressRoute = routes.find(r => r.path === '/api/workbench/ty/export/progress');
assert.ok(manualRoute && cancelRoute && progressRoute, 'manual/cancel/progress 路由均已注册');
const wf = await import('./export-workflow.js');

const req = (route, body) => route.fetch({ json: async () => body, url: 'http://127.0.0.1/x' });
const getProgress = async jobId => (await progressRoute.fetch({ json: async () => null, url: 'http://127.0.0.1/x?jobId=' + jobId })).json();
const jsonRes = async p => { const r = await p; return { status: r.status, body: await r.json() }; };

test('cancel 路由：未知 jobId 返回 404', async () => {
  const r = await jsonRes(req(cancelRoute, { jobId: 'no-such-job' }));
  assert.equal(r.status, 404);
  assert.equal(r.body.ok, false);
});

test('runManualWorkflow：cancel 为函数且返回 true → 抛「导出已取消」且不启动子进程', async () => {
  const outRoot = mkdtempSync(join(tmpdir(), 'ty-cancel-'));
  const outDir = join(outRoot, 'out');
  mkdirSync(outDir);
  const src = join(outRoot, 'a.xlsx');
  writeFileSync(src, 'not-a-real-xlsx-but-lstat-only');   // cancel 在任何脚本运行前触发
  let spawned = 0;
  await assert.rejects(
    wf.runManualWorkflow({
      sourcePath: src, outputDir: outDir, kind: 'declare', applyFormat: true,
      cancel: () => true,
      onSpawn: () => { spawned += 1; },
    }),
    /导出已取消/,
  );
  assert.equal(spawned, 0, '取消生效前不应启动任何子进程');
  rmSync(outRoot, { recursive: true, force: true });
});

test('runManualWorkflow：cancel/onSpawn 类型错误被拒绝', async () => {
  const outRoot = mkdtempSync(join(tmpdir(), 'ty-cancel-type-'));
  await assert.rejects(
    wf.runManualWorkflow({ sourcePath: join(outRoot, 'a.xlsx'), outputDir: outRoot, kind: 'detail', restoreFormulas: true, cancel: 'yes' }),
    /cancel 必须是函数/,
  );
  await assert.rejects(
    wf.runManualWorkflow({ sourcePath: join(outRoot, 'a.xlsx'), outputDir: outRoot, kind: 'detail', restoreFormulas: true, onSpawn: 1 }),
    /onSpawn 必须是函数/,
  );
  rmSync(outRoot, { recursive: true, force: true });
});

// 真实解释器 + 可移植的临时 formatter 脚本：Windows 不能执行无扩展名的 shebang 假 python，
// 所以改为「真实 Python 做 -c 探测 + 指向慢/快脚本的 TIANYUAN_PRINT_SKILLS_DIR」。
const slowSkillsRoot = mkdtempSync(join(tmpdir(), 'ty-slow-skills-'));
for (const file of formatterFiles) {
  const path = join(slowSkillsRoot, file);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, 'import time\ntime.sleep(30)\n');
}
const fastSkillsRoot = mkdtempSync(join(tmpdir(), 'ty-fast-skills-'));
for (const file of formatterFiles) {
  const path = join(fastSkillsRoot, file);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, 'import sys\nsys.exit(0 if "--skip-fill" in sys.argv or "--no-backup" in sys.argv else 2)\n');
}

test('手动整理路由 + 慢速 python：中途 cancel → 400 已取消、进度保留 cancelled、可重复终止返回 404', { timeout: 60000, skip: pythonSkipReason }, async () => {
  const realPython = process.env.WORKBENCH_PYTHON;
  const realSkills = process.env.TIANYUAN_PRINT_SKILLS_DIR;
  process.env.WORKBENCH_PYTHON = pythonEnvironment.executable;
  process.env.TIANYUAN_PRINT_SKILLS_DIR = slowSkillsRoot;
  try {
    const outRoot = mkdtempSync(join(tmpdir(), 'ty-cancel-e2e-'));
    const outDir = join(outRoot, 'out');
    mkdirSync(outDir);
    const srcDir = join(outRoot, 'src');
    mkdirSync(srcDir);
    writeFileSync(join(srcDir, 'b1.xlsx'), 'slow-1');
    writeFileSync(join(srcDir, 'b2.xlsx'), 'slow-2');   // 两份文件：第 1 份被杀后循环顶部取消，抛「导出已取消」

    const jobId = 'cancel-e2e-01';
    const pending = jsonRes(req(manualRoute, { jobId, sourcePath: srcDir, outputDir: outDir, kind: 'declare', applyFormat: true }));
    await new Promise(r => setTimeout(r, 2000));   // 等第 1 份进入处理循环
    const progBefore = await getProgress(jobId);
    assert.equal(progBefore.stage, 'process', '取消前应处于处理阶段');

    const cancelStarted = Date.now();
    const c = await jsonRes(req(cancelRoute, { jobId }));
    assert.equal(c.status, 200);
    assert.equal(c.body.ok, true);

    const done = await pending;   // jsonRes 已在创建 pending 时完成解析
    assert.ok(Date.now() - cancelStarted < 10000, '取消后应及时结束子进程');
    assert.equal(done.status, 400);
    assert.match(done.body.error, /导出已取消/);

    const prog = await getProgress(jobId);
    assert.equal(prog.stage, 'cancelled');
    assert.equal(prog.msg, '已取消');

    const again = await jsonRes(req(cancelRoute, { jobId }));
    assert.equal(again.status, 404);

    rmSync(outRoot, { recursive: true, force: true });
  } finally {
    if (realPython === undefined) delete process.env.WORKBENCH_PYTHON; else process.env.WORKBENCH_PYTHON = realPython;
    if (realSkills === undefined) delete process.env.TIANYUAN_PRINT_SKILLS_DIR; else process.env.TIANYUAN_PRINT_SKILLS_DIR = realSkills;
  }
});

test('正常完成的任务：进度快照被删除', { timeout: 60000, skip: pythonSkipReason }, async () => {
  // 即退 formatter 脚本：所有 run 调用立即成功（declare+applyFormat 不校验产出物，走完整收尾）。
  const realPython = process.env.WORKBENCH_PYTHON;
  const realSkills = process.env.TIANYUAN_PRINT_SKILLS_DIR;
  process.env.WORKBENCH_PYTHON = pythonEnvironment.executable;
  process.env.TIANYUAN_PRINT_SKILLS_DIR = fastSkillsRoot;
  try {
    const outRoot = mkdtempSync(join(tmpdir(), 'ty-ok-e2e-'));
    const outDir = join(outRoot, 'out');
    mkdirSync(outDir);
    const src = join(outRoot, 'c.xlsx');
    // 产品在格式整理后会用 zipfile 校验产出物，所以给一个真实（最小）的 xlsx 字节流。
    writeFileSync(src, minimalXlsx);
    const jobId = 'ok-e2e-0001';
    const r = await jsonRes(req(manualRoute, { jobId, sourcePath: src, outputDir: outDir, kind: 'declare', applyFormat: true }));
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.deepEqual(await getProgress(jobId), { stage: 'unknown' }, '完成的任务应删除进度快照');
    rmSync(outRoot, { recursive: true, force: true });
  } finally {
    if (realPython === undefined) delete process.env.WORKBENCH_PYTHON; else process.env.WORKBENCH_PYTHON = realPython;
    if (realSkills === undefined) delete process.env.TIANYUAN_PRINT_SKILLS_DIR; else process.env.TIANYUAN_PRINT_SKILLS_DIR = realSkills;
  }
});
