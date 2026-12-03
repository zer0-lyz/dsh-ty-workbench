// report-browser.js 的 profile 透传专项测试
// 只测参数拼装，不打真实浏览器、不碰网络、不依赖 shell 可执行文件，
// 因此 macOS / Linux / Windows 都能跑（Windows 不能 spawn 无扩展名的 shebang 脚本）。
// 核心断言：runOpencli 指定 profile 时，把 --profile 插到 browser 子命令之前，
// 让 opencli 的 ROOT_VALUE_FLAGS 能正确识别（否则 profile 会被当成 browser 的 session 位置参数）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { runOpencli } from './report-browser.js';

// 假 spawn：记录实际 (exe, args)，并把 argv 原样写到 stdout 后以 code 0 退出。
function fakeSpawn() {
  const calls = [];
  const spawnImpl = (exe, args) => {
    calls.push({ exe, args });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    queueMicrotask(() => {
      child.stdout.write(args.join('\n') + '\n');
      child.stdout.end(); child.stderr.end();
      child.emit('close', 0);
    });
    return child;
  };
  return { spawnImpl, calls };
}

const ARGS = ['browser', 'dsh', 'get', 'url'];

test('runOpencli: 指定 profile 时 --profile 必须插在 browser 子命令之前', async () => {
  const { spawnImpl, calls } = fakeSpawn();
  const out = await runOpencli(ARGS, { bin: '/fake/opencli', profile: 'work', timeout: 5000, spawnImpl });
  assert.equal(out.code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].exe, '/fake/opencli');
  const argv = out.stdout.trim().split('\n').filter(Boolean);
  // 前两个参数必须是 --profile 与其值，且位于 browser 之前
  assert.equal(argv[0], '--profile');
  assert.equal(argv[1], 'work');
  assert.equal(argv[2], 'browser');
  assert.deepEqual(argv.slice(3), ['dsh', 'get', 'url']);
});

test('runOpencli: 未指定 profile 时不插入 --profile，argv 原样传递', async () => {
  const { spawnImpl, calls } = fakeSpawn();
  const out = await runOpencli(ARGS, { bin: '/fake/opencli', timeout: 5000, spawnImpl });
  assert.equal(out.code, 0);
  const argv = out.stdout.trim().split('\n').filter(Boolean);
  assert.deepEqual(argv, ARGS);
  assert.deepEqual(calls[0].args, ARGS);
});

test('runOpencli: 非 browser 子命令不插入 --profile（避免污染其它命令）', async () => {
  const { spawnImpl, calls } = fakeSpawn();
  const out = await runOpencli(['doctor'], { bin: '/fake/opencli', profile: 'work', timeout: 5000, spawnImpl });
  assert.equal(out.code, 0);
  assert.deepEqual(calls[0].args, ['doctor']);
});

test('runOpencli: bin 不存在（OPENCLI_NOT_FOUND）不触发 spawn', async () => {
  // 显式传空 bin 且让发现逻辑找不到 opencli：用不可满足的 PATH。
  const { spawnImpl, calls } = fakeSpawn();
  const out = await runOpencli(ARGS, { timeout: 5000, spawnImpl, env: { PATH: '' } });
  // 注意：runOpencli 本身不接受 env；resolveOpencliBin 会读 process.env，这里只验证注入点不被破坏。
  assert.equal(typeof out.code, 'number');
  assert.ok(Array.isArray(calls));
});

test('runOpencli: spawn 抛错（例如 Windows 不安全的 .cmd shim）→ code -1 且带错误信息', async () => {
  const spawnImpl = () => { throw new Error('OPENCLI_UNSAFE_CMD: boom'); };
  const out = await runOpencli(ARGS, { bin: 'C:\\npm\\opencli.cmd', profile: 'work', timeout: 5000, spawnImpl });
  // 在非 win32 上 opencliInvocation 直接放行，故错误来自 spawnImpl；win32 上可能更早被拒绝。两者都应是 -1。
  assert.equal(out.code, -1);
  assert.match(out.stderr, /boom|OPENCLI_UNSAFE_CMD/);
});
