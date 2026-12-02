// 新用户安装后的集中式环境自检：把散落在各处的"缺依赖就报错"收敛成一次诊断，
// 每一项都给出可操作的引导（配置环境变量 / 用 DSH 或终端安装 / 到哪个面板操作）。
// 只探测、不安装、不修改环境，也不读取任何凭据内容。
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { diagnosePythonEnvironmentAsync } from './python-environment.js';
import { diagnoseBrowserChannel } from './browser-discovery.js';
import { findTycpv, createCliAuth } from './cli-auth.js';

const SCANNER_MODULES = ['docx', 'openpyxl', 'xlrd', 'fitz'];

// 探测单个解释器是否可导入指定模块；返回 { modules, error } ，不抛异常。
function probeModulesAsync(executable, modules, options = {}) {
  return new Promise(resolve => {
    const code = [
      'import json,sys',
      'out={}',
      ...modules.map(m => `try:\n import ${m}\n out["${m}"]=True\nexcept Exception:\n out["${m}"]=False`),
      'print(json.dumps(out))',
    ].join('\n');
    let child, timer, out = '', err = '';
    const finish = result => { if (child) { clearTimeout(timer); } resolve(result); };
    const onAbort = () => { try { child?.kill('SIGKILL'); } catch {} finish({ modules: {}, error: 'cancelled' }); };
    if (options.signal?.aborted) return onAbort();
    try {
      child = spawn(executable, ['-c', code], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { finish({ modules: {}, error: String((e && e.message) || e) }); return; }
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) return onAbort();
    timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish({ modules: {}, error: 'timeout' }); }, options.timeout ?? 8000);
    child.stdout.on('data', d => { out += d.toString(); });
    child.stderr.on('data', d => { err += d.toString(); });
    child.on('error', e => finish({ modules: {}, error: String((e && e.message) || e) }));
    child.on('close', status => {
      clearTimeout(timer);
      if (status !== 0) return finish({ modules: {}, error: (err || '').trim() || ('exit ' + status) });
      try { finish({ modules: JSON.parse((out || '').trim()) }); }
      catch { finish({ modules: {}, error: 'probe 输出无法解析' }); }
    });
  });
}

