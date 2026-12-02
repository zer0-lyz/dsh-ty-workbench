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
import { diagnosePythonEnvironmentAsync, probePythonModulesAsync } from './python-environment.js';
import { resolveOpencliBin } from './opencli-discovery.js';

const MAX_OUTPUT = 2 * 1024 * 1024;      // 单个进程 stdout+stderr 合计上限
const MAX_LOG_TAIL = 12000;               // 回传给前端的日志只留尾巴，够定位即可

// 工作台专用 venv：与 index.js 的 WORKBENCH_VENV_PY 保持一致。
const VENV_DIR = () => join(homedir(), '.dsh', 'workbench-venv');
const venvPython = (win) => join(VENV_DIR(), win ? 'Scripts' : 'bin', win ? 'python.exe' : 'python3');
// 后处理需要的最小组；扫描/文档解析还要 docx/xlrd/fitz，一并装上（不装也不影响后处理）。
const PY_PACKAGES = ['openpyxl', 'python-docx', 'xlrd', 'PyMuPDF'];

// 扫描/文档解析依赖的 import 名 → 状态判定。PyMuPDF 的导入名是 fitz，而不是包名。
const SCAN_MODULES = ['docx', 'openpyxl', 'xlrd', 'fitz'];

// 用实际解释器逐项探测整组扫描依赖，返回 { ok, missing, probeError }。
async function checkScanModules(pyBin, { signal }) {
  const probe = await probePythonModulesAsync(pyBin, SCAN_MODULES, { signal });
  const modules = probe.modules || {};
  const missing = SCAN_MODULES.filter(m => !modules[m]);
  return { ok: missing.length === 0, missing, probeError: probe.error || null };
}

