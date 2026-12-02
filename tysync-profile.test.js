// tysync.js profile 连接参数专项测试
// 只测 profileConnectParams 的「拒绝静默降级」语义（不打真实浏览器、不碰网络）。
// 通过 deps.loadProfileModule 注入假的 profile 模块，隔离对 opencli 内部路径的硬依赖。
import test from 'node:test';
import assert from 'node:assert/strict';
import { profileConnectParams } from './tysync.js';

test('未指定 profile：返回 {}（交给 connect 自动选择），绝不抛错', async () => {
  for (const v of [undefined, null, '', '   ']) {
    const got = await profileConnectParams(v);
    assert.deepEqual(got, {});
  }
});

test('指定 profile 但 opencli 无法提供 profile 解析：拒绝执行而非退回默认', async () => {
  const missing = { loadProfileModule: async () => ({ error: 'opencli 缺少 profile.js' }) };
  await assert.rejects(
    () => profileConnectParams('work', missing),
    /不会改用默认浏览器/,
  );
});

test('指定 profile 但模块没导出 resolveProfileSelection：拒绝执行', async () => {
  const bad = { loadProfileModule: async () => ({ mod: {} }) };
  await assert.rejects(
    () => profileConnectParams('work', bad),
    /不会改用默认浏览器/,
  );
});

test('指定 profile 但解析结果不是 explicit 硬 pin：拒绝执行', async () => {
  const preferred = {
    loadProfileModule: async () => ({
      mod: {
        resolveProfileSelection: () => ({ contextId: 'ctx-1', source: 'preferred' }),
        profileRouteParams: (s) => ({ preferredContextId: s.contextId }),
      },
    }),
  };
  await assert.rejects(
    () => profileConnectParams('work', preferred),
    /不会改用默认浏览器/,
  );
});

test('指定 profile 解析为空（不存在）：拒绝执行', async () => {
  const none = {
    loadProfileModule: async () => ({
      mod: {
        resolveProfileSelection: () => undefined,
        profileRouteParams: () => ({}),
      },
    }),
  };
  await assert.rejects(
    () => profileConnectParams('no-such-alias', none),
    /不会改用默认浏览器/,
  );
});

test('指定 profile 但映射不出 contextId：拒绝执行', async () => {
  const noparams = {
    loadProfileModule: async () => ({
      mod: {
        resolveProfileSelection: () => ({ contextId: 'ctx-2', source: 'explicit' }),
        profileRouteParams: () => ({}),
      },
    }),
  };
  await assert.rejects(
    () => profileConnectParams('work', noparams),
    /不会改用默认浏览器/,
  );
});

test('指定 profile 成功：返回硬 pin 的 { contextId }，alias 已解析为 contextId', async () => {
  const ok = {
    loadProfileModule: async () => ({
      mod: {
        resolveProfileSelection: (p) => ({ contextId: p === 'work' ? 'ctx-real-9' : p, source: 'explicit' }),
        profileRouteParams: (s) => ({ contextId: s.contextId }),
      },
    }),
    precheckProfileConnected: async () => null,
  };
  const got = await profileConnectParams('work', ok);
  assert.deepEqual(got, { contextId: 'ctx-real-9' });
});

test('指定 profile 但预检返回 profile-disconnected：拒绝执行（快速失败，不挂 45s）', async () => {
  const gone = {
    loadProfileModule: async () => ({
      mod: {
        resolveProfileSelection: () => ({ contextId: 'ctx-gone', source: 'explicit' }),
        profileRouteParams: (s) => ({ contextId: s.contextId }),
      },
    }),
    precheckProfileConnected: async () => ({ state: 'profile-disconnected' }),
  };
  await assert.rejects(
    () => profileConnectParams('work', gone),
    /未连接或不存在/,
  );
});

test('指定 profile 预检失败（返回 null）不阻断：仍返回硬 pin 参数（交给 opencli 兜底）', async () => {
  const noprecheck = {
    loadProfileModule: async () => ({
      mod: {
        resolveProfileSelection: () => ({ contextId: 'ctx-ok', source: 'explicit' }),
        profileRouteParams: (s) => ({ contextId: s.contextId }),
      },
    }),
    precheckProfileConnected: async () => null,
  };
  const got = await profileConnectParams('work', noprecheck);
  assert.deepEqual(got, { contextId: 'ctx-ok' });
});

test('指定 profile 但 profileRouteParams 缺失：拒绝执行（不自行猜连接参数）', async () => {
  const noFn = {
    loadProfileModule: async () => ({
      mod: {
        resolveProfileSelection: () => ({ contextId: 'ctx-3', source: 'explicit' }),
      },
    }),
  };
  await assert.rejects(
    () => profileConnectParams('work', noFn),
    /不会改用默认浏览器/,
  );
});
