// report-browser.js 单元测试
// 只测纯逻辑部分（不打真实浏览器、不碰网络）：
//  - opencli 可执行文件解析
//  - opencli 输出里剥出 JSON（它常在 JSON 后面跟升级提示）
//  - 参数与 URL 拼装
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveOpencliBin, runOpencli, evalInPage } from './report-browser.js';
import { writeFakeOpencli } from './test-support/opencli-fake.mjs';

test('resolveOpencliBin: 找不到时返回 null 而不是抛错', () => {
  const saved = process.env.PATH;
  try {
    // 把候选路径都指向不存在的位置：PATH 清空 + HOME 指向临时目录
    process.env.PATH = '/nonexistent-bin';
    const got = resolveOpencliBin();
    // 允许返回 'opencli' 或 null，但绝不能抛异常
    assert.ok(got === null || typeof got === 'string');
  } finally {
    process.env.PATH = saved;
  }
});

test('runOpencli: 给定 bin 时直接执行并把输出原样返回', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rb-test-'));
  try {
    const { bin } = writeFakeOpencli(dir, 'process.stdout.write(JSON.stringify({ ok: true }) + "\\n");\n');
    const out = await runOpencli(['--version'], { bin, timeout: 5000 });
    assert.equal(out.code, 0);
    assert.match(out.stdout, /"ok":true/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runOpencli: 可执行文件不存在时返回错误码而不是抛异常', async () => {
  const out = await runOpencli(['--version'], { bin: '/definitely/not/here/opencli', timeout: 3000 });
  assert.equal(out.code, -1);
  assert.match(out.stderr, /ENOENT|not|No such/i);
});

test('runOpencli: 超时会杀掉子进程并返回 -2', async () => {
  // 用假 opencli 自己睡 10 秒（跨平台，不依赖系统 `sleep` 命令），300ms 超时后应被杀并返回 -2。
  const dir = mkdtempSync(join(tmpdir(), 'rb-test-'));
  try {
    const { bin } = writeFakeOpencli(dir, 'setTimeout(() => {}, 10000);\n');
    const t0 = Date.now();
    const out = await runOpencli(['browser', 'x', 'wait', 'time', '999'], { bin, timeout: 300 });
    assert.equal(out.code, -2);
    assert.match(out.stderr, /OPENCLI_TIMEOUT/);
    assert.ok(Date.now() - t0 < 5000, '超时应及时返回，而不是等子进程自然结束');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('evalInPage: 非零退出码时抛 OPENCLI_EVAL_FAILED 并带 detail', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rb-test-'));
  try {
    const { bin } = writeFakeOpencli(dir, 'process.stderr.write("bound_tab_mutation_blocked\\n"); process.exit(1);\n');
    await assert.rejects(
      () => evalInPage('1+1', { bin, timeout: 5000 }),
      (err) => {
        assert.equal(err.message, 'OPENCLI_EVAL_FAILED');
        assert.match(String(err.detail), /bound_tab_mutation_blocked/);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('evalInPage: 成功时把 stdout 原样返回（去掉尾部空白）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rb-test-'));
  try {
    const { bin } = writeFakeOpencli(dir, 'process.stdout.write("[{\\\"id\\\":\\\"1\\\"}]\\n\\n");\n');
    const out = await evalInPage('1+1', { bin, timeout: 5000 });
    assert.equal(out, '[{"id":"1"}]');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isBridgeDown 不导出内部函数，但 BRIDGE_DISCONNECTED 语义由 openTyHost 抛出', async () => {
  // 直接验证：桥接断连时 openTyHost 应以 BRIDGE_DISCONNECTED 快速失败，
  // 而不是把 opencli 的原始重试超时（90s+）抛给上层。
  const { openTyHost } = await import('./report-browser.js');
  const dir = mkdtempSync(join(tmpdir(), 'rb-test-'));
  try {
    // 模拟扩展未连接：get url 成功返回空（未绑定），open 报 bridge 未连
    const { bin } = writeFakeOpencli(dir, `
      const a = process.argv.slice(2).join(' ');
      if (a.includes('get url')) { process.stdout.write(''); process.exit(0); }
      if (/\bopen\b/.test(a)) { process.stderr.write('✖  Browser Bridge extension not connected\n'); process.exit(1); }
      process.exit(0);
    `);
    await assert.rejects(
      () => openTyHost('110804796309505', { bin }),
      (err) => {
        assert.equal(err.message, 'BRIDGE_DISCONNECTED');
        assert.match(String(err.detail), /OpenCLI|chrome:\/\/extensions/);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bridgeHealth: 扩展已连接时返回 ok', async () => {
  const { bridgeHealth } = await import('./report-browser.js');
  const dir = mkdtempSync(join(tmpdir(), 'rb-test-'));
  try {
    const { bin } = writeFakeOpencli(dir, `
      process.stdout.write([
        '[OK] Daemon: running on port 19825',
        '[OK] Extension: connected (v1.0.27)',
        '[OK] Connectivity: connected in 0.4s',
        '',
      ].join('\\n'));
      process.exit(0);
    `);
    const h = await bridgeHealth({ bin });
    assert.equal(h.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bridgeHealth: 扩展未连接时返回 ok:false 并带说明', async () => {
  const { bridgeHealth } = await import('./report-browser.js');
  const dir = mkdtempSync(join(tmpdir(), 'rb-test-'));
  try {
    const { bin } = writeFakeOpencli(dir, `
      process.stdout.write('[OK] Daemon: running on port 19825\\n[MISSING] Extension: not connected\\n');
      process.exit(0);
    `);
    const h = await bridgeHealth({ bin });
    assert.equal(h.ok, false);
    assert.match(String(h.detail), /扩展未连接/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recoverBridgeNow: daemon 重启后扩展连上则报成功，并给出耗时', async () => {
  const { recoverBridgeNow } = await import('./report-browser.js');
  const dir = mkdtempSync(join(tmpdir(), 'rb-test-'));
  try {
    // restart 成功；第一次 doctor 仍 not connected，第二次起 connected（模拟重连延迟）。状态存文件以跨平台。
    const state = join(dir, 'n.txt');
    writeFileSync(state, '0');
    const { bin } = writeFakeOpencli(dir, `
      const fs = require('node:fs');
      const a = process.argv.slice(2);
      if (a[0] === 'daemon') { process.stdout.write('Daemon restarted on port 19825\\n'); process.exit(0); }
      if (a[0] === 'doctor') {
        const n = parseInt(fs.readFileSync(${JSON.stringify(state)}, 'utf8'), 10) + 1;
        fs.writeFileSync(${JSON.stringify(state)}, String(n));
        process.stdout.write(n < 2 ? '[MISSING] Extension: not connected\\n' : '[OK] Extension: connected (v1.0.27)\\n');
        process.exit(0);
      }
      process.exit(0);
    `);
    const r = await recoverBridgeNow({ bin });
    assert.equal(r.ok, true);
    assert.ok(r.ms >= 500, 'should report elapsed ms');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
