// 一键修复：只自动补「运行环境」这一层，绝不碰登录 / 授权 / 验证码 / 地图凭据。
//
// 自动修复范围（用户 m05320 / m05332 明确划定的边界）：
//   1. Python >= 3.10 + 后处理依赖（openpyxl / python-docx / xlrd / PyMuPDF）
//      —— 在隔离的 ~/.dsh/workbench-venv 里创建/复用 venv 并 pip 安装，绝不污染系统 Python 或 DSH 运行时。
//   2. OpenCLI（浏览器通道）—— 探测 npm 后 `npm i -g @jackwener/opencli`。
//
// 不自动处理（这些是用户自己的登录 / 授权，或根本无法代做）：
//   - tycpv 的安装与登录（授权浏览器跳转 + 账号）
//   - 浏览器登录态 / 验证码
//   - 地图等外部服务的 API 凭据
//   - 工具箱脚本（全国行政区划 / Word 表格格式 / 折旧预测）—— 缺这些只影响对应数据工具功能，且脚本来源不随包。
//
// 设计约束：
//   - 全程异步 spawn，绝不 sync 阻塞宿主；支持 AbortSignal 取消与 onProgress 进度回传。
//   - 每个子进程的 stdout/stderr 有上限截断，防止 pip/npm 输出撑爆内存。
//   - 只写 ~/.dsh/workbench-venv 与 npm 全局前缀，不删任何用户文件。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { diagnosePythonEnvironmentAsync } from './python-environment.js';
import { resolveOpencliBin } from './opencli-discovery.js';

const MAX_OUTPUT = 2 * 1024 * 1024;      // 单个进程 stdout+stderr 合计上限
const MAX_LOG_TAIL = 12000;               // 回传给前端的日志只留尾巴，够定位即可

// 工作台专用 venv：与 index.js 的 WORKBENCH_VENV_PY 保持一致。
const VENV_DIR = () => join(homedir(), '.dsh', 'workbench-venv');
const venvPython = (win) => join(VENV_DIR(), win ? 'Scripts' : 'bin', win ? 'python.exe' : 'python3');
// 后处理与数据工具需要的最小包组。pipName 是装的时候用的名字，importName 是探测时 import 的名字。
// 缺 requests 会让「浙江土地市场网抓取」在启动 runner 的第一行就 ImportError，
// 而旧版只装了 openpyxl/python-docx/xlrd/PyMuPDF 四个，漏掉了它。
const PY_PACKAGES = [
  { pipName: 'openpyxl', importName: 'openpyxl' },
  { pipName: 'python-docx', importName: 'docx' },
  { pipName: 'xlrd', importName: 'xlrd' },
  { pipName: 'PyMuPDF', importName: 'fitz' },
  { pipName: 'requests', importName: 'requests' },
  { pipName: 'lxml', importName: 'lxml' },
];

// 一次性 import 全部目标包，回传缺哪些。用真实 import 而不是 pip list：
// 后者只证明「装了」，不证明「这个解释器能 import 到」。
const PROBE_SCRIPT = [
  'import json,sys',
  'mods=' + JSON.stringify(PY_PACKAGES.map((p) => p.importName)),
  'missing=[];versions={}',
  'for m in mods:',
  '    try:',
  '        mod=__import__(m)',
  '        versions[m]=str(getattr(mod,"__version__","") or "")',
  '    except Exception:',
  '        missing.append(m)',
  'print(json.dumps({"python":sys.version.split()[0],"missing":missing,"versions":versions}))',
].join('\n');

async function probePackages(pyBin, { signal } = {}) {
  const r = await runProcess(pyBin, ['-c', PROBE_SCRIPT], { signal, timeout: 30000 });
  if (r.code !== 0) return { ok: false, python: null, missing: PY_PACKAGES.map((p) => p.importName), versions: {}, raw: logTail(r) };
  try {
    const info = JSON.parse(String(r.stdout || '').trim());
    return { ok: true, python: info.python, missing: info.missing || [], versions: info.versions || {}, raw: '' };
  } catch (e) {
    return { ok: false, python: null, missing: PY_PACKAGES.map((p) => p.importName), versions: {}, raw: String(r.stdout || '').slice(-2000) };
  }
}

