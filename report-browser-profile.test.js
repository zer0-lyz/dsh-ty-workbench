// report-browser.js 的 profile 透传 专项测试
// 只测纯逻辑（参数拼装），不打真实浏览器、不碰网络。
// 核心断言：runOpencli 指定 profile 时，把 --profile 插到 browser 子命令之前，
// 让 opencli 的 ROOT_VALUE_FLAGS 能正确识别（否则 profile 会被当成 browser 的 session 位置参数）。
//
// 跨平台说明（修复 Windows 上必然失败的问题）：
//   原实现用 writeFileSync('#!/bin/sh\n...') + chmodSync(0o755) 造一个 POSIX 可执行脚本。
//   Windows 既没有 shebang 解释机制，spawn 也要求 .exe/.cmd 扩展名 —— 该文件必然 ENOENT，
//   runOpencli 返回 code -1，三条断言全部 -1 !== 0 失败。
//   改为造真实 npm 全局包布局：
//     <tmp>/node_modules/@jackwener/opencli/(package.json + dist/src/main.js)
//     <tmp>/opencli.cmd                        （Win：npm 6 形态 shim）
//     <tmp>/opencli                            （POSIX：可执行脚本）
//   这样既跨平台，又顺带覆盖了 opencliInvocation 的真实解析路径。
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runOpencli } from './report-browser.js';

const WIN = process.platform === 'win32';

// 打印收到的 argv（每个参数一行，避免空格干扰）
const ECHO_JS = 'process.stdout.write(process.argv.slice(2).join("\\n") + "\\n");\n';

/** 造一个能被 opencliInvocation 正确解析的 npm 全局包布局，返回 bin 路径。 */
function makeFakeOpencli(root) {
  const pkgDir = join(root, 'node_modules', '@jackwener', 'opencli');
  mkdirSync(join(pkgDir, 'dist', 'src'), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
    name: '@jackwener/opencli', version: '0.0.0-test', bin: { opencli: 'dist/src/main.js' },
  }));
  writeFileSync(join(pkgDir, 'dist', 'src', 'main.js'), ECHO_JS);
  if (WIN) {
    // npm 6 / 手工改写的经典 shim 形态
    const shim = join(root, 'opencli.cmd');
    writeFileSync(shim, [
      '@echo off',
      '@IF EXIST "%~dp0\\node.exe" (',
      '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@jackwener\\opencli\\dist\\src\\main.js" %*',
      ') ELSE (',
      '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
      '  node  "%~dp0\\node_modules\\@jackwener\\opencli\\dist\\src\\main.js" %*',
      ')',
      '',
    ].join('\r\n'));
    return shim;
  }
  const shim = join(root, 'opencli');
  writeFileSync(shim, '#!/bin/sh\nexec "' + process.execPath + '" "$(dirname "$0")/node_modules/@jackwener/opencli/dist/src/main.js" "$@"\n');
  chmodSync(shim, 0o755);
  return shim;
}

test('runOpencli: 指定 profile 时 --profile 必须插在 browser 子命令之前', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rbp-'));
  try {
    const bin = makeFakeOpencli(dir);
    const out = await runOpencli(['browser', 'dsh', 'get', 'url'], { bin, profile: 'work', timeout: 10000 });
    assert.equal(out.code, 0, 'stderr: ' + out.stderr);
    const argv = out.stdout.trim().split('\n').filter(Boolean);
    // 前两个参数必须是 --profile 与其值，且位于 browser 之前
    assert.equal(argv[0], '--profile');
    assert.equal(argv[1], 'work');
    assert.equal(argv[2], 'browser');
    assert.deepEqual(argv.slice(3), ['dsh', 'get', 'url']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runOpencli: 未指定 profile 时不插入 --profile，argv 原样传递', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rbp-'));
  try {
    const bin = makeFakeOpencli(dir);
    const out = await runOpencli(['browser', 'dsh', 'get', 'url'], { bin, timeout: 10000 });
    assert.equal(out.code, 0, 'stderr: ' + out.stderr);
    const argv = out.stdout.trim().split('\n').filter(Boolean);
    assert.deepEqual(argv, ['browser', 'dsh', 'get', 'url']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runOpencli: 非 browser 子命令不插入 --profile（避免污染其它命令）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rbp-'));
  try {
    const bin = makeFakeOpencli(dir);
    const out = await runOpencli(['doctor'], { bin, profile: 'work', timeout: 10000 });
    assert.equal(out.code, 0, 'stderr: ' + out.stderr);
    const argv = out.stdout.trim().split('\n').filter(Boolean);
    assert.deepEqual(argv, ['doctor']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
