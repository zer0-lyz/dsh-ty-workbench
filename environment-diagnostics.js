// 新用户安装后的集中式环境自检：把散落在各处的"缺依赖就报错"收敛成一次诊断，
// 每一项都给出可操作的引导（配置环境变量 / 用 DSH 或终端安装 / 到哪个面板操作）。
// 只探测、不安装、不修改环境，也不读取任何凭据内容。
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { diagnosePythonEnvironmentAsync } from './python-environment.js';
import { resolveOpencliBin, resolveOpencliRoot } from './opencli-discovery.js';
import { findTycpv, createCliAuth, assertSafeTycpv } from './cli-auth.js';
import { toolStatus, DATA_TOOLS_REV } from './data-tools.js';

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
  return '扫描/知识库/文档解析需要：' + names.join('、') + '。可在该解释器下执行 pip install ' + names.join(' ') + '，或设置 DSH_PYTHON 指向依赖齐全的解释器。';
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

  // 2. OpenCLI（浏览器通道）
  const opencliBin = resolveOpencliBin();
  const opencliRoot = resolveOpencliRoot();
  result.opencli = {
    ok: !!opencliBin,
    bin: opencliBin,
    root: opencliRoot,
    guidance: opencliBin ? null : '浏览器通道需要 OpenCLI。可在 DSH 设置 → 浏览器代理 一键启动（会自动装 daemon/扩展/opencli），或 `npm i -g @jackwener/opencli` 后确保 daemon 运行、扩展已连接。',
  };

  // 3. tycpv（天源 CLI 导出）
  const tycpvBin = findTycpv();
  let tycpvStatus = null;
  if (tycpvBin) { try { tycpvStatus = createCliAuth().status(); } catch { tycpvStatus = null; } }
  // 找到文件不等于能执行：Windows 上 tycpv 只有 .cmd 转发脚本，
  // 早先的安全门会直接拒绝，自检却显示「就绪」，用户点导出才发现失败。这里把可执行性一起测。
  let tycpvRunnable = false;
  let tycpvRunError = null;
  if (tycpvBin) {
    try { assertSafeTycpv(tycpvBin); tycpvRunnable = true; }
    catch (e) { tycpvRunError = String((e && e.message) || e); }
  }
  result.tycpv = {
    ok: !!tycpvBin && tycpvRunnable,
    authenticated: !!(tycpvStatus && tycpvStatus.authenticated),
    binPath: tycpvBin || null,
    runnable: tycpvRunnable,
    reason: tycpvBin ? (tycpvRunError || (tycpvStatus && tycpvStatus.reason) || null) : '未找到 tycpv',
    guidance: !tycpvBin
      ? '天源 CLI 导出需要 tycpv：单独安装并登录，或设置环境变量 TYCPV_BIN 指向 tycpv（Windows 为 tycpv.cmd）。'
      : (!tycpvRunnable
        ? tycpvRunError
        : (tycpvStatus && tycpvStatus.authenticated ? null : 'tycpv 未完成授权：在工作台「天源对接」页点「授权 CLI」，或在终端运行 tycpv login。')),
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
      ? '未找到可用的 Python 3，扫描/知识库/文档解析不可用。请安装 Python 3.10+（或设置 DSH_PYTHON）。'
      : (scannerOk ? null : scannerGuidance(scannerModules || {})),
  };

  const items = [result.python, result.opencli, result.tycpv, result.scanner];
  result.summary = {
    ok: items.every(x => x && x.ok),
    missing: ['Python+openpyxl', 'OpenCLI', 'tycpv', '扫描依赖'].filter((_, i) => !(items[i] && items[i].ok)),
    done: ['Python+openpyxl', 'OpenCLI', 'tycpv', '扫描依赖'].filter((_, i) => items[i] && items[i].ok),
  };

  // 5. 数据工具（评估工具箱脚本 / 行政区数据 / 地图凭据 / 未实现的数据源）
  // 这一项只读探测：不启动业务子进程、不联网，因此可以放进同一个自检里。
  try {
    const t = toolStatus();
    // 脚本在 ≠ 能跑：浙江土地抓取要 requests，Word 表格要 lxml/docx，PDF 解析要 fitz。
    // 新用户常常是「脚本随包齐全，但 venv 里少 requests」，所以要真 import 一遍。
    const TOOL_MODULES = ['openpyxl', 'docx', 'lxml', 'requests', 'fitz'];
    let toolModules = null;
    if (t.python) {
      const probe = await probeModulesAsync(t.python, TOOL_MODULES, { signal });
      toolModules = probe.modules && Object.keys(probe.modules).length ? probe.modules : null;
    }
    const missingMods = toolModules ? TOOL_MODULES.filter((m) => !toolModules[m]) : TOOL_MODULES.slice();
    const modOk = !!toolModules && missingMods.length === 0;
    result.tools = {
      ok: t.summary.ok && modOk,
      rev: DATA_TOOLS_REV,
      toolboxSource: t.toolboxSource,
      toolboxRoot: t.toolboxRoot,
      python: t.python,
      pythonModules: toolModules || {},
      pythonMissing: missingMods,
      items: t.tools,
      summary: t.summary,
      // 一键修复能处理的部分：脚本随包在，缺的是 Python 包；其余靠重装插件或用户自己填凭据。
      guidance: !t.summary.ok
        ? '有 ' + t.summary.missing.length + ' 项脚本缺失：' + t.summary.missing.join('、')
          + '。随包脚本缺失通常意味着插件文件不完整，重装/升级插件即可恢复。'
        : (!modOk
          ? '数据工具脚本齐全，但当前 Python（' + t.python + '）缺少：'
            + missingMods.map((m) => ({ openpyxl: 'openpyxl', docx: 'python-docx', lxml: 'lxml', requests: 'requests', fitz: 'PyMuPDF' }[m])).join('、')
            + '。点「一键修复运行环境」会自动装到隔离环境里。'
          : null),
    };
    const toolsLabel = '数据工具脚本';
    if (t.summary.ok && modOk) result.summary.done.push(toolsLabel);
    else result.summary.missing.push(toolsLabel);
  } catch (e) {
    result.tools = { ok: false, items: [], error: String((e && e.message) || e), guidance: '数据工具自检本身出错：' + String((e && e.message) || e) };
    result.summary.missing.push('数据工具脚本');
  }
  result.summary.toolsOk = !!(result.tools && result.tools.ok);

  return result;
}

function pythonGuidance(reason) {
  if (reason === 'unsupported-version') return '找到的 Python 版本低于 3.10。请安装 Python 3.10+（python.org 或 `brew install python`），或设置 DSH_WORKBENCH_PYTHON 指向新版本。';
  if (reason === 'openpyxl-unavailable') return '已找到 Python 3.10+，但缺少 openpyxl。请执行 pip install openpyxl，或设置 DSH_WORKBENCH_PYTHON 指向已装 openpyxl 的解释器。';
  if (reason === 'cancelled') return null;
  return '未找到可用的 Python 3.10+ 与 openpyxl。DSH 自带运行时通常已含，若未命中请安装 Python 3.10+ 并 `pip install openpyxl`，或设置 DSH_WORKBENCH_PYTHON。';
}
