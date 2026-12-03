// 新用户安装后的集中式环境自检：把散落在各处的"缺依赖就报错"收敛成一次诊断，
// 每一项都给出可操作的引导（配置环境变量 / 用 DSH 或终端安装 / 到哪个面板操作）。
// 只探测、不安装、不修改环境，也不读取任何凭据内容。
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { diagnosePythonEnvironmentAsync, probePythonModulesAsync } from './python-environment.js';
import { diagnoseBrowserChannel } from './browser-discovery.js';
import { findTycpv, createCliAuth, assertSafeTycpv } from './cli-auth.js';

const SCANNER_MODULES = ['docx', 'openpyxl', 'xlrd', 'fitz'];

// 找一个能导入 openpyxl 的解释器，找不到再退回 PATH 上的 python3/python 做扫描依赖探测。
async function resolveScannerRuntime(signal) {
  const python = await diagnosePythonEnvironmentAsync({ signal });
  if (python.ok) return { executable: python.executable };
  for (const name of (process.platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3', 'python'])) {
    const probe = await probePythonModulesAsync(name, ['docx'], { signal });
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
  // 就绪 = 可执行文件存在 **且** 本地凭据授权通过；只找到二进制但未授权时不能报「就绪」。
  const tycpvBin = findTycpv();
  let tycpvStatus = null;
  if (tycpvBin) { try { tycpvStatus = createCliAuth().status(); } catch { tycpvStatus = null; } }
  const tycpvInstalled = !!tycpvBin;
  const tycpvAuthenticated = !!(tycpvStatus && tycpvStatus.authenticated);
  // 可执行性必须一起验：Windows 上 tycpv 若只有 .cmd/.bat 没有原生 exe，
  // 授权状态完全正常、文件也确实存在，但导出路由会被 assertSafeTycpv 拦下。
  // 只报「已安装 + 已授权」就是假就绪（面板说就绪、导出必失败）。
  let tycpvRunnable = false;
  let tycpvRunError = null;
  if (tycpvInstalled) {
    try { assertSafeTycpv(tycpvBin); tycpvRunnable = true; }
    catch (error) { tycpvRunError = String((error && error.message) || error); }
  }
  result.tycpv = {
    ok: tycpvInstalled && tycpvAuthenticated && tycpvRunnable,
    installed: tycpvInstalled,
    authenticated: tycpvAuthenticated,
    runnable: tycpvRunnable,
    binPath: tycpvBin || null,
    reason: !tycpvInstalled
      ? '未找到 tycpv'
      : (!tycpvRunnable
        ? 'tycpv 无法安全执行（详见 guidance）'
        : (tycpvStatus && tycpvStatus.reason) || (tycpvAuthenticated ? null : 'tycpv 已安装但尚未完成授权')),
    guidance: !tycpvInstalled
      ? '天源 CLI 导出需要 tycpv：单独安装并登录，或设置环境变量 TYCPV_BIN 指向 tycpv（Windows 为 tycpv.cmd）。'
      : (!tycpvRunnable
        ? (tycpvRunError + '。导出与「生成新版本」都用不了，但登录本身仍可用。请让 DeepSeek 用模型排查该路径，或改装原生 exe 版 tycpv 并设置 TYCPV_BIN。')
        : (tycpvAuthenticated ? null : 'tycpv 未完成授权：在工作台「天源对接」页点「授权 CLI」，或在终端运行 tycpv login。')),
  };

  // 4. 扫描依赖（docx/openpyxl/xlrd/fitz）
  const scanner = await resolveScannerRuntime(signal);
  let scannerModules = null;
  if (scanner.executable) {
    const probe = await probePythonModulesAsync(scanner.executable, SCANNER_MODULES, { signal });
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
