import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, symlink, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishMcpReport } from './index.js';

test('MCP 报告发布限制文件名且绝不覆盖现有文件或符号链接', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-report-publish-'));
  try {
    const dir = join(root, 'out'); await mkdir(dir);
    const outside = join(root, 'outside.docx'); await writeFile(outside, 'protected');
    for (const name of ['../outside.docx', '/tmp/escape.docx', '..\\outside.docx', 'C:\\outside.docx', 'bad\u0000.docx', 'NUL.docx', 'file.docx ']) {
      await assert.rejects(publishMcpReport(dir, name, Buffer.from('attack')), /文件名不合法/);
    }
    assert.equal(await readFile(outside, 'utf8'), 'protected');
    assert.deepEqual(await readdir(dir), []);

    await writeFile(join(dir, 'report.docx'), 'existing');
    await symlink(outside, join(dir, 'report-2.docx'));
    await symlink(outside, join(dir, 'report-3.docx.part'));
    const result = await publishMcpReport(dir, 'report.docx', Buffer.from('new'));
    assert.equal(result, join(dir, 'report-3.docx'));
    assert.equal(await readFile(result, 'utf8'), 'new');
    assert.equal(await readFile(join(dir, 'report.docx'), 'utf8'), 'existing');
    assert.equal(await readFile(outside, 'utf8'), 'protected');
    assert.deepEqual((await readdir(dir)).sort(), ['report-2.docx', 'report-3.docx', 'report-3.docx.part', 'report.docx'].sort());

    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => publishMcpReport(dir, 'parallel.docx', Buffer.from(String(i)))));
    assert.equal(new Set(results).size, 8);
    assert.deepEqual((await Promise.all(results.map(p => readFile(p, 'utf8')))).sort(), ['0','1','2','3','4','5','6','7']);
  } finally { await rm(root, { recursive: true, force: true }); }
});