// ---------- 子进程执行 ----------
// 返回 { code, stdout, stderr, timedOut, spawnError }；signal 中止则 code === 'ABORT'。
function runProcess(exe, args, { signal, timeout = 300000, onSpawn, env } = {}) {
  return new Promise((resolve) => {
    let child, timer, stdout = '', stderr = '', settled = false;
    const done = (r) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(r); };
    const stop = (r) => { try { child?.kill('SIGKILL'); } catch { /* noop */ } done(r); };
    const onAbort = () => stop({ code: 'ABORT', stdout, stderr, timedOut: false, spawnError: 'cancelled' });
    if (signal?.aborted) return onAbort();
    let childRef;
    const opts = { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
    if (env) opts.env = env;
    try { child = spawn(exe, args, opts); childRef = child; }
    catch (e) { return resolve({ code: -1, stdout, stderr, timedOut: false, spawnError: String((e && e.message) || e) }); }
    if (typeof onSpawn === 'function') { try { onSpawn(childRef); } catch { /* noop */ } }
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
    child.on('error', (e) => stop({ code: -1, stdout, stderr, timedOut: false, spawnError: String((e && e.message) || e) }));
    child.on('close', (code) => done({ code: code == null ? -1 : code, stdout, stderr, timedOut: false, spawnError: null }));
  });
}

const logTail = (r) => {
  const text = ((r.stderr || '') + '\n' + (r.stdout || '')).trim();
  return text.slice(-MAX_LOG_TAIL) || '(无输出)';
};

// 子进程结果 → 一行可读日志。fixPython / pipInstall 共用，所以放在模块作用域。
const logLine = (prefix, r) => prefix + (r.code === 'ABORT' ? '（已取消）' : '（exit ' + r.code + '）\n' + logTail(r));

// ---------- 基础 Python 解释器查找（用于创建 venv） ----------
// 与 python-environment.js 的 candidatesFor 顺序对齐，但这里要的是「能建 venv 的解释器」，
// 不要求它已装 openpyxl。DSH 运行时优先，因为它在 DSH 安装时已经随包。
function findBasePythonCandidates() {
  const win = process.platform === 'win32';
  const out = [];
  const seen = new Set();
  const add = (v) => { if (typeof v === 'string' && v.trim() && !seen.has(v)) { seen.add(v); out.push(v); } };
  // 显式指定「用哪个基础解释器建 venv」时，只认这一个，不再扫系统路径。
  // 这是给高级用户/测试的收口开关，默认不设置时走完整候选链。
  const forced = process.env.DSH_WORKBENCH_BASE_PYTHON;
  if (forced) { add(forced); return out; }
  add(process.env.DSH_WORKBENCH_PYTHON);
  add(process.env.WORKBENCH_PYTHON);
  add(process.env.PYTHON);
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  const runtime = join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python');
  if (win) { add(join(runtime, 'python.exe')); add(join(runtime, 'Scripts', 'python.exe')); }
  else add(join(runtime, 'bin', 'python3'));
  if (win) { add('python.exe'); add('python3.exe'); }
  else { add('python3'); add('python'); }
  if (process.platform === 'darwin') {
    for (const p of ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3',
      '/Library/Frameworks/Python.framework/Versions/3.14/bin/python3',
      '/Library/Frameworks/Python.framework/Versions/3.13/bin/python3',
      '/Library/Frameworks/Python.framework/Versions/3.12/bin/python3']) add(p);
  }
  if (win) add(join('D:\\Anaconda3', 'python.exe'));
  return out;
}

// 探测一个解释器是否能 `python -m venv`（版本 >= 3.10 即可，不要求其它库）。
async function probeBasePython(exe, { signal } = {}) {
  const code = 'import sys; print(sys.version.split()[0]); sys.exit(0 if sys.version_info >= (3, 10) else 2)';
  const r = await runProcess(exe, ['-c', code], { signal, timeout: 15000 });
  if (r.code !== 0) return null;
  const v = String(r.stdout || '').trim();
  return /^3\.\d+/.test(v) ? { executable: exe, version: v } : null;
}