// ---------- 子进程执行 ----------
// 返回 { code, stdout, stderr, timedOut, spawnError }；signal 中止则 code === 'ABORT'。
function runProcess(exe, args, { signal, timeout = 300000, onSpawn } = {}) {
  return new Promise((resolve) => {
    let child, timer, stdout = '', stderr = '', settled = false;
    const done = (r) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(r); };
    const stop = (r) => { try { child?.kill('SIGKILL'); } catch { /* noop */ } done(r); };
    const onAbort = () => stop({ code: 'ABORT', stdout, stderr, timedOut: false, spawnError: 'cancelled' });
    if (signal?.aborted) return onAbort();
    let childRef;
    try { child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); childRef = child; }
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

  // 已存在可用 venv 时先验一下：后处理（openpyxl）与扫描/文档解析整组依赖都齐才直接返回。
  // 只验 openpyxl 会漏掉缺 docx/xlrd/fitz 的情况，扫描/知识库/文档解析会默默不可用。
  if (existsSync(pyBin)) {
    const already = await diagnosePythonEnvironmentAsync({ signal, env: { ...process.env, DSH_WORKBENCH_PYTHON: pyBin, WORKBENCH_PYTHON: '', PYTHON: '' } });
    if (already.ok) {
      const scan = await checkScanModules(pyBin, { signal });
      if (scan.ok) {
        log('工作台 Python 环境已就绪（' + (already.pythonVersion || '') + '，后处理与扫描依赖齐全），无需重装。');
        return { ok: true, executable: pyBin, pythonVersion: already.pythonVersion, openpyxlVersion: already.openpyxlVersion, scanModules: SCAN_MODULES, log: [] };
      }
      log('后处理依赖已就绪，但扫描/文档解析还缺：' + scan.missing.map(m => ({ docx: 'python-docx', openpyxl: 'openpyxl', xlrd: 'xlrd', fitz: 'PyMuPDF' }[m])).join('、') + '，继续补齐…');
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

  // 确保 pip 可用后安装后处理依赖。
  const ensure = await runProcess(pyBin, ['-m', 'ensurepip', '--upgrade'], { signal, timeout: 120000 });
  if (ensure.code === 'ABORT') return { ok: false, executable: null, reason: 'cancelled', log: logs.concat([logLine('ensurepip：', ensure)]) };
  if (ensure.code !== 0) logs.push(logLine('ensurepip：', ensure));
  const inst = await runProcess(pyBin, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-warn-script-location', ...PY_PACKAGES], { signal, timeout: 600000 });
  logs.push(logLine('pip install：', inst));
  if (inst.code === 'ABORT') return { ok: false, executable: null, reason: 'cancelled', log: logs };
  if (inst.code !== 0) return { ok: false, executable: null, reason: 'pip-failed', log: logs };

  // 验证：先确认后处理（openpyxl）就绪，再确认扫描/文档解析整组依赖齐全。
  // 二者都过才算「运行环境就绪」；任一缺项都要如实返回，不能只验 openpyxl 就报成功。
  const verified = await diagnosePythonEnvironmentAsync({ signal, env: { ...process.env, DSH_WORKBENCH_PYTHON: pyBin, WORKBENCH_PYTHON: '', PYTHON: '' } });
  if (!verified.ok) {
    return { ok: false, executable: null, reason: verified.reason || 'verify-failed', log: logs };
  }
  const scan = await checkScanModules(pyBin, { signal });
  if (!scan.ok) {
    const names = scan.missing.map(m => ({ docx: 'python-docx', openpyxl: 'openpyxl', xlrd: 'xlrd', fitz: 'PyMuPDF' }[m])).join('、');
    logs.push('验证：后处理就绪，但扫描/文档解析仍缺 ' + names + (scan.probeError ? '（' + scan.probeError + '）' : ''));
    return { ok: false, executable: pyBin, pythonVersion: verified.pythonVersion, openpyxlVersion: verified.openpyxlVersion, reason: 'scan-modules-missing', missingScanModules: scan.missing, log: logs };
  }
  log('已就绪：Python ' + (verified.pythonVersion || '') + '，后处理与扫描依赖齐全。');
  return { ok: true, executable: pyBin, pythonVersion: verified.pythonVersion, openpyxlVersion: verified.openpyxlVersion, scanModules: SCAN_MODULES, log: logs };
}

// ---------- OpenCLI 修复 ----------
// 先看是否已装；未装则探测 npm 后全局安装。npm 不可用时给出 DSH 浏览器代理面板的自助路径。
async function fixOpencli({ signal, onProgress } = {}) {
  const log = (msg) => { try { onProgress?.({ target: 'opencli', message: msg }); } catch { /* noop */ } };
  const logs = [];
  if (signal?.aborted) return { ok: false, bin: null, reason: 'cancelled', log: ['（已取消）'] };
  const existing = resolveOpencliBin();
  if (existing) {
    log('OpenCLI 已存在（' + existing + '），无需安装。请确认 daemon 运行、扩展已连接。');
    return { ok: true, bin: existing, log: logs };
  }

  // 探测 npm（Windows 用 npm.cmd；Node 20+ 不能直接 spawn .cmd，经 ComSpec 执行）。
  const win = process.platform === 'win32';
  const npmBin = win ? 'npm.cmd' : 'npm';
  const npmCmd = win ? (process.env.ComSpec || 'cmd.exe') : npmBin;
  const npmArgs = win ? ['/c', npmBin, '--version'] : ['--version'];
  const npmProbe = await runProcess(npmCmd, npmArgs, { signal, timeout: 30000 });
  if (npmProbe.code === 'ABORT') return { ok: false, bin: null, reason: 'cancelled', log: ['（已取消）'] };
  if (npmProbe.code !== 0) {
    return { ok: false, bin: null, reason: 'npm-unavailable', log: ['未找到可用的 npm，无法自动安装 OpenCLI。请在 DSH 设置 → 浏览器代理 一键启动（会自动装 daemon / 扩展 / opencli），或手动 `npm i -g @jackwener/opencli`。'] };
  }
  log('检测到 npm，安装 @jackwener/opencli（全局）…');
  const instArgs = win ? ['/c', npmBin, 'install', '--global', '@jackwener/opencli'] : ['install', '--global', '@jackwener/opencli'];
  const inst = await runProcess(npmCmd, instArgs, { signal, timeout: 600000 });
  logs.push('npm install：' + (inst.code === 'ABORT' ? '（已取消）' : '（exit ' + inst.code + '）\n' + logTail(inst)));
  if (inst.code === 'ABORT') return { ok: false, bin: null, reason: 'cancelled', log: logs };
  if (inst.code !== 0) return { ok: false, bin: null, reason: 'npm-failed', log: logs };

  const after = resolveOpencliBin();
  if (after) {
    log('OpenCLI 已装好：' + after + '。请确认 daemon 运行、扩展已连接。');
    return { ok: true, bin: after, log: logs };
  }
  return { ok: false, bin: null, reason: 'npm-installed-but-undiscovered', log: logs.concat(['安装完成但未在 PATH/常见目录发现 opencli，请重开 DSH 或在 DSH 设置 → 浏览器代理 一键启动。']) };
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
