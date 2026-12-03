// opencli-profile.js 专项测试
// 只测纯逻辑（deps 注入），不打真实浏览器、不碰网络。
// 覆盖：assertProfileConnected 的「指定 profile 时快速失败 / 未指定自动选择」语义，
// 以及 profileConnectParams 的「绝不静默退回默认浏览器」语义。
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertProfileConnected, profileConnectParams } from './opencli-profile.js';

const modOk = (contextId = 'ctx-real-9') => ({
  resolveProfileSelection: () => ({ contextId, source: 'explicit' }),
  profileRouteParams: (s) => ({ contextId: s.contextId }),
});

test('assertProfileConnected: 未指定 profile 返回 {}（自动选择，交给 CLI 仲裁）', async () => {
  for (const v of [undefined, null, '', '   ']) {
    assert.deepEqual(await assertProfileConnected(v), {});
  }
});

test('assertProfileConnected: 指定 profile 解析成功返回硬 pin 的 { contextId }', async () => {
  const deps = { loadProfileModule: async () => ({ mod: modOk() }), precheckProfileConnected: async () => null };
  assert.deepEqual(await assertProfileConnected('work', deps), { contextId: 'ctx-real-9' });
});

test('assertProfileConnected: 指定 profile 但预检 disconnected 快速拒绝（不挂 45s）', async () => {
  const deps = {
    loadProfileModule: async () => ({ mod: modOk('ctx-gone') }),
    precheckProfileConnected: async () => ({ state: 'profile-disconnected' }),
  };
  await assert.rejects(
    () => assertProfileConnected('work', deps),
    /未连接或不存在/,
  );
});

test('assertProfileConnected: 指定 profile 但无法解析时拒绝执行（不静默退回默认）', async () => {
  const deps = { loadProfileModule: async () => ({ error: 'opencli 缺少 profile.js' }) };
  await assert.rejects(
    () => assertProfileConnected('work', deps),
    /不会改用默认浏览器/,
  );
});

test('profileConnectParams 与 assertProfileConnected 共享同一拒绝语义（别名解析为 contextId）', async () => {
  const deps = {
    loadProfileModule: async () => ({
      mod: {
        resolveProfileSelection: (p) => ({ contextId: p === 'work' ? 'ctx-alias-7' : p, source: 'explicit' }),
        profileRouteParams: (s) => ({ contextId: s.contextId }),
      },
    }),
    precheckProfileConnected: async () => null,
  };
  assert.deepEqual(await profileConnectParams('work', deps), { contextId: 'ctx-alias-7' });
  assert.deepEqual(await assertProfileConnected('work', deps), { contextId: 'ctx-alias-7' });
});
