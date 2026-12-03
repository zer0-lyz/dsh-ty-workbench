// 浏览器通道（OpenCLI Browser Bridge）的分层探测。
//
// 目的：把「找到 opencli 文件」这种假就绪，替换成「可执行 → daemon → 扩展 → 已连接」的分层事实。
// 只探测、不安装、不修改环境，也不读取任何凭据内容。
//
// 设计约束：
//   1. 每个子进程 stdout/stderr 有上限截断，且支持 AbortSignal 取消与超时。
//   2. 解析结果宽松但保守：认不出就报「未知/未检测」，绝不猜成 Chrome 或 Edge。
//   3. 浏览器类型无法从 opencli 命令可靠取得，一律返回 browserKind: null，
//      仅返回 opencli 自身声明的 profile/context 信息；是否支持 Edge 由上层另行判定。
//   4. 已知副作用：`opencli daemon status` / `doctor` 本身可能拉起 daemon（并连带触发扩展重连）。
//      这是「探测会改变就绪态」的事实，不是缺陷：检测结果始终反映调用完成后的真实状态，
//      且绝不以「文件存在」代替「已连接」。上层 UI 应对此提示「检测可能已自动启动 daemon」。

import { spawn } from 'node:child_process';
import { resolveOpencliBin, resolveOpencliRoot, opencliInvocation } from './opencli-discovery.js';

const MAX_OUTPUT = 512 * 1024;

/**
 * 执行一次只读 opencli 命令，返回 { code, stdout, stderr, timedOut, spawnError }。
 * bin 可注入（测试用假脚本）；实际调用走 opencliInvocation 以规避 Windows shim 注入。
 */
export function runOpencliProbe(args, { bin, signal, timeout = 15000 } = {}) {
  return new Promise((resolve) => {
    const exe = bin || resolveOpencliBin();
    if (!exe) { resolve({ code: -1, stdout: '', stderr: 'OPENCLI_NOT_FOUND', timedOut: false, spawnError: null }); return; }
    let invocation;
    try { invocation = opencliInvocation(exe, args); }
    catch (e) { resolve({ code: -1, stdout: '', stderr: String((e && e.message) || e), timedOut: false, spawnError: null }); return; }
    let child, timer, stdout = '', stderr = '', settled = false;
    const done = (r) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(r); };
    const stop = (r) => { try { child?.kill('SIGKILL'); } catch { /* noop */ } done(r); };
    const onAbort = () => stop({ code: 'ABORT', stdout, stderr, timedOut: false, spawnError: 'cancelled' });
    if (signal?.aborted) return onAbort();
    try {
      const spawnOpts = { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true };
      // Electron 宿主里用当前 Node 执行包入口时，需要 ELECTRON_RUN_AS_NODE。
      if (process.versions.electron && invocation.exe === process.execPath) {
        spawnOpts.env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
      }
      child = spawn(invocation.exe, invocation.args, spawnOpts);
    } catch (e) { resolve({ code: -1, stdout: '', stderr: String((e && e.message) || e), timedOut: false, spawnError: null }); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();
    timer = setTimeout(() => stop({ code: -2, stdout, stderr, timedOut: true, spawnError: 'timeout' }), timeout);
    const cap = (chunk, out) => {
      if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > MAX_OUTPUT) return;
      if (out === 'stdout') stdout += chunk; else stderr += chunk;
    };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => cap(d, 'stdout'));
    child.stderr.on('data', (d) => cap(d, 'stderr'));
    child.on('error', (e) => done({ code: -1, stdout, stderr: stderr + String((e && e.message) || e), timedOut: false, spawnError: null }));
    child.on('close', (code) => done({ code: code == null ? -1 : code, stdout, stderr, timedOut: false, spawnError: null }));
  });
}

function textOf(r) { return String(r.stdout || '') + '\n' + String(r.stderr || ''); }

/** 解析 `opencli --version` 输出，如 "1.8.6" 或 "2.0.3"。 */
export function parseVersion(text) {
  const m = String(text || '').match(/(?:^|\n)(\d+\.\d+\.\d+)(?:\s|$)/m);
  return m ? m[1] : null;
}

