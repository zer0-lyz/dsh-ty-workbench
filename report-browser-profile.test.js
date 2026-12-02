// report-browser.js 的 profile 透传 专项测试
// 只测纯逻辑（参数拼装），不打真实浏览器、不碰网络。
// 核心断言：runOpencli 指定 profile 时，把 --profile 插到 browser 子命令之前，
// 让 opencli 的 ROOT_VALUE_FLAGS 能正确识别（否则 profile 会被当成 browser 的 session 位置参数）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runOpencli } from './report-browser.js';

test('runOpencli: 指定 profile 时 --profile 必须插在 browser 子命令之前', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rbp-'));
  try {
    const bin = join(dir, 'opencli');
    // fake 把收到的全部 argv 原样打出来（每个参数单独一行，避免空格干扰）
    writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    chmodSync(bin, 0o755);

    const out = await runOpencli(['browser', 'dsh', 'get', 'url'], { bin, profile: 'work', timeout: 5000 });
    assert.equal(out.code, 0);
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
    const bin = join(dir, 'opencli');
    writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    chmodSync(bin, 0o755);

    const out = await runOpencli(['browser', 'dsh', 'get', 'url'], { bin, timeout: 5000 });
    assert.equal(out.code, 0);
    const argv = out.stdout.trim().split('\n').filter(Boolean);
    assert.deepEqual(argv, ['browser', 'dsh', 'get', 'url']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runOpencli: 非 browser 子命令不插入 --profile（避免污染其它命令）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rbp-'));
  try {
    const bin = join(dir, 'opencli');
    writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    chmodSync(bin, 0o755);

    const out = await runOpencli(['doctor'], { bin, profile: 'work', timeout: 5000 });
    assert.equal(out.code, 0);
    const argv = out.stdout.trim().split('\n').filter(Boolean);
    assert.deepEqual(argv, ['doctor']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
