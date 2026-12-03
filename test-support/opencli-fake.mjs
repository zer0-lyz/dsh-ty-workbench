// 跨平台假 opencli：用于 report-browser 等需要在真实 spawn 路径上做单元测试的场景。
//
// 为什么需要它：产品在 Windows 上不会直接执行 `opencli.cmd`，而是经
// opencli-discovery.js 的 opencliInvocation() 校验 npm shim 并改用当前 Node 直接
// 跑包内 JS 入口（避免把任意页面 JS 交给 cmd.exe）。旧的测试夹具是无扩展名的
// `#!/bin/sh` 脚本，Windows 根本无法 spawn，导致整套测试在 Windows 上失效。
//
// 本夹具生成一棵最小但「合法」的 npm shim 目录：
//   <dir>/opencli.cmd                                  ← 标准 npm shim 文本（Windows 校验用）
//   <dir>/node_modules/@jackwener/opencli/package.json ← name/bin 符合校验
//   <dir>/node_modules/@jackwener/opencli/fake.cjs     ← 真正被执行的脚本（带 node shebang）
// macOS/Linux：bin = fake.cjs（shebang 生效，直接 spawn）。
// Windows：bin = opencli.cmd → opencliInvocation 校验通过后用 process.execPath 跑同一个 fake.cjs。
// 两端最终跑同一份 JS，行为一致，因此断言跨平台。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * @param {string} dir 夹具根目录（调用方负责 mkdtemp / 清理）
 * @param {string} script fake.cjs 的 JavaScript 源码；通过 `process.argv.slice(2)` 读取 argv
 * @param {{ platform?: NodeJS.Platform }} [options]
 * @returns {{ bin: string, entry: string, cmd: string }} bin 传给 runOpencli({ bin })
 */
export function writeFakeOpencli(dir, script, { platform = process.platform } = {}) {
  const pkgRoot = join(dir, 'node_modules', '@jackwener', 'opencli');
  mkdirSync(pkgRoot, { recursive: true });
  const entry = join(pkgRoot, 'fake.cjs');
  writeFileSync(entry, '#!/usr/bin/env node\n' + script, { mode: 0o755 });
  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: '@jackwener/opencli', version: '0.0.0-test', bin: 'fake.cjs' }));

  // npm 真实 shim 形态：`@echo off` + 两个分支都指向同一个包内入口。
  // opencliInvocation 要求恰好两处目标且相同，然后才用 process.execPath 跑该入口。
  const target = '"%~dp0\\node_modules\\@jackwener\\opencli\\fake.cjs"';
  const cmd = join(dir, 'opencli.cmd');
  writeFileSync(cmd, [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    'IF EXIST "%dp0%\\node.exe" (',
    `  SET "_prog=%dp0%\\node.exe"`,
    ') ELSE (',
    '  SET "_prog=node"',
    ')',
    `IF EXIST "%dp0%\\node.exe" (`,
    `  "%dp0%\\node.exe"  ${target} %*`,
    `) ELSE (`,
    `  node  ${target} %*`,
    `)`,
    '',
  ].join('\r\n'));
  return { bin: platform === 'win32' ? cmd : entry, entry, cmd };
}

/** 把 argv 原样逐行打到 stdout 的 fake.cjs 源码。 */
export const ECHO_ARGV_SCRIPT = 'process.stdout.write(process.argv.slice(2).join("\\n") + "\\n");\n';
