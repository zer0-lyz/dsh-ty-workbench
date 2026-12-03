// opencli profile 解析 + 连接预检（三个浏览器通道共享：tysync / report-browser / income-browser）
//
// 为什么单独一个模块：tysync.js 里最早做了「指定 profile 时绝不静默退回默认浏览器」的
// 拒绝降级语义，但报告导出/写回（report-browser.js）和收益法底稿（income-browser.js）
// 走的是 opencli CLI spawn（`--profile`），此前只有插参、没有预检——格式合法但不存在的
// profile 会被 opencli 硬 pin 后挂到 connect 超时（默认 45s）才报 profile-disconnected。
// 抽出来让三条通道都复用：resolve → 硬 pin → getDaemonHealth 预检 → disconnected 快速失败。
//
// 语义与 opencli CLI 的 `--profile` 完全一致：
//  - 有值 → resolveProfileSelection 做 alias→contextId 解析，显式硬 pin（contextId）。
//    只要用户指定了 profile，任何无法解析/无法硬 pin / 预检 disconnected 都抛错拒绝执行，
//    **绝不静默退回默认浏览器**（避免写到另一个账号的浏览器上下文）。
//  - 空值 → 返回 {}，由 connect/CLI 内部用 defaultContextId（preferred）仲裁（自动选择）。

import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { resolveOpencliRoot } from './opencli-discovery.js';

/**
 * 动态加载 opencli 的 profile 模块（含 alias→contextId 解析），避免硬依赖内部路径。
 * 成功返回 { mod }；失败返回 { error }（不抛错，由调用方按「是否指定 profile」决定是否拒绝）。
 */
async function loadProfileModule() {
  const root = resolveOpencliRoot();
  if (!root) return { error: '没找到 opencli（可用环境变量 DSH_OPENCLI_ROOT 指定包根目录）' };
  const entry = join(root, 'dist', 'src', 'browser', 'profile.js');
  if (!existsSync(entry)) return { error: '当前 opencli 版本不支持 profile 机制（缺少 ' + entry + '）' };
  const mod = await import(pathToFileURL(entry).href);
  if (!mod || typeof mod.resolveProfileSelection !== 'function') return { error: '当前 opencli 版本不兼容：没有导出 resolveProfileSelection' };
  return { mod };
}

/**
 * 加载 opencli 的 daemon-client（拿 getDaemonHealth），用于「profile 已连接」预检。
 * 失败返回 { error }（不抛错），由调用方决定是否降级为「无预检」。
 */
async function loadDaemonModule() {
  const root = resolveOpencliRoot();
  if (!root) return { error: '没找到 opencli（可用环境变量 DSH_OPENCLI_ROOT 指定包根目录）' };
  const entry = join(root, 'dist', 'src', 'browser', 'daemon-client.js');
  if (!existsSync(entry)) return { error: 'opencli 缺少 daemon-client（' + entry + '）' };
  try {
    const mod = await import(pathToFileURL(entry).href);
    if (!mod || typeof mod.getDaemonHealth !== 'function') return { error: '当前 opencli 版本不兼容：没有导出 getDaemonHealth' };
    return { mod };
  } catch (e) {
    return { error: '加载 opencli daemon-client 失败：' + (e && e.message ? e.message : String(e)) };
  }
}

/**
 * 预检指定 contextId 的浏览器是否已连接（只读 /status，无副作用）。
 * 这是「拒绝慢失败」的纯优化：opencli 对格式合法但不存在的 profile 会硬 pin 后
 * 挂到 connect 超时才报 profile-disconnected，这里提前到 <1s 干净拒绝。
 * 任何预检失败（daemon 未起 / 模块缺失 / 网络异常）都返回 null —— 不阻断正确性，
 * 仍由 opencli 自身兜底拒绝（只是可能慢）。
 */
async function precheckProfileConnected(contextId) {
  const loaded = await loadDaemonModule();
  if (!loaded.mod) return null;
  try {
    return await loaded.mod.getDaemonHealth({ contextId, timeout: 3000 });
  } catch {
    return null;
  }
}

/**
 * 把工作台 browserProfile 配置映射为 connect() 的路由参数。
 * 与 opencli CLI 的 `--profile` 语义完全一致：
 *  - 有值 → resolveProfileSelection 做 alias→contextId 解析，显式硬 pin（contextId）。
 *  - 空值 → 返回 {}，由 connect 内部用 defaultContextId（preferred）仲裁（自动选择）。
 * deps 可注入 loadProfileModule / precheckProfileConnected，用于测试隔离。
 */
export async function profileConnectParams(profile, deps = {}) {
  const p = profile == null ? '' : String(profile).trim();
  if (!p) return {}; // 未指定 → 自动选择
  const loadModule = deps.loadProfileModule || loadProfileModule;
  const precheck = deps.precheckProfileConnected || precheckProfileConnected;
  const loaded = await loadModule();
  if (!loaded.mod) {
    throw new Error('已指定浏览器标识「' + p + '」，但' + (loaded.error || 'opencli 无法提供 profile 解析') + '，无法确认目标浏览器，已停止（不会改用默认浏览器）。请升级 opencli 或清空浏览器标识以使用自动选择。');
  }
  const mod = loaded.mod;
  if (!mod || typeof mod.resolveProfileSelection !== 'function') {
    throw new Error('已指定浏览器标识「' + p + '」，但 opencli 的 profile 模块不兼容（缺少 resolveProfileSelection），无法确认目标浏览器，已停止（不会改用默认浏览器）。请升级 opencli 或清空浏览器标识以使用自动选择。');
  }
  const selection = mod.resolveProfileSelection(p);
  if (!selection || !selection.contextId || selection.source !== 'explicit') {
    throw new Error('无法解析浏览器标识「' + p + '」（opencli 未返回明确目标），已停止（不会改用默认浏览器）。请检查该标识是否存在。');
  }
  const params = (typeof mod.profileRouteParams === 'function' && mod.profileRouteParams(selection)) || {};
  if (!params.contextId) {
    throw new Error('无法把浏览器标识「' + p + '」映射为硬 pin 的 contextId（opencli 未返回连接参数），已停止（不会改用默认浏览器）。');
  }
  // 追加「profile 已连接」预检：格式合法但不存在的 contextId 会被 opencli 硬 pin 后
  // 挂到 connect 超时（默认 45s）才报 profile-disconnected；这里提前 <1s 干净拒绝。
  const health = await precheck(params.contextId);
  if (health && health.state === 'profile-disconnected') {
    throw new Error('浏览器标识「' + p + '」（contextId ' + params.contextId + '）对应的浏览器未连接或不存在，已停止（不会改用默认浏览器）。请在 opencli 里连接该浏览器，或清空浏览器标识使用自动选择。');
  }
  return params;
}

/**
 * 给「走 opencli CLI spawn（`--profile`）的通道」用的预检入口：
 * 指定了 profile 时先 resolve + 硬 pin + 预检，失败抛错快速拒绝（不挂 45s）；
 * 未指定时直接返回（自动选择，交给 CLI 自身仲裁）。返回解析出的硬 pin 参数（可忽略）。
 */
export async function assertProfileConnected(profile, deps = {}) {
  const p = profile == null ? '' : String(profile).trim();
  if (!p) return {};
  return profileConnectParams(p, deps);
}