async function findBasePython({ signal } = {}) {
  for (const exe of findBasePythonCandidates()) {
    if (signal?.aborted) return null;
    const found = await probeBasePython(exe, { signal });
    if (found) return found;
  }
  return null;
}

// ---------- Python 修复 ----------
// 1) 创建/复用 ~/.dsh/workbench-venv；2) pip 安装后处理依赖；3) 用诊断器验证结果。
async function fixPython({ signal, onProgress } = {}) {
  const log = (msg) => { try { onProgress?.({ target: 'python', message: msg }); } catch { /* noop */ } };
  if (signal?.aborted) return { ok: false, executable: null, reason: 'cancelled', log: ['（已取消）'] };
  const win = process.platform === 'win32';
  const pyBin = venvPython(win);
  const logLine = (prefix, r) => prefix + (r.code === 'ABORT' ? '（已取消）' : '（exit ' + r.code + '）\n' + logTail(r));

  // 已存在 venv 时先真跑一次全包探测：缺哪个补哪个，不能只看 openpyxl 就认为「已就绪」。
  // 旧版就是这里短路，导致后来新增的依赖（requests）永远装不上。
  if (existsSync(pyBin)) {
    const pre = await probePackages(pyBin, { signal });
    if (signal?.aborted) return { ok: false, executable: null, reason: 'cancelled', log: ['（已取消）'] };
    if (pre.ok && !pre.missing.length) {
      log('工作台 Python 环境已就绪（' + (pre.python || '') + '），依赖齐全，无需重装。');
      return {
        ok: true, executable: pyBin, pythonVersion: pre.python,
        installed: Object.keys(pre.versions), missing: [], added: [], log: [], unchanged: true,
      };
    }
    if (pre.ok && pre.missing.length) {
      log('已有隔离环境，缺 ' + pre.missing.length + ' 个包（' + pre.missing.join(' / ') + '），补装…');
    }
  }

  // 找能建 venv 的基础解释器。
  const base = await findBasePython({ signal });
  if (!base) {
    return { ok: false, executable: null, reason: signal?.aborted ? 'cancelled' : 'python-unavailable', log: [signal?.aborted ? '（已取消）' : '未找到 Python 3.10+ 解释器，无法自动创建隔离环境。请先安装 Python 3.10+（python.org 或 `brew install python`），再点「一键修复」。'] };
  }
  log('使用基础解释器 ' + base.executable + '（Python ' + base.version + '）创建隔离环境…');

  // 建 venv（幂等：已存在也允许，venv 会复用）。
  const logs = [];
  if (!existsSync(join(VENV_DIR(), win ? 'Scripts' : 'bin'))) {
    try { mkdirSync(VENV_DIR(), { recursive: true }); } catch { /* venv 命令会自己处理 */ }
    const mk = await runProcess(base.executable, ['-m', 'venv', VENV_DIR()], { signal, timeout: 120000 });
    logs.push(logLine('创建 venv：', mk));
    if (mk.code !== 0) return { ok: false, executable: null, reason: 'venv-create-failed', log: logs };
  } else {
    log('隔离环境已存在，直接安装依赖…');
  }

  // 确保 pip 可用后安装依赖：只装缺的那些，缺几个装几个。
  const ensure = await runProcess(pyBin, ['-m', 'ensurepip', '--upgrade'], { signal, timeout: 120000 });
  if (ensure.code === 'ABORT') return { ok: false, executable: null, reason: 'cancelled', log: logs.concat([logLine('ensurepip：', ensure)]) };
  if (ensure.code !== 0) logs.push(logLine('ensurepip：', ensure));

  const before = await probePackages(pyBin, { signal });
  const missingNow = before.ok ? before.missing : PY_PACKAGES.map((p) => p.importName);
  const names = missingNow.length
    ? PY_PACKAGES.filter((p) => missingNow.includes(p.importName)).map((p) => p.pipName)
    : PY_PACKAGES.map((p) => p.pipName);   // 探测本身失败时退回「全装一遍」，让 pip 自己判满足

  const inst = await pipInstall(pyBin, names, { signal, logs });
  if (inst.code === 'ABORT') return { ok: false, executable: null, reason: 'cancelled', log: logs };
  if (inst.code !== 0) return { ok: false, executable: null, reason: 'pip-failed', log: logs };

  // 验证：真 import 一遍全部目标包，缺一个都不算成功。
  const verified = await probePackages(pyBin, { signal });
  if (verified.ok && !verified.missing.length) {
    log('已就绪：Python ' + (verified.python || '') + '，依赖齐全（' + Object.keys(verified.versions).join(' / ') + '）');
    return {
      ok: true, executable: pyBin, pythonVersion: verified.python,
      installed: Object.keys(verified.versions), missing: [], added: names,
      openpyxlVersion: verified.versions.openpyxl || null, log: logs,
    };
  }
  const stillMissing = verified.ok ? verified.missing : ['（探测失败）'];
  return {
    ok: false, executable: null, reason: 'verify-failed', missing: stillMissing,
    log: logs.concat(['装完后仍无法 import：' + stillMissing.join(' / ')]),
  };
}