// 找一个能导入 openpyxl 的解释器，找不到再退回 PATH 上的 python3/python 做扫描依赖探测。
async function resolveScannerRuntime(signal) {
  const python = await diagnosePythonEnvironmentAsync({ signal });
  if (python.ok) return { executable: python.executable };
  for (const name of (process.platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3', 'python'])) {
    const probe = await probeModulesAsync(name, ['docx'], { signal });
    if (probe.modules && typeof probe.modules.docx === 'boolean') return { executable: name };
  }
  return { executable: null };
}

function scannerGuidance(modules) {
  const missing = SCANNER_MODULES.filter(m => !modules[m]);
  if (!missing.length) return null;
  const names = missing.map(m => ({ docx: 'python-docx', openpyxl: 'openpyxl', xlrd: 'xlrd', fitz: 'PyMuPDF' }[m]));
  return '扫描/知识库/文档解析需要：' + names.join('、') + '。可在该解释器下执行 pip install ' + names.join(' ') + '，或设置 DSH_WORKBENCH_PYTHON 指向依赖齐全的解释器。';
}

/**
 * 聚合诊断。signal 可选，用于取消正在进行的探测。
 * 返回一个可 JSON 序列化的结果，每个区块都带 ok / guidance（ok 时 guidance 为 null）。
 */
export async function diagnoseEnvironment(options = {}) {
  const signal = options.signal;
  const checkedAt = new Date().toISOString();
  const result = { checkedAt, python: null, opencli: null, tycpv: null, scanner: null };

  // 1. Python + openpyxl（表格导出后处理）
  const python = await diagnosePythonEnvironmentAsync({ signal });
  result.python = {
    ok: python.ok,
    executable: python.executable,
    pythonVersion: python.pythonVersion || null,
    openpyxlVersion: python.openpyxlVersion || null,
    reason: python.reason || null,
    guidance: python.ok ? null : pythonGuidance(python.reason),
  };

  // 2. OpenCLI（浏览器通道）：分层探测可执行性 → daemon → 扩展，不再用「找到文件」冒充就绪。
  const browser = await diagnoseBrowserChannel({ signal });
  result.opencli = {
    ok: browser.ok,
    checked: browser.checked,
    bin: browser.bin,
    root: browser.root,
    version: browser.version,
    runnable: browser.runnable,
    daemon: browser.daemon,
    extension: browser.extension,
    profiles: browser.profiles,
    browserKind: browser.browserKind,
    guidance: browser.guidance,
  };

  // 3. tycpv（天源 CLI 导出）
  const tycpvBin = findTycpv();
  let tycpvStatus = null;
  if (tycpvBin) { try { tycpvStatus = createCliAuth().status(); } catch { tycpvStatus = null; } }
  result.tycpv = {
    ok: !!tycpvBin,
    authenticated: !!(tycpvStatus && tycpvStatus.authenticated),
    binPath: tycpvBin || null,
    reason: tycpvBin ? (tycpvStatus && tycpvStatus.reason) || null : '未找到 tycpv',
    guidance: tycpvBin
      ? (tycpvStatus && tycpvStatus.authenticated ? null : 'tycpv 未完成授权：在工作台「天源对接」页点「授权 CLI」，或在终端运行 tycpv login。')
      : '天源 CLI 导出需要 tycpv：单独安装并登录，或设置环境变量 TYCPV_BIN 指向 tycpv（Windows 为 tycpv.cmd）。',
  };

  // 4. 扫描依赖（docx/openpyxl/xlrd/fitz）
  const scanner = await resolveScannerRuntime(signal);
  let scannerModules = null;
  if (scanner.executable) {
    const probe = await probeModulesAsync(scanner.executable, SCANNER_MODULES, { signal });
    scannerModules = probe.modules && Object.keys(probe.modules).length ? probe.modules : null;
  }
  const scannerOk = !!scannerModules && SCANNER_MODULES.every(m => scannerModules[m]);
  result.scanner = {
    ok: scannerOk,
    executable: scanner.executable,
    modules: scannerModules || {},
    guidance: !scanner.executable
      ? '未找到可用的 Python 3，扫描/知识库/文档解析不可用。请安装 Python 3.10+（或设置 DSH_WORKBENCH_PYTHON）。'
      : (scannerOk ? null : scannerGuidance(scannerModules || {})),
  };

  const items = [result.python, result.opencli, result.tycpv, result.scanner];
  result.summary = {
    ok: items.every(x => x && x.ok),
    missing: ['Python+openpyxl', 'OpenCLI', 'tycpv', '扫描依赖'].filter((_, i) => !(items[i] && items[i].ok)),
    done: ['Python+openpyxl', 'OpenCLI', 'tycpv', '扫描依赖'].filter((_, i) => items[i] && items[i].ok),
  };

  return result;
}

function pythonGuidance(reason) {
  if (reason === 'unsupported-version') return '找到的 Python 版本低于 3.10。请安装 Python 3.10+（python.org 或 `brew install python`），或设置 DSH_WORKBENCH_PYTHON 指向新版本。';
  if (reason === 'openpyxl-unavailable') return '已找到 Python 3.10+，但缺少 openpyxl。请执行 pip install openpyxl，或设置 DSH_WORKBENCH_PYTHON 指向已装 openpyxl 的解释器。';
  if (reason === 'cancelled') return null;
  return '未找到可用的 Python 3.10+ 与 openpyxl。DSH 自带运行时通常已含，若未命中请安装 Python 3.10+ 并 `pip install openpyxl`，或设置 DSH_WORKBENCH_PYTHON。';
}
