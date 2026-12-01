// 所有输入和 Python 脚本均为临时合成数据，不访问真实工作簿。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { dataToolsRoutes } from './data-tools.js';

const root = await mkdtemp(join(tmpdir(), 'dt-link-test-'));
const script = join(root, 'skills/asset-link-restore/scripts/restore_links.py');
await mkdir(dirname(script), { recursive: true });
await writeFile(script, `import os, sys
p = sys.argv[1]
stem = os.path.splitext(p)[0]
content = open(p, 'rb').read()
if content == b'fail': sys.exit(7)
if content == b'missing': sys.exit(0)
with open(stem + '_链接恢复.xlsx', 'wb') as f:
    f.write(b'' if content == b'empty' else b'RESTORED:' + content)
`);
const previous = process.env.DSH_DT_TOOLBOX;
process.env.DSH_DT_TOOLBOX = root;
after(async () => { if (previous === undefined) delete process.env.DSH_DT_TOOLBOX; else process.env.DSH_DT_TOOLBOX = previous; await rm(root, { recursive: true, force: true }); });
const routes = dataToolsRoutes('/api/workbench');
const route = (p) => routes.find(r => r.path === '/api/workbench/dt/' + p);
async function run(inputPaths, outputMode = 'copy_in_source', outputDirectory) {
  const response = await route('link-restore/run').fetch(new Request('http://localhost/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ inputPaths, outputMode, outputDirectory }) }));
  const start = await response.json();
  if (!start.ok) return { start, status: response.status };
  for (let i = 0; i < 200; i++) {
    const task = await (await route('link-restore/status').fetch()).json();
    if (task.task.status !== 'running') return { task: task.task };
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('mock task timed out');
}

test('使用独立生成物而非 staging，保留源文件并清理临时目录', async () => {
  const dir = join(root, 'success'); await mkdir(dir);
  const source = join(dir, '明细.xlsx'); await writeFile(source, 'original');
  const { task } = await run([source]);
  assert.equal(task.status, 'done');
  assert.equal(task.result.results[0].outputPath, join(dir, '明细-链接恢复.xlsx'));
  assert.equal(await readFile(source, 'utf8'), 'original');
  assert.equal(await readFile(join(dir, '明细-链接恢复.xlsx'), 'utf8'), 'RESTORED:original');
  assert.deepEqual((await readdir(dir)).sort(), ['明细-链接恢复.xlsx', '明细.xlsx'].sort());
});

test('指定目录、失败与冲突不覆盖源文件或伪报成功', async () => {
  const dir = join(root, 'errors'); const out = join(root, 'out'); await mkdir(dir); await mkdir(out);
  for (const value of ['missing', 'empty', 'fail']) {
    const source = join(dir, value + '.xlsx'); await writeFile(source, value);
    const { task } = await run([source], 'new_directory', out);
    assert.equal(task.status, 'failed'); assert.equal(task.result.results[0].ok, false);
    assert.equal(await readFile(source, 'utf8'), value);
  }
  const source = join(dir, 'safe.xlsx'); await writeFile(source, 'source');
  const rejected = await run([source], 'overwrite'); assert.equal(rejected.status, 400);
  const target = join(out, 'safe-链接恢复.xlsx'); await writeFile(target, 'existing');
  const { task } = await run([source], 'new_directory', out);
  assert.equal(task.status, 'failed'); assert.equal(task.result.results[0].ok, false);
  assert.equal(await readFile(source, 'utf8'), 'source'); assert.equal(await readFile(target, 'utf8'), 'existing');
  assert.deepEqual(await readdir(out), ['safe-链接恢复.xlsx']);
});

test('缺少工具箱脚本时尝试随包恢复脚本，不伪报无效输入成功', async () => {
  const empty = join(root, 'empty-toolbox'); await mkdir(join(empty, 'skills'), { recursive: true });
  const source = join(root, 'invalid.xlsx'); await writeFile(source, 'not a workbook');
  process.env.DSH_DT_TOOLBOX = empty;
  try {
    const result = await run([source]);
    assert.ok(result.task, '随包脚本应能启动任务');
    assert.equal(result.task.status, 'failed');
    assert.equal(result.task.result.results[0].ok, false);
    assert.equal(await readFile(source, 'utf8'), 'not a workbook');
  } finally { process.env.DSH_DT_TOOLBOX = root; }
});

test('三个未实现的数据源返回准确说明', async () => {
  for (const mod of ['anjuke', 'auction', 'lease']) {
    const response = await route(mod + '/run').fetch();
    assert.equal(response.status, 503);
    const payload = await response.json();
    assert.equal(payload.code, 'DT_BROWSER_DRIVER_MISSING');
    assert.match(payload.error, /当前插件尚未实现该数据源/);
  }
});