// pip 安装：先按继承的环境跑；若因为代理（企业网/本地代理挂了）失败，再清掉代理变量重试一次。
// 很多机器的系统代理只是在浏览器里配了，pip 却会去读注册表里的同名项，结果连不上。
async function pipInstall(pyBin, names, { signal, logs }) {
  const base = ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-warn-script-location', '--timeout', '60', ...names];
  const first = await runProcess(pyBin, base, { signal, timeout: 600000 });
  logs.push(logLine('pip install：', first));
  if (first.code === 0 || first.code === 'ABORT') return first;
  const text = String((first.stderr || '') + (first.stdout || ''));
  if (!/proxy|407|getaddrinfo|Tunnel connection|Cannot connect to proxy/i.test(text)) return first;
  const env = { ...process.env, NO_PROXY: '*', no_proxy: '*', HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '', ALL_PROXY: '', all_proxy: '' };
  const retry = await runProcess(pyBin, base, { signal, timeout: 600000, env });
  logs.push(logLine('pip install（绕开代理重试）：', retry));
  return retry;
}

// ---------- OpenCLI 修复 ----------
// 已装则只做可用性核验；未装则找一个包管理器全局安装。
//
// 关键教训（2026-12 实测）：新机器上通常**没有 npm**（DSH 只随包 node + pnpm），
// 旧实现只认 npm.cmd，于是所有人都得到 npm-unavailable，功能直接死掉。
// 这里改成按 npm → DSH 自带 pnpm → 其它常见 npm 位置的顺序找，并用 node.exe 直接跑 pnpm 的 mjs 入口。
const OPENCLI_PKG = '@jackwener/opencli';
const OPENCLI_REGISTRY = 'https://registry.npmjs.org';

function dshDependenciesDir() {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies');
}

// pnpm 的 mjs 入口要用 node 跑。优先用当前进程的 node（DSH 自己就是 node 进程），
// 找不到时退回随包 node（Windows 在 dependencies/node/bin/node.exe）。
function resolveNodeExe() {
  const win = process.platform === 'win32';
  if (process.execPath && existsSync(process.execPath)) return process.execPath;
  const bundled = join(dshDependenciesDir(), 'node', 'bin', win ? 'node.exe' : 'node');
  return existsSync(bundled) ? bundled : (win ? 'node.exe' : 'node');
}

// 返回一个可直接 spawn 的「安装器」描述：{ exe, args, label }，或 null。
function resolvePackageManager() {
  const win = process.platform === 'win32';
  const deps = dshDependenciesDir();
  const node = resolveNodeExe();
  // 1) DSH 随包 pnpm（无需用户装任何东西，最可靠）
  const pnpmMjs = join(deps, 'pnpm', 'bin', 'pnpm.mjs');
  if (existsSync(pnpmMjs)) {
    return { exe: node, args: [pnpmMjs, 'add', '-g', OPENCLI_PKG, '--registry', OPENCLI_REGISTRY], label: 'DSH 自带 pnpm', kind: 'pnpm' };
  }
  // 2) 系统 npm（Windows 上是 npm.cmd，需要经 ComSpec）
  const npmBin = win ? 'npm.cmd' : 'npm';
  return {
    exe: win ? (process.env.ComSpec || 'cmd.exe') : npmBin,
    args: win ? ['/c', npmBin, 'install', '--global', OPENCLI_PKG] : ['install', '--global', OPENCLI_PKG],
    label: 'npm', kind: 'npm',
  };
}