/** 解析 `opencli daemon status` 输出：running / not running / unknown。 */
export function parseDaemonStatus(text) {
  const t = String(text || '');
  if (/daemon:\s*(not\s+)?running/i.test(t)) {
    return /daemon:\s*not\s+running/i.test(t) ? 'not-running' : 'running';
  }
  // 兼容旧输出只有一行 "Daemon: running on port ..."
  if (/daemon:\s*running/i.test(t)) return 'running';
  if (/daemon:\s*not\s+running/i.test(t)) return 'not-running';
  return 'unknown';
}

/** 解析 `opencli doctor` 输出中的 daemon / 扩展 / 连通性结论。 */
export function parseDoctor(text) {
  const t = String(text || '');
  return {
    daemonRunning: /\[OK\]\s*Daemon:\s*running/i.test(t) || /daemon:\s*running/i.test(t),
    daemonMissing: /daemon:\s*not\s+running/i.test(t) || /daemon.*(?:not\s+running|stopped)/i.test(t),
    extensionConnected: /\[OK\]\s*Extension:\s*connected/i.test(t),
    extensionMissing: /\[MISSING\]\s*Extension:\s*not\s+connected/i.test(t) || /extension.*not\s+connected/i.test(t),
    connectivityOk: /\[OK\]\s*Connectivity/i.test(t),
    connectivityFailed: /\[FAIL\]\s*Connectivity/i.test(t),
  };
}

/**
 * 解析 `opencli profile list` 的「Connected Browser Bridge profiles」段落。
 * 注意：profile list 与 doctor 可能不一致（缓存 / 时序），故 connected 仅作参考，
 * 最终就绪判定以 doctor 为准。返回 [{ id, alias, connected }]。
 */
export function parseProfiles(text) {
  const t = String(text || '');
  if (!/connected\s+browser\s+bridge\s+profiles/i.test(t)) return [];
  const lines = t.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const line of lines) {
    // 形如：  c92tsdbd — connected v1.0.27   （alias 可能是「— connected」前的那段）
    const m = line.match(/^([a-zA-Z0-9_-]{4,64})\s*[—–-]\s*(connected|disconnected)\b/i);
    if (m) out.push({ id: m[1], alias: null, connected: m[2].toLowerCase() === 'connected' });
  }
  return out;
}

/** 版本号是否满足主版本比较；返回 -1/0/1，null 表示无法比较。 */
function cmpVersion(a, b) {
  const sa = String(a == null ? '' : a).trim();
  const sb = String(b == null ? '' : b).trim();
  if (!/^\d+(\.\d+)*$/.test(sa) || !/^\d+(\.\d+)*$/.test(sb)) return null;
  const pa = sa.split('.').map((n) => Number(n));
  const pb = sb.split('.').map((n) => Number(n));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0; const y = pb[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * 聚合探测浏览器通道。返回可 JSON 序列化的分层结果，各层独立，不再用「找到文件」冒充就绪。
 *
 * 返回形状：
 * {
 *   bin, root, version, runnable,
 *   daemon: { status: 'running'|'not-running'|'unknown'|'unchecked', detail },
 *   extension: { status: 'connected'|'not-connected'|'unknown'|'unchecked', detail },
 *   profiles: [{ id, alias, connected }],
 *   profilesChecked: boolean,     // true only if `opencli profile list` exits 0; [] alone does not mean an empty list
 *   browserKind: null,            // 无法从 opencli 可靠取得，恒为 null，避免误导
 *   ok: boolean,                  // 仅当 runnable && daemon.running && extension.connected
 *   checked: boolean,             // 是否真的执行了只读探测（false 表示连 opencli 都没有）
 *   guidance: string|null,
 * }
 */
export async function diagnoseBrowserChannel(options = {}) {
  const signal = options.signal;
  const probe = options.probe || runOpencliProbe;
  const bin = options.bin || resolveOpencliBin();
  const root = options.root || resolveOpencliRoot();
  const base = { bin, root, version: null, runnable: false, daemon: null, extension: null, profiles: [], profilesChecked: false, browserKind: null, ok: false, checked: false, guidance: null };

  if (!bin) {
    return { ...base, guidance: '浏览器通道需要 OpenCLI。可在 DSH 设置 → 浏览器代理 一键启动（会自动装 daemon/扩展/opencli），或 `npm i -g @jackwener/opencli` 后确保 daemon 运行、扩展已连接。' };
  }

  // 1. 可执行性 + 版本（只读）
  const v = await probe(['--version'], { bin, signal, timeout: options.timeout ?? 15000 });
  if (signal?.aborted) return { ...base, checked: false, guidance: '（已取消）' };
  const version = v.code === 0 ? parseVersion(v.stdout) : null;
  const runnable = v.code === 0 && !!version;
  base.runnable = runnable;
  base.version = version;

  // 2. daemon（只读）
  let daemon = { status: 'unchecked', detail: null };
  if (runnable) {
    const ds = await probe(['daemon', 'status'], { bin, signal, timeout: options.timeout ?? 15000 });
    if (signal?.aborted) return { ...base, daemon: { status: 'unchecked', detail: '（已取消）' }, guidance: '（已取消）' };
    const status = parseDaemonStatus(textOf(ds));
    daemon = { status, detail: status === 'unknown' ? (textOf(ds).trim().slice(0, 200) || null) : null };
  } else if (v.code !== 0) {
    daemon = { status: 'unchecked', detail: 'opencli --version 失败：' + (textOf(v).trim().slice(0, 200) || ('exit ' + v.code)) };
  }
  base.daemon = daemon;

  // 3. doctor（只读；扩展与连通性的权威来源）
  let extension = { status: 'unchecked', detail: null };
  if (runnable) {
    const dr = await probe(['doctor'], { bin, signal, timeout: options.timeout ?? 20000 });
    if (signal?.aborted) return { ...base, extension: { status: 'unchecked', detail: '（已取消）' }, guidance: '（已取消）' };
    const parsed = parseDoctor(textOf(dr));
    if (parsed.extensionConnected) extension = { status: 'connected', detail: null };
    else if (parsed.extensionMissing) extension = { status: 'not-connected', detail: '浏览器扩展未连接到 opencli daemon' };
    else if (dr.code === 0 && parsed.connectivityOk) extension = { status: 'connected', detail: null };
    else if (dr.code === 0 && parsed.connectivityFailed) extension = { status: 'not-connected', detail: '浏览器连通性测试失败' };
    else extension = { status: 'unknown', detail: textOf(dr).trim().slice(0, 200) || '无法确认扩展连接状态' };
  }
  base.extension = extension;

  // 4. profiles（参考信息；与 doctor 可能不一致，仅展示）
  if (runnable) {
    const pl = await probe(['profile', 'list'], { bin, signal, timeout: options.timeout ?? 15000 });
    if (signal?.aborted) return { ...base, profilesChecked: false, guidance: '（已取消）' };
    if (pl.code === 0) {
      base.profiles = parseProfiles(textOf(pl));
      base.profilesChecked = true;
    }
  }

  base.checked = true;
  const daemonRunning = daemon.status === 'running';
  const extensionConnected = extension.status === 'connected';
  base.ok = runnable && daemonRunning && extensionConnected;

  if (!base.ok) {
    const parts = [];
    if (!runnable) parts.push('OpenCLI 无法执行（--version 失败）');
    if (runnable && !daemonRunning) parts.push('daemon 未运行');
    if (runnable && !extensionConnected) parts.push('浏览器扩展未连接');
    base.guidance = (parts.join('；') || '浏览器通道未就绪')
      + '。请确认浏览器正在运行、OpenCLI 扩展已启用（chrome://extensions 或对应浏览器的扩展管理页），然后点「重新检测」。';
  }

  return base;
}

export { resolveOpencliBin, resolveOpencliRoot, cmpVersion };