async function fixOpencli({ signal, onProgress } = {}) {
  const log = (msg) => { try { onProgress?.({ target: 'opencli', message: msg }); } catch { /* noop */ } };
  const logs = [];
  if (signal?.aborted) return { ok: false, bin: null, reason: 'cancelled', log: ['（已取消）'] };

  const existing = resolveOpencliBin();
  if (existing) {
    // 已装也要核一次能不能跑：早期版本把 pnpm 生成的 .cmd 判成 UNSAFE，
    // 自检显示「已存在」，用户点导出才发现跑不起来。
    let version = '';
    try {
      const { opencliInvocation } = await import('./opencli-discovery.js');
      const inv = opencliInvocation(existing, ['--version']);
      const r = await runProcess(inv.exe, inv.args, { signal, timeout: 30000 });
      version = String(r.stdout || '').trim().split(/\r?\n/).pop() || '';
      logs.push('opencli --version：' + (r.code === 0 ? version : '（exit ' + r.code + '）' + logTail(r)));
    } catch (e) {
      logs.push('opencli 调用失败：' + String((e && e.message) || e));
    }
    log('OpenCLI 已存在（' + existing + (version ? '，' + version : '') + '），无需安装。请确认 daemon 运行、扩展已连接。');
    return { ok: true, bin: existing, version, log: logs, unchanged: true };
  }

  const pm = resolvePackageManager();
  if (!pm) return { ok: false, bin: null, reason: 'no-package-manager', log: ['未找到可用的 npm / pnpm，无法自动安装 OpenCLI。'] };
  log('用 ' + pm.label + ' 安装 ' + OPENCLI_PKG + '（全局）…');
  const inst = await runProcess(pm.exe, pm.args, { signal, timeout: 600000 });
  logs.push(pm.label + ' 安装：' + (inst.code === 'ABORT' ? '（已取消）' : '（exit ' + inst.code + '）\n' + logTail(inst)));
  if (inst.code === 'ABORT') return { ok: false, bin: null, reason: 'cancelled', log: logs };
  if (inst.code !== 0) {
    // pnpm 的一个常见拦截：全局 bin 目录不在 PATH。它只是警告，但会以非零退出。
    // 这种情况下包装往往已经完成，继续往下探测即可。
    if (!/is not in PATH/i.test(logTail(inst))) return { ok: false, bin: null, reason: pm.kind + '-failed', log: logs };
    logs.push('（pnpm 提示全局 bin 目录不在 PATH，继续检测安装结果）');
  }

  const after = resolveOpencliBin();
  if (after) {
    log('OpenCLI 已装好：' + after + '。请确认 daemon 运行、扩展已连接。');
    return { ok: true, bin: after, log: logs };
  }
  return { ok: false, bin: null, reason: 'installed-but-undiscovered', log: logs.concat(['安装完成但未在 PATH/常见目录发现 opencli。请重启 DSH，或在 DSH 设置 → 浏览器代理 一键启动。']) };
}

// ---------- 聚合入口 ----------
// targets: ['python','opencli'] 缺省全修。返回可 JSON 序列化的结果。
export async function runEnvironmentFix({ targets = ['python', 'opencli'], signal, onProgress } = {}) {
  const jobs = [];
  if (targets.includes('python')) jobs.push(['python', fixPython({ signal, onProgress })]);
  if (targets.includes('opencli')) jobs.push(['opencli', fixOpencli({ signal, onProgress })]);
  const settled = await Promise.all(jobs.map(([, p]) => p));
  const result = { at: new Date().toISOString() };
  jobs.forEach(([key], i) => { result[key] = settled[i]; });
  // 明确补回未请求的目标为 null，前端/调用方据此判断「未处理」。
  if (!('python' in result)) result.python = null;
  if (!('opencli' in result)) result.opencli = null;
  const ok = jobs.every(([key], i) => settled[i] && settled[i].ok === true);
  return { ok, ...result };
}
