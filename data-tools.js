import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, existsSync, statSync, copyFileSync, renameSync, rmSync, constants } from 'node:fs';
import { join, dirname, isAbsolute, resolve, basename, extname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { openShell } from './opener.js';
import { diagnosePythonEnvironmentAsync } from './python-environment.js';

/**
 * 数据工具宿主半侧：/api/workbench/dt/*
 *
 * 背景（2026-11-21）：client.js 早就移植了「数据工具」的 7 个子面板，但宿主一直没注册
 * 对应的 /dt/* 路由。未命中的请求落到 connection.fetch 的兜底，返回的是纯文本
 * "not found"（不是 JSON），前端 r.json() 于是抛出
 *   Unexpected token 'o', "not found" is not valid JSON
 * —— 这就是「行政区加载失败」的真正原因，与浙江土地市场网的网络无关。
 *
 * 本模块把这些路由补齐，并且**任何失败都回 JSON**（never 让前端去解析纯文本），
 * 数据源能用的走真实实现，依赖缺失的（opencli / playwright）回可读的错误码，
 * 不用 404 假装能用。
 */

const DT_REV = 'rev25';

function json(data, status) {
  const body = JSON.stringify(data === undefined ? null : data);
  return new Response(body, {
    status: status || 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': String(Buffer.byteLength(body)),
    },
  });
}

function fail(error, extra, status) {
  // 默认 500：异常分支不能再回 200，否则前端只能靠 ok:false 猜，日志里也看不出是失败的请求
  return json({ ok: false, error: String(error || '未知错误'), ...(extra || {}) }, status || 500);
}

// ---------- 评估工具箱安装位置（数据工具的实现来源） ----------
// 随包内置副本：插件自带 resources/toolbox/skills 与 resources/toolbox/extension/src/data。
// 它只覆盖「脚本类」数据工具（浙江土地市场网、表格格式、折旧摊销、链接还原、安居客脚本本身），
// 目的是让没装外部评估工具箱的新用户也能直接用这些功能，不必再去下载一个几百 MB 的安装包。
// 外部工具箱仍优先：用户在 AppraisalToolbox 里改过的脚本/配置不会被随包副本盖掉。
const BUNDLED_TOOLBOX = join(dirname(fileURLToPath(import.meta.url)), 'resources', 'toolbox');

function toolboxRoot() {
  const candidates = [
    process.env.DSH_DT_TOOLBOX,
    process.env.TIANYUAN_RUNTIME_DIR,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'AppraisalToolbox') : '',
    join(homedir(), 'AppData', 'Local', 'AppraisalToolbox'),
    '/Applications/AppraisalToolbox.app/Contents/Resources',
    join(homedir(), 'Library', 'Application Support', 'AppraisalToolbox'),
    BUNDLED_TOOLBOX,
  ].filter(Boolean);
  return candidates.find(p => existsSync(join(p, 'skills'))) || '';
}

// 区分「用户自装的工具箱」与「随包副本」，供自检与错误文案使用：
// 随包副本缺某个脚本时（例如 58 同城从未随包发布），提示要指向真实原因，别让用户去装工具箱白费功夫。
function toolboxSource() {
  const root = toolboxRoot();
  if (!root) return 'none';
  return resolve(root) === resolve(BUNDLED_TOOLBOX) ? 'bundled' : 'installed';
}

// 批量工具脚本的搜索树：外部工具箱优先，其后是随包副本，最后兼容旧的 resources/print-format-skills。
function scriptTrees() {
  const root = toolboxRoot();
  const installed = root && resolve(root) !== resolve(BUNDLED_TOOLBOX) ? join(root, 'skills') : '';
  return [
    installed,
    join(BUNDLED_TOOLBOX, 'skills'),
    join(dirname(fileURLToPath(import.meta.url)), 'resources', 'print-format-skills'),
  ].filter(Boolean);
}

// 选哪个解释器跑工具箱脚本。
// 顺序：显式指定 → 外部工具箱自带的 portable runtime → 工作台隔离 venv → DSH 运行时 python → PATH。
// 注意必须逐个 existsSync：Windows 上 PATH 里的 python / python3 往往是 Microsoft Store 的
// 占位 stub（跑起来只弹应用商店、退出码 9009），直接交给 PATH 解析会得到「看起来存在但跑不了」。
function pythonBin() {
  const root = toolboxRoot();
  const home = homedir();
  const win = process.platform === 'win32';
  const exe = win
    ? join(root, 'runtime', 'python-portable', 'python.exe')
    : join(root, 'runtime', 'python-portable', 'bin', 'python3');
  const venv = join(home, '.dsh', 'workbench-venv', win ? 'Scripts' : 'bin', win ? 'python.exe' : 'python3');
  const dshHome = process.env.DSH_HOME || join(home, '.dsh');
  const runtime = join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python');
  const dshPy = win ? join(runtime, 'python.exe') : join(runtime, 'bin', 'python3');
  const candidates = [process.env.DSH_DT_PYTHON, venv, root && exe, dshPy, win ? 'python.exe' : 'python3', 'python'].filter(Boolean);
  for (const c of candidates) {
    if (!isAbsolute(c)) return c;               // 交给 PATH 解析
    if (existsSync(c)) return c;
  }
  return win ? 'python.exe' : 'python3';
}

// 地图配置与工具箱同址：读者（python 脚本）靠 TIANYUAN_MAP_CONFIG_PATH 找它
function mapConfigPath() {
  return process.env.DSH_DT_MAP_CONFIG || join(homedir(), '.tianyuan-workbench', 'map-config.json');
}

function readMapConfig() {
  try {
    const raw = JSON.parse(readFileSync(mapConfigPath(), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch (e) { return {}; }
}

function maskSecret(v) {
  const s = String(v || '');
  return s ? '•'.repeat(Math.max(4, s.length - 4)) + s.slice(-4) : '';
}

function mapConfigSummary(extra) {
  const stored = readMapConfig();
  const amap = stored.amap && typeof stored.amap === 'object' ? stored.amap : {};
  const baidu = stored.baidu && typeof stored.baidu === 'object' ? stored.baidu : {};
  // 百度两家能力用两套凭证，且都可以从环境变量直接生效（skill 的既定口径）：
  //   普通 webapi -> BMAP_WEBAPI_AK（query 参数 ak）
  //   Agent Plan -> BAIDU_MAP_AUTH_TOKEN（Header: Authorization: Bearer <SK>）
  // 环境变量也算「已配置」，但要单独标出来，免得用户在面板里以为没存上。
  const baiduWebApiAkFromEnv = Boolean(process.env.BMAP_WEBAPI_AK);
  const baiduAgentPlanSkFromEnv = Boolean(process.env.BAIDU_MAP_AUTH_TOKEN);
  const baiduWebApiAk = baidu.webApiAk || (baiduWebApiAkFromEnv ? process.env.BMAP_WEBAPI_AK : '');
  const baiduAgentPlanSk = baidu.agentPlanSk || (baiduAgentPlanSkFromEnv ? process.env.BAIDU_MAP_AUTH_TOKEN : '');
  return {
    ok: true,
    ...(extra || {}),
    amap: {
      enabled: amap.enabled === true,
      configured: Boolean(amap.enabled && amap.webKey),
      webKeyConfigured: Boolean(amap.webKey),
      webKeyMasked: maskSecret(amap.webKey),
      securityConfigured: Boolean(amap.securityJsCode),
    },
    baidu: {
      enabled: baidu.enabled === true,
      configured: Boolean(baidu.enabled && (baiduWebApiAk || baiduAgentPlanSk)),
      webApiAkConfigured: Boolean(baiduWebApiAk),
      webApiAkMasked: maskSecret(baiduWebApiAk),
      webApiAkFromEnv: baiduWebApiAkFromEnv && !baidu.webApiAk,
      agentPlanSkConfigured: Boolean(baiduAgentPlanSk),
      agentPlanSkMasked: maskSecret(baiduAgentPlanSk),
      agentPlanSkFromEnv: baiduAgentPlanSkFromEnv && !baidu.agentPlanSk,
    },
    // 旧字段保留：rev21 的客户端读的是这几个扁平键，别把已发布的读取路径弄坏
    configured: Boolean(amap.enabled && amap.webKey),
    webKeyConfigured: Boolean(amap.webKey),
    enabled: amap.enabled === true,
    webKeyMasked: maskSecret(amap.webKey),
    path: mapConfigPath(),
  };
}

// 把地图配置里的百度凭证桥接给子进程：python 侧的 skill 读的是
// BMAP_WEBAPI_AK / BAIDU_MAP_AUTH_TOKEN，面板里存的值不落到环境变量就没人用得上。
// 高德走 TIANYUAN_MAP_CONFIG_PATH（沿用工具箱既有约定，amap_support.py 自己读文件）。
function mapConfigEnv() {
  const stored = readMapConfig();
  const baidu = stored.baidu && typeof stored.baidu === 'object' ? stored.baidu : {};
  const extra = { TIANYUAN_MAP_CONFIG_PATH: mapConfigPath() };
  if (baidu.webApiAk && !process.env.BMAP_WEBAPI_AK) extra.BMAP_WEBAPI_AK = String(baidu.webApiAk);
  if (baidu.agentPlanSk && !process.env.BAIDU_MAP_AUTH_TOKEN) extra.BAIDU_MAP_AUTH_TOKEN = String(baidu.agentPlanSk);
  return extra;
}

function defaultOutputDir(sub) {
  return join(homedir(), 'Documents', '天源评估', '个人工作台', '数据工具输出', sub);
}

function ensureDir(p) {
  const dir = String(p || '').trim();
  if (!dir) return '';
  const abs = resolve(dir);
  try {
    if (!existsSync(abs)) mkdirSync(abs, { recursive: true });
  } catch (e) {
    // EPERM/EACCES 是「这个目录不让写」，不是「路径写错了」；分开说，用户才知道该改哪一个
    throw new Error('无法创建输出目录：' + abs + '（' + String((e && (e.code || e.message)) || e) + '）。'
      + '请换一个当前用户可以写入的目录，例如 ' + join(homedir(), 'Documents') + ' 下的子目录。');
  }
  return statSync(abs).isDirectory() ? abs : '';
}

// ---------- 子进程 + 行协议 ----------
function spawnLines(command, args, opts) {
  let child;
  try {
    child = spawn(command, args, { windowsHide: true, ...opts });
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
  const handle = { child, closed: false, exitCode: null };
  return { ok: true, handle };
}

function collectLines(handle, onLine) {
  return new Promise((resolvePromise) => {
    const { child } = handle;
    const r1 = createInterface({ input: child.stdout });
    const r2 = createInterface({ input: child.stderr });
    r1.on('line', line => onLine(String(line), 'stdout'));
    r2.on('line', line => onLine(String(line), 'stderr'));
    child.on('error', (e) => {
      if (handle.closed) return;
      handle.closed = true;
      resolvePromise({ ok: false, error: String((e && e.message) || e) });
    });
    child.on('close', (code, signal) => {
      if (handle.closed) return;
      handle.closed = true;
      handle.exitCode = code;
      resolvePromise({ ok: true, code, signal: signal || null });
    });
  });
}

// ---------- 任务表（前端按 1.5s 轮询同名 status） ----------
const tasks = new Map();

function newTask(key) {
  const t = {
    key,
    status: 'running',
    percent: 0,
    message: '',
    error: '',
    startedAt: new Date().toISOString(),
    finishedAt: '',
    progress: [],
    result: null,
    handle: null,
    paused: false,
    stopRequested: false,
  };
  tasks.set(key, t);
  return t;
}

function pushProgress(task, entry) {
  if (!task || task.status !== 'running') return;
  if (task.paused && entry.kind !== 'stderr') return;
  task.progress.push({ at: new Date().toISOString(), ...entry });
  if (task.progress.length > 400) task.progress.splice(0, task.progress.length - 400);
}

function finishTask(task, status, payload) {
  if (!task || task.status !== 'running') return;
  task.status = status;
  task.percent = status === 'done' ? 100 : Math.max(0, Number(payload && payload.percent) || task.percent || 0);
  task.message = (payload && (payload.message || payload.reason)) || task.message;
  task.error = status === 'failed' ? String((payload && (payload.reason || payload.error)) || task.error || '任务失败') : '';
  // 客户端按扁平字段读取结果（res.excelPath / res.results / res.workbook_path …）；
  // 后端习惯把业务结果挂在 payload.result 里，这里摊平到顶层，避免结果按钮全部消失。
  const inner = payload && payload.result && typeof payload.result === 'object' ? payload.result : null;
  task.result = inner ? { ...payload, ...inner } : (payload || null);
  task.finishedAt = new Date().toISOString();
}

function taskView(task) {
  if (!task) return null;
  const { handle, ...rest } = task;
  return rest;
}

function stopTask(task) {
  if (!task || task.status !== 'running' || !task.handle) return false;
  task.stopRequested = true;
  try { task.handle.child.kill(); } catch (e) { /* 已退出 */ }
  return true;
}

// ---------- 浙江土地市场网：行政区 ----------
const ZJ_DISTRICT_URLS = [
  'https://www.zjzrzyjy.com/trade/uniportal/index/districtList',
  'https://www.zjzrzyjy.com/trade/uniread/index/districtList',
  'https://www.zjzrzyjy.com/trade/view/preApply/preAnnouncement/districtList',
];

const ZJ_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Referer': 'https://www.zjzrzyjy.com/landView/land-bidding',
};

function normalizeZjRegion(node, depth) {
  if (!node || typeof node !== 'object') return null;
  const code = String(node.districtCode || node.code || '').trim();
  const name = String(node.districtName || node.name || '').trim();
  if (!code || !name) return null;
  const kids = Array.isArray(node.children) ? node.children : [];
  return {
    code,
    name,
    children: depth >= 3 ? [] : kids.map(k => normalizeZjRegion(k, depth + 1)).filter(Boolean),
  };
}

let zjRegionCache = null;
let zjRegionCacheAt = 0;

async function loadZjRegions(force) {
  if (!force && zjRegionCache && Date.now() - zjRegionCacheAt < 30 * 60 * 1000) return zjRegionCache;
  const errors = [];
  for (const url of ZJ_DISTRICT_URLS) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      let resp;
      try {
        resp = await fetch(url, { headers: ZJ_HEADERS, signal: ctrl.signal });
      } finally { clearTimeout(timer); }
      if (!resp.ok) { errors.push(url + ' → HTTP ' + resp.status); continue; }
      const ct = String(resp.headers.get('content-type') || '');
      const text = await resp.text();
      if (!/json/i.test(ct) && !text.trim().startsWith('{')) {
        errors.push(url + ' → 返回内容不是 JSON');
        continue;
      }
      let payload;
      try { payload = JSON.parse(text); } catch (e) { errors.push(url + ' → JSON 解析失败'); continue; }
      if (payload && payload.code !== undefined && Number(payload.code) !== 0) {
        errors.push(url + ' → 业务码 ' + payload.code + ' ' + (payload.message || ''));
        continue;
      }
      const list = Array.isArray(payload && payload.data) ? payload.data : [];
      const regions = list.map(n => normalizeZjRegion(n, 0)).filter(Boolean);
      if (!regions.length) { errors.push(url + ' → 行政区为空'); continue; }
      zjRegionCache = regions;
      zjRegionCacheAt = Date.now();
      return regions;
    } catch (e) {
      errors.push(url + ' → ' + String((e && e.message) || e));
    }
  }
  const err = new Error('浙江土地市场网行政区接口全部不可用：' + errors.join('；'));
  err.details = errors;
  throw err;
}

// ---------- 阿里拍卖/租赁用的全国行政区目录 ----------
let catalogCache = null;

function loadRegionCatalog() {
  if (catalogCache) return catalogCache;
  const root = toolboxRoot();
  const candidates = [
    root && join(root, 'extension', 'src', 'data', 'china-regions.js'),
    root && join(root, 'extension', 'data', 'china-regions.js'),
    // 随包副本：root 已经指向随包目录时上面两项就命中了；这里兜住「外部工具箱存在但没装行政区数据」的情况。
    join(BUNDLED_TOOLBOX, 'extension', 'src', 'data', 'china-regions.js'),
    join(BUNDLED_TOOLBOX, 'extension', 'data', 'china-regions.js'),
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const text = readFileSync(file, 'utf8');
      const start = text.indexOf('[');
      const end = text.lastIndexOf(']');
      if (start < 0 || end <= start) continue;
      const parsed = JSON.parse(text.slice(start, end + 1));
      if (Array.isArray(parsed) && parsed.length) { catalogCache = parsed; return catalogCache; }
    } catch (e) { /* 换下一个候选 */ }
  }
  catalogCache = [];
  return catalogCache;
}

// ---------- 历史结果 ----------
function readHistoryFile(file) {
  const raw = readFileSync(file, 'utf8');
  const payload = JSON.parse(raw);
  const items = Array.isArray(payload && payload.items) ? payload.items : [];
  const outputs = (payload && payload.outputs) || {};
  const dir = dirname(file);
  return {
    payload,
    recordCount: items.length,
    request: (payload && payload.request) || {},
    outputs,
    htmlPath: outputs.html ? join(dir, outputs.html) : '',
    mapPath: outputs.map ? join(dir, outputs.map) : '',
    excelPath: outputs.excel ? join(dir, outputs.excel) : '',
  };
}

function listHistory(dir) {
  const abs = String(dir || '').trim();
  if (!abs || !isAbsolute(abs) || !existsSync(abs) || !statSync(abs).isDirectory()) {
    return { ok: false, error: '历史目录无效或不存在：' + (abs || '(空)') };
  }
  // 成果（含 *_history.json）统一存放在输出目录下的查询子文件夹中，顶层保持平铺兼容旧产物。
  const entries = [{ dir: abs, depth: 0 }];
  const seen = new Set([abs]);
  const historyFiles = [];
  while (entries.length) {
    const { dir: cur, depth } = entries.shift();
    let names = [];
    try { names = readdirSync(cur); } catch (e) { continue; }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const full = join(cur, name);
      let st;
      try { st = statSync(full); } catch (e) { continue; }
      if (st.isDirectory()) {
        if (depth < 2 && !seen.has(full)) { seen.add(full); entries.push({ dir: full, depth: depth + 1 }); }
      } else if (/_history\.json$/i.test(name)) {
        historyFiles.push(full);
      }
    }
  }
  const items = [];
  for (const full of historyFiles) {
    const name = basename(full);
    let recordCount = 0;
    let label = name.replace(/_history\.json$/i, '');
    try {
      const info = readHistoryFile(full);
      recordCount = info.recordCount;
      const bucket = info.request && (info.request.county || info.request.district || info.request.location);
      if (bucket) label = label + ' · ' + bucket;
    } catch (e) { continue; }
    items.push({
      path: full,
      name,
      label,
      recordCount,
      modified: statSync(full).mtime.toISOString(),
    });
  }
  items.sort((a, b) => String(b.modified).localeCompare(String(a.modified)));
  return { ok: true, directory: abs, items };
}

// ---------- 土地抓取任务 ----------
const LAND_KEY = 'land';

function landRequestFromBody(body) {
  const b = body && typeof body === 'object' ? body : {};
  const outputDirectory = ensureDir(b.outputDirectory) || ensureDir(defaultOutputDir('浙江土地成交公示'));
  if (!outputDirectory) throw new Error('无法创建输出目录');
  const uses = Array.isArray(b.landUses) ? b.landUses.filter(x => typeof x === 'string') : [];
  const request = {
    district: String(b.district || ''),
    county: String(b.county || ''),
    location: String(b.location || ''),
    startDate: String(b.startDate || ''),
    endDate: String(b.endDate || ''),
    landUses: uses,
    generateMap: b.generateMap !== false,
    maxPages: Math.max(1, Math.min(200, Number(b.maxPages) || 200)),
    outputDirectory,
    provinceWide: b.provinceWide === undefined
      ? (!b.district && !b.county && !String(b.location || '').trim())
      : b.provinceWide === true,
  };
  if (b.historyPath) {
    request.historyPath = String(b.historyPath);
    request.historyRefresh = b.historyRefresh !== false;
  }
  return request;
}

// 在搜索树里找某个 skills 下的脚本；返回绝对路径或空串。
function findSkillScript(...parts) {
  for (const tree of scriptTrees()) {
    const p = join(tree, ...parts);
    if (existsSync(p)) return p;
  }
  return '';
}

function landRun(body) {
  const running = tasks.get(LAND_KEY);
  if (running && running.status === 'running') return { ok: false, error: '已有土地抓取任务在运行中' };
  const script = findSkillScript('zj-land-publicity', 'land_publicity_runner.py');
  if (!script) {
    return {
      ok: false,
      code: 'DT_SCRIPT_MISSING',
      error: '缺少浙江土地市场网抓取脚本 zj-land-publicity/land_publicity_runner.py（随包副本里也没有）',
      hint: '重装或升级「个人工作台」插件可恢复随包脚本；也可以设置 DSH_DT_TOOLBOX 指向含 skills/ 的评估工具箱目录。',
    };
  }

  let request;
  try { request = landRequestFromBody(body); }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }

  const task = newTask(LAND_KEY);
  task.message = '正在启动抓取进程…';
  pushProgress(task, { kind: 'progress', message: '输出目录：' + request.outputDirectory });

  const started = spawnLines(pythonBin(), ['-X', 'utf8', '-u', script, '--request-json', JSON.stringify(request)], {
    cwd: dirname(script),
    env: {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
      ...mapConfigEnv(),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!started.ok) {
    finishTask(task, 'failed', { reason: '无法启动 Python：' + started.error });
    return { ok: false, error: started.error };
  }
  task.handle = started.handle;

  let finalPayload = null;
  collectLines(started.handle, (line, stream) => {
    const text = line.trim();
    if (stream === 'stderr') {
      if (text) pushProgress(task, { kind: 'stderr', text });
      return;
    }
    if (text.startsWith('TY_LAND_PROGRESS:')) {
      let p;
      try { p = JSON.parse(text.slice('TY_LAND_PROGRESS:'.length)); } catch (e) { return; }
      task.percent = Math.max(task.percent, Number(p.percent) || 0);
      if (p.message) task.message = String(p.message);
      pushProgress(task, {
        kind: 'progress',
        message: String(p.message || ''),
        fetched: p.fetched,
        written: p.written,
      });
      return;
    }
    if (text.startsWith('TY_LAND_RESULT:')) {
      try { finalPayload = JSON.parse(text.slice('TY_LAND_RESULT:'.length)); } catch (e) { finalPayload = { ok: false, reason: '抓取结果解析失败' }; }
      return;
    }
    if (text) pushProgress(task, { kind: 'progress', message: text });
  }).then((exit) => {
    task.handle = null;
    if (task.stopRequested) {
      finishTask(task, 'failed', { reason: '任务已被终止' });
      return;
    }
    if (!exit.ok) { finishTask(task, 'failed', { reason: '抓取进程异常：' + exit.error }); return; }
    if (!finalPayload) {
      finishTask(task, 'failed', { reason: exit.code === 0 ? '抓取进程未返回结果（TY_LAND_RESULT 缺失）' : '抓取进程失败，退出码 ' + exit.code });
      return;
    }
    const result = {
      excelPath: finalPayload.excelPath || '',
      htmlPath: finalPayload.htmlPath || '',
      mapPath: finalPayload.mapPath || '',
      coordsPath: finalPayload.coordsPath || '',
      historyPath: finalPayload.historyPath || '',
      // 成果已进入查询子文件夹，「打开输出目录」直接打开子目录而不是外层
      outputDirectory: finalPayload.excelPath ? dirname(finalPayload.excelPath) : request.outputDirectory,
      results: Array.isArray(finalPayload.results) ? finalPayload.results : [],
      fetchedCount: finalPayload.fetchedCount,
      filteredCount: finalPayload.filteredCount,
      writtenCount: finalPayload.writtenCount,
      querySignature: finalPayload.querySignature,
      historyMode: finalPayload.historyMode,
    };
    if (finalPayload.ok) {
      finishTask(task, 'done', { percent: 100, message: '已写出 ' + (result.writtenCount || 0) + ' 条', result });
    } else {
      finishTask(task, 'failed', {
        percent: finalPayload.percent,
        reason: String(finalPayload.reason || finalPayload.errorCode || '抓取失败'),
        result,
      });
    }
  });

  return { ok: true, started: true, request };
}

// ---------- 58同城分类信息（playwright，宿主只负责行协议与任务表） ----------
const WB58_KEY = 'wb58';
// 与 skill 的 CATEGORIES 一一对应：宿主侧做白名单校验，未知分类不让进到 python
const WB58_CATEGORIES = {
  changfang: '厂房出租', changfang_zhuanrang: '厂房转让', changfang_sale: '厂房出售',
  tudi: '土地出租', tudigengdi: '土地耕地',
  shangpu: '商铺出租', shangpucs: '商铺出售', shengyizr: '生意转让',
  zhaozu: '写字楼出租', cheku: '车位出租', cangkucf: '仓库出租',
  ershoufang: '二手房', xinfang: '新房楼盘',
};
const WB58_CITIES = {
  hz: '杭州', jinan: '济南', qingdao: '青岛', yantai: '烟台', linyi: '临沂', lanshan: '兰山',
  tancheng: '郯城', pizhou: '邳州',
};
// 区县走 m.58.com 子域名；新房只有城市级入口（skill 内部会把区县换成母城市后置过滤）
const WB58_DISTRICTS = {
  gongshu: '杭州拱墅', binjiang: '杭州滨江', xihuqu: '杭州西湖', hzshangcheng: '杭州上城', xiaoshan: '杭州萧山',
};

function wb58RequestFromBody(body) {
  const b = body && typeof body === 'object' ? body : {};
  const city = String(b.city || '').trim();
  if (!city) throw new Error('请选择城市或区县');
  if (!/^[a-z0-9]{1,24}$/.test(city)) throw new Error('城市/区县代码只能是字母数字');
  const category = String(b.category || 'changfang').trim();
  if (!WB58_CATEGORIES[category]) throw new Error('不支持的分类：' + category);
  const pages = Math.max(1, Math.min(50, Number(b.pages) || 3));
  const outputDirectory = ensureDir(b.outputDirectory) || ensureDir(defaultOutputDir('58同城'));
  if (!outputDirectory) throw new Error('无法创建输出目录');
  return { city, category, pages, outputDirectory };
}

function wb58Run(body) {
  const running = tasks.get(WB58_KEY);
  if (running && running.status === 'running') return { ok: false, error: '已有58同城采集任务在运行中' };
  const script = findSkillScript('58-crawler', 'wb58_runner.py');
  if (!script) {
    // 58 同城的采集脚本从未随任何版本的评估工具箱发布（v0.2.4/0.2.5/0.2.7 都没有），
    // 随包副本同样没有 → 这不是用户环境问题，说清楚免得让人反复折腾。
    return {
      ok: false,
      code: 'DT_SCRIPT_NOT_SHIPPED',
      error: '58同城采集脚本 wb58_runner.py 尚未随插件或评估工具箱发布，当前无法使用',
      hint: '该功能需要上游提供 58-crawler/wb58_runner.py 才能启用。其余数据工具（浙江土地市场网、表格与底稿工具、折旧摊销）不受影响。',
    };
  }

  let request;
  try { request = wb58RequestFromBody(body); }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }

  const task = newTask(WB58_KEY);
  task.message = '正在启动采集进程…';
  pushProgress(task, { kind: 'progress', message: '输出目录：' + request.outputDirectory });

  const started = spawnLines(pythonBin(), ['-X', 'utf8', '-u', script, '--request-json', JSON.stringify(request)], {
    cwd: dirname(script),
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
  if (!started.ok) {
    finishTask(task, 'failed', { reason: '无法启动采集进程：' + started.error });
    return { ok: false, error: started.error };
  }
  task.handle = started.handle;
  let finalPayload = null;
  collectLines(started.handle, (text) => {
    if (text.startsWith('TY58_PROGRESS:')) {
      // ESM 模块是严格模式：未声明的赋值会抛 ReferenceError，被下面 catch 吞掉后进度行就静默丢了
      let p;
      try { p = JSON.parse(text.slice('TY58_PROGRESS:'.length)); } catch (e) { return; }
      task.percent = Math.max(task.percent, Number(p.percent) || 0);
      if (p.message) task.message = String(p.message);
      pushProgress(task, { kind: 'progress', message: String(p.message || ''), fetched: p.fetched, written: p.written });
      return;
    }
    if (text.startsWith('TY58_RESULT:')) {
      try { finalPayload = JSON.parse(text.slice('TY58_RESULT:'.length)); } catch (e) { finalPayload = { ok: false, reason: '采集结果解析失败' }; }
      return;
    }
    if (text) pushProgress(task, { kind: 'progress', message: text });
  }).then((exit) => {
    task.handle = null;
    if (task.stopRequested) { finishTask(task, 'failed', { reason: '任务已被终止' }); return; }
    if (!exit.ok) { finishTask(task, 'failed', { reason: '采集进程异常：' + exit.error }); return; }
    if (!finalPayload) {
      finishTask(task, 'failed', { reason: exit.code === 0 ? '采集进程未返回结果（TY58_RESULT 缺失）' : '采集进程失败，退出码 ' + exit.code });
      return;
    }
    const result = {
      excelPath: finalPayload.excelPath || '',
      markdownPath: finalPayload.markdownPath || '',
      outputDirectory: finalPayload.outputDirectory || request.outputDirectory,
      count: finalPayload.count,
      cityName: finalPayload.cityName,
      catName: finalPayload.catName,
      logs: Array.isArray(finalPayload.logs) ? finalPayload.logs : [],
    };
    if (finalPayload.ok) {
      finishTask(task, 'done', { percent: 100, message: '已采集 ' + (result.count || 0) + ' 条', result });
    } else {
      finishTask(task, 'failed', {
        percent: finalPayload.percent,
        reason: String(finalPayload.reason || finalPayload.errorCode || '采集失败'),
        result,
      });
    }
  });

  return { ok: true, started: true, request };
}
const BATCH_TOOLS = {
  'table-format': { script: ['table-format', 'scripts', 'format_word_tables.py'], suffix: '-表格设置', accept: ['.docx'] },
  'detail-print-format': { script: ['appraisal-detail-print-format', 'scripts', 'adjust_appraisal_detail_print.py'], suffix: '-打印版', accept: ['.xlsx', '.xlsm'] },
  'declaration-print-format': { script: ['appraisal-declaration-print-format', 'scripts', 'adjust_appraisal_declaration_print.py'], suffix: '-申报表', accept: ['.xlsx', '.xlsm'] },
  'link-restore': { script: ['asset-link-restore', 'scripts', 'restore_links.py'], suffix: '-链接恢复', accept: ['.xlsx'] },
};

function collectFiles(inputPaths, accepts) {
  const out = [];
  const walk = (p, depth) => {
    if (out.length >= 500 || depth > 6) return;
    let st;
    try { st = statSync(p); } catch (e) { return; }
    if (st.isDirectory()) {
      let names = [];
      try { names = readdirSync(p); } catch (e) { return; }
      names.sort();
      for (const name of names) walk(join(p, name), depth + 1);
      return;
    }
    if (!st.isFile()) return;
    if (accepts && accepts.length && !accepts.includes(extname(p).toLowerCase())) return;
    out.push(p);
  };
  for (const raw of inputPaths) {
    const p = String(raw || '').trim();
    if (!p || !isAbsolute(p)) continue;
    walk(p, 0);
  }
  return out;
}

function batchRun(toolId, body) {
  const spec = BATCH_TOOLS[toolId];
  if (!spec) return { ok: false, error: '未知工具：' + toolId };
  const running = tasks.get(toolId);
  if (running && running.status === 'running') return { ok: false, error: '该工具已有任务在运行' };

  const trees = scriptTrees();
  const usable = trees.find(tree => existsSync(join(tree, ...spec.script)) &&
    (toolId !== 'declaration-print-format' || existsSync(join(tree, ...BATCH_TOOLS['detail-print-format'].script))));
  if (!usable) {
    return {
      ok: false,
      error: '缺少该批量工具及其依赖脚本：' + spec.script.join('/'),
      code: 'DT_SCRIPT_MISSING',
      hint: '这个脚本不随插件发布，随包副本和外部工具箱里都没有。装外部评估工具箱（%LOCALAPPDATA%\\AppraisalToolbox）后重试，或设置 DSH_DT_TOOLBOX 指向含 skills/ 的目录。',
    };
  }
  const script = join(usable, ...spec.script);

  const b = body && typeof body === 'object' ? body : {};
  const outputMode = ['overwrite', 'copy_in_source', 'new_directory'].includes(b.outputMode) ? b.outputMode : 'copy_in_source';
  if (toolId === 'link-restore' && outputMode === 'overwrite') return { ok: false, error: '链接恢复不支持覆盖源文件，请选择副本或指定目录' };
  const files = collectFiles(Array.isArray(b.inputPaths) ? b.inputPaths : [], spec.accept);
  if (!files.length) return { ok: false, error: '没有找到可处理的文件（请填写 .' + spec.accept.join('/.') + ' 路径）' };
  let outputDir = '';
  if (outputMode === 'new_directory') {
    outputDir = ensureDir(b.outputDirectory);
    if (!outputDir) return { ok: false, error: '输出方式为「指定目录」时必须填写一个已存在的目录' };
  }

  const task = newTask(toolId);
  task.total = files.length;
  task.message = '共 ' + files.length + ' 个文件';
  pushProgress(task, { kind: 'progress', message: '共 ' + files.length + ' 个文件，输出方式：' + outputMode });

  (async () => {
    const results = [];
    let python = pythonBin();
    if (toolId !== 'table-format') {
      const controller = new AbortController();
      const timer = setInterval(() => { if (task.stopRequested) controller.abort(); }, 100);
      let diagnostic;
      try {
        const env = { ...process.env };
        if (env.DSH_DT_PYTHON) env.DSH_WORKBENCH_PYTHON = env.DSH_DT_PYTHON;
        else if (!env.DSH_WORKBENCH_PYTHON && !env.WORKBENCH_PYTHON && isAbsolute(python)) env.WORKBENCH_PYTHON = python;
        diagnostic = await diagnosePythonEnvironmentAsync({ env, signal: controller.signal });
      } finally { clearInterval(timer); }
      if (!diagnostic.ok || task.stopRequested) {
        const reason = task.stopRequested ? '任务已取消' : '未找到可用的 Python 3.10+ 与 openpyxl（' + diagnostic.reason + '）';
        finishTask(task, 'failed', { message: reason, reason, result: { results, total: 0, failed: 0 } });
        return;
      }
      python = diagnostic.executable;
    }
    for (let i = 0; i < files.length; i += 1) {
      const source = files[i];
      if (task.stopRequested) break;
      const destDir = outputMode === 'new_directory' ? outputDir : dirname(source);
      const ext = extname(source);
      const stem = basename(source, ext);
      const target = outputMode === 'overwrite'
        ? source
        : join(destDir, stem + spec.suffix + ext);
      let stagingDir = '';
      let staging = join(destDir, '.' + stem + '.dt-' + process.pid + '-' + i + ext);
      task.percent = Math.round((i / files.length) * 100);
      task.message = '正在处理 ' + basename(source);
      pushProgress(task, { kind: 'progress', message: '正在处理 ' + basename(source) });
      try {
        if (toolId === 'link-restore') {
          stagingDir = mkdtempSync(join(destDir, '.dt-link-'));
          staging = join(stagingDir, basename(source));
        }
        copyFileSync(source, staging);
        const args = toolId === 'link-restore'
          ? ['-X', 'utf8', '-u', script, staging]
          : ['-X', 'utf8', '-u', script, staging, '--no-backup'];
        const started = spawnLines(python, args, {
          cwd: dirname(script),
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', ...mapConfigEnv() },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        if (!started.ok) throw new Error('无法启动 Python：' + started.error);
        const exit = await collectLines(started.handle, (line, stream) => {
          const text = line.trim();
          if (!text) return;
          let message = text;
          try {
            const parsed = JSON.parse(text);
            if (parsed && parsed.event === 'formatted') message = '已设置 ' + (parsed.tableCount || 0) + ' 个表格';
            else if (parsed && parsed.event === 'saved') message = '已保存 ' + (parsed.fileName || basename(target));
          } catch (e) { /* 原文 */ }
          pushProgress(task, { kind: stream === 'stderr' ? 'stderr' : 'progress', message, text: stream === 'stderr' ? text : undefined });
        });
        if (!exit.ok) throw new Error(exit.error);
        if (exit.code !== 0) throw new Error('脚本退出码 ' + exit.code);
        if (toolId === 'link-restore') {
          const generated = join(stagingDir, stem + '_链接恢复.xlsx');
          if (!existsSync(generated) || !statSync(generated).isFile() || statSync(generated).size === 0) {
            throw new Error('脚本未生成有效的链接恢复工作簿：' + basename(generated));
          }
          // 独占创建防止覆盖源文件、其他输入文件或已有成果（包含符号链接）。
          copyFileSync(generated, target, constants.COPYFILE_EXCL);
        } else {
          if (outputMode === 'overwrite') rmSync(source, { force: true });
          renameSync(staging, target);
        }
        results.push({ ok: true, sourcePath: source, outputPath: target, outputMode });
        pushProgress(task, { kind: 'progress', message: '完成 ' + basename(target) });
      } catch (e) {
        if (toolId !== 'link-restore') try { rmSync(staging, { force: true }); } catch (_) { /* 已清理 */ }
        results.push({ ok: false, sourcePath: source, error: String((e && e.message) || e) });
        pushProgress(task, { kind: 'progress', message: '失败 ' + basename(source) + '：' + String((e && e.message) || e) });
      } finally {
        if (stagingDir) try { rmSync(stagingDir, { recursive: true, force: true }); } catch (_) { /* 已清理 */ }
      }
    }
    task.percent = 100;
    const failed = results.filter(r => !r.ok).length;
    finishTask(task, failed === results.length ? 'failed' : 'done', {
      percent: 100,
      message: '完成 ' + (results.length - failed) + ' 个，失败 ' + failed + ' 个',
      reason: failed === results.length ? '全部文件处理失败' : '',
      result: { results, total: results.length, failed },
    });
  })();

  return { ok: true, started: true, total: files.length };
}

// ---------- 折旧摊销与资本性支出预测 ----------
const DEP_KEY = 'dep';

function depScript() {
  return findSkillScript('depreciation-capex-forecast', 'scripts', 'workflow.py');
}

function depRun(kind, body) {
  const running = tasks.get(DEP_KEY);
  if (running && running.status === 'running') return { ok: false, error: '已有折旧任务在运行' };
  const script = depScript();
  if (!script || !existsSync(script)) {
    return {
      ok: false,
      code: 'DT_SCRIPT_MISSING',
      error: '缺少折旧摊销预测脚本 depreciation-capex-forecast/scripts/workflow.py（随包副本里也没有）',
      hint: '重装或升级「个人工作台」插件可恢复随包脚本。',
    };
  }
  const b = body && typeof body === 'object' ? body : {};
  const map = {
    prepare: ['prepare'],
    preflight: ['preflight', '--input', String(b.input || '')],
    run: ['run', '--input', String(b.input || '')],
  };
  let args = map[kind];
  if (!args) return { ok: false, error: '不支持的操作：' + kind };
  if (kind === 'prepare' && b.output) args = ['prepare', '--output', String(b.output)];
  if (kind === 'run' && b.withDetails) args = [...args, '--with-details'];
  if (kind !== 'prepare' && !b.input) return { ok: false, error: '请先填写工作簿路径' };

  const task = newTask(DEP_KEY);
  task.message = '正在执行 ' + kind;
  const started = spawnLines(pythonBin(), ['-X', 'utf8', '-u', script, ...args], {
    cwd: dirname(script),
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!started.ok) { finishTask(task, 'failed', { reason: started.error }); return { ok: false, error: started.error }; }
  task.handle = started.handle;
  let stdout = '';
  collectLines(started.handle, (line, stream) => {
    const text = line.trim();
    if (!text) return;
    if (stream === 'stdout') stdout += text + '\n';
    pushProgress(task, { kind: stream === 'stderr' ? 'stderr' : 'progress', message: text, text: stream === 'stderr' ? text : undefined });
  }).then((exit) => {
    task.handle = null;
    if (task.stopRequested) { finishTask(task, 'failed', { reason: '任务已被终止' }); return; }
    if (!exit.ok || exit.code !== 0) {
      finishTask(task, 'failed', { reason: '折旧任务失败（退出码 ' + (exit.code === undefined ? '?' : exit.code) + '）' });
      return;
    }
    let payload = null;
    for (const line of stdout.split('\n')) {
      const t = line.trim();
      if (!t.startsWith('{')) continue;
      try { payload = JSON.parse(t); } catch (e) { /* 非 JSON 行 */ }
    }
    finishTask(task, 'done', { percent: 100, message: '折旧任务完成', result: payload || { stdout } });
  });
  return { ok: true, started: true };
}

// ---------- 依赖浏览器驱动的数据源 ----------
const BROWSER_DEPS = {
  anjuke: { name: '安居客案例采集', need: 'playwright（Python 浏览器驱动）' },
  auction: { name: '阿里司法拍卖', need: 'opencli 浏览器命令行' },
  lease: { name: '阿里资产租赁', need: 'opencli 浏览器命令行' },
};

function browserDependencyError(mod) {
  const spec = BROWSER_DEPS[mod] || { name: mod, need: '浏览器驱动' };
  return {
    ok: false,
    code: 'DT_BROWSER_DRIVER_MISSING',
    error: spec.name + '：当前插件尚未实现该数据源，暂时不可用。'
      + '浙江土地市场网、运行历史、表格与底稿工具、折旧摊销预测不受影响。',
  };
}

function safeOpenPath(rawPath, reveal) {
  const p = String(rawPath || '').trim();
  if (!p || !isAbsolute(p)) return { ok: false, error: '路径无效（必须为绝对路径）' };
  if (!existsSync(p)) return { ok: false, error: '文件或目录不存在：' + p };
  return openShell(p, !!reveal).then(r => ({ ...(r || {}), path: p }));
}

const OPEN_URL_HOSTS = new Set([
  'www.zjzrzyjy.com', 'zjzrzyjy.com',
  'sf.taobao.com', 'zc-paimai.taobao.com', 'zc-item.taobao.com', 'www.taobao.com', 'paimai.taobao.com',
  'www.anjuke.com', 'anjuke.com', 'sh.anjuke.com', 'hz.anjuke.com',
  'm.58.com', '58.com', 'www.58.com', 'mfang.58.com',
]);

function openExternal(url) {
  let u;
  try { u = new URL(String(url || '')); } catch (e) { return Promise.resolve({ ok: false, error: '地址格式不正确' }); }
  if (u.protocol !== 'https:') return Promise.resolve({ ok: false, error: '只允许打开 https 地址' });
  if (!OPEN_URL_HOSTS.has(u.hostname)) {
    return Promise.resolve({ ok: false, error: '不在允许打开的域名白名单内：' + u.hostname });
  }
  const cmd = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', u.href] : [u.href];
  return new Promise((resolvePromise) => {
    try {
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
      child.once('error', () => resolvePromise({ ok: false, error: '无法打开系统浏览器' }));
      child.once('spawn', () => { try { child.unref(); } catch (e) { /* 已退出 */ } resolvePromise({ ok: true, url: u.href }); });
    } catch (e) {
      resolvePromise({ ok: false, error: '无法打开系统浏览器' });
    }
  });
}

function sourceUrlFor(mod, request) {
  const r = request && typeof request === 'object' ? request : {};
  const enc = (v) => encodeURIComponent(String(v == null ? '' : v));
  if (mod === 'auction') {
    const base = r.entry === 'zc' ? 'https://zc-paimai.taobao.com/list/' : 'https://sf.taobao.com/item_list.htm';
    const q = [];
    q.push('category=' + enc(r.propertyType === 'commercial' ? '50025969' : '50025968'));
    if (r.city) q.push('city=' + enc(r.city));
    if (r.keyword) q.push('q=' + enc(r.keyword));
    return { ok: true, url: base + '?' + q.join('&') };
  }
  if (mod === 'lease') {
    const q = [];
    if (r.city) q.push('city=' + enc(r.city));
    if (r.keyword) q.push('q=' + enc(r.keyword));
    return { ok: true, url: 'https://zc-paimai.taobao.com/list/?' + q.join('&') };
  }
  if (mod === 'wb58') {
    // 区县直接当子域名；新房只有城市级入口（mfang.58.com），列表页按 ?page= 翻页
    const cat = r.category || 'changfang';
    if (cat === 'xinfang') return { ok: true, url: 'https://mfang.58.com/' + enc(r.city || 'hz') + '/loupan/' };
    const path = { changfang: 'changfang/b1', changfang_zhuanrang: 'changfang/b3', changfang_sale: 'changfang/b5', tudi: 'tudi/b1', tudigengdi: 'tudi/b1' }[cat] || cat;
    return { ok: true, url: 'https://m.58.com/' + enc(r.city || '') + '/' + path + '/' };
  }
  if (mod === 'land') return { ok: true, url: 'https://www.zjzrzyjy.com/landView/land-bidding' };
  return { ok: false, error: '不支持的来源模块：' + mod };
}

// ---------- 路由表 ----------
export function dataToolsRoutes(PREFIX) {
  const base = (PREFIX || '/api/workbench') + '/dt';
  const readJson = async (req) => {
    try { return (await req.json()) || {}; } catch (e) { return {}; }
  };

  return [
    {
      // 前端首次进入「数据工具」时取一次，用于拍卖/租赁的省市县三级联动
      path: base + '/regions', methods: ['GET', 'HEAD'], fetch: async () => {
        try {
          const catalog = loadRegionCatalog();
          if (!catalog.length) return json({ ok: false, catalog: [], error: '未找到全国行政区目录（随包副本与外部评估工具箱里都没有 china-regions 数据）', code: 'DT_REGION_DATA_MISSING' });
          return json({ ok: true, rev: DT_REV, catalog });
        } catch (e) { return fail(String((e && e.message) || e)); }
      },
    },

    {
      // 浙江土地市场网行政区：直接问官网，不做本地硬编码
      path: base + '/land/regions', methods: ['GET', 'HEAD'], fetch: async (req) => {
        try {
          const u = new URL(req.url, 'http://127.0.0.1');
          const regions = await loadZjRegions(u.searchParams.get('refresh') === '1');
          return json({ ok: true, regions, rev: DT_REV });
        } catch (e) {
          return fail(String((e && e.message) || e), { regions: [] });
        }
      },
    },

    {
      path: base + '/land/run', methods: ['POST'], fetch: async (req) => {
        try {
          const body = await readJson(req);
          const r = landRun(body);
          return r.ok ? json(r) : json(r, 400);
        } catch (e) { return fail(String((e && e.message) || e)); }
      },
    },
    {
      path: base + '/land/status', methods: ['GET', 'HEAD'], fetch: async () => json({ ok: true, task: taskView(tasks.get(LAND_KEY) || null) }),
    },
    {
      path: base + '/land/stop', methods: ['POST'], fetch: async () => {
        const ok = stopTask(tasks.get(LAND_KEY));
        return json({ ok: true, stopped: ok });
      },
    },
    {
      // 58同城：与土地同款任务表 + 1.5s 轮询 status
      path: base + '/wb58/run', methods: ['POST'], fetch: async (req) => {
        try {
          const r = wb58Run(await readJson(req));
          return json(r, r.ok ? 200 : 400);
        } catch (e) { return fail(e); }
      },
    },
    {
      path: base + '/wb58/status', methods: ['GET', 'HEAD'], fetch: async () => json({ ok: true, task: taskView(tasks.get(WB58_KEY) || null) }),
    },
    {
      path: base + '/wb58/stop', methods: ['POST'], fetch: async () => {
        const ok = stopTask(tasks.get(WB58_KEY));
        return json({ ok: true, stopped: ok });
      },
    },
    {
      path: base + '/wb58/catalog', methods: ['GET', 'HEAD'], fetch: async () => json({
        ok: true,
        categories: Object.entries(WB58_CATEGORIES).map(([k, v]) => ({ value: k, label: v })),
        cities: Object.entries(WB58_CITIES).map(([k, v]) => ({ value: k, label: v })),
        districts: Object.entries(WB58_DISTRICTS).map(([k, v]) => ({ value: k, label: v })),
      }),
    },
    {
      // runner 是单次同步请求，没有暂停点；不要假装暂停，直接说清楚
      path: base + '/land/pause', methods: ['POST'], fetch: async () => {
        const t = tasks.get(LAND_KEY);
        if (!t || t.status !== 'running') return json({ ok: false, error: '当前没有运行中的土地抓取任务' }, 400);
        return json({ ok: false, error: '土地抓取是一次连续请求，不支持暂停；可以点「终止任务」结束本次抓取' }, 400);
      },
    },
    {
      path: base + '/land/resume', methods: ['POST'], fetch: async () => {
        const t = tasks.get(LAND_KEY);
        if (!t || t.status !== 'running') return json({ ok: false, error: '当前没有运行中的土地抓取任务' }, 400);
        return json({ ok: true, resumed: true, message: '任务一直在运行，无需恢复' });
      },
    },

    {
      path: base + '/history/list', methods: ['POST'], fetch: async (req) => {
        try {
          const body = await readJson(req);
          const r = listHistory(body.directory);
          return json(r, r.ok ? 200 : 400);
        } catch (e) { return fail(String((e && e.message) || e)); }
      },
    },
    {
      path: base + '/history/load', methods: ['POST'], fetch: async (req) => {
        try {
          const body = await readJson(req);
          const p = String(body.path || '').trim();
          if (!p || !isAbsolute(p) || !existsSync(p)) return json({ ok: false, error: '历史文件不存在：' + (p || '(空)') }, 400);
          const info = readHistoryFile(p);
          const results = (info.payload.items || []).map((it, index) => {
            const rec = it && typeof it === 'object' ? it : {};
            return {
              index: index + 1,
              location: rec.location || (rec.record && rec.record.content) || '',
              landUse: rec.land_use || '',
              areaSqm: rec.area_sqm,
              areaMu: rec.area_mu,
              dealPrice: rec.deal_price,
              dealTotalPrice: rec.deal_total_price,
              startPrice: rec.start_price,
              startTotalPrice: rec.start_total_price,
              transferee: rec.transferee || '',
              releaseTime: (rec.record && rec.record.releaseTime) || '',
              detailUrl: rec.detail_url || '',
            };
          });
          return json({
            ok: true,
            path: p,
            recordCount: info.recordCount,
            results,
            request: info.request,
            outputs: info.outputs,
            htmlPath: info.htmlPath,
            mapPath: info.mapPath,
            excelPath: info.excelPath,
            generatedAt: (info.payload && info.payload.generatedAt) || '',
            sourceMode: (info.payload && info.payload.sourceMode) || '',
          });
        } catch (e) { return fail(String((e && e.message) || e)); }
      },
    },

    {
      path: base + '/open', methods: ['POST'], fetch: async (req) => {
        try {
          const body = await readJson(req);
          const r = await safeOpenPath(body.path, body.reveal);
          return json(r, r.ok ? 200 : 400);
        } catch (e) { return fail(String((e && e.message) || e)); }
      },
    },
    {
      path: base + '/open-url', methods: ['POST'], fetch: async (req) => {
        try {
          const body = await readJson(req);
          const r = await openExternal(body.url);
          return json(r, r.ok ? 200 : 400);
        } catch (e) { return fail(String((e && e.message) || e)); }
      },
    },
    {
      path: base + '/source-url', methods: ['POST'], fetch: async (req) => {
        try {
          const body = await readJson(req);
          const r = sourceUrlFor(String(body.mod || ''), body.request);
          return json(r, r.ok ? 200 : 400);
        } catch (e) { return fail(String((e && e.message) || e)); }
      },
    },
    {
      path: base + '/current-url', methods: ['POST'], fetch: async () => json({
        ok: false,
        error: '宿主进程无法读取浏览器当前地址；请在浏览器里直接复制链接，或使用「打开来源页」。',
      }, 400),
    },

    {
      // GET 与 POST 必须写在同一条路由里：index.js 的路由注册循环按「路径」去重
      // （if (owners.has(r.path)) continue），拆成两条的话后一条会被整条跳过，
      // POST 就落到 connection.fetch 的兜底 404 —— 早期「保存失败：HTTP 404」就是这么来的。
      path: base + '/map-config', methods: ['GET', 'HEAD', 'POST'], fetch: async (req) => {
        if (!req || req.method === 'GET' || req.method === 'HEAD') return json(mapConfigSummary());
        try {
          const body = await readJson(req);
          const file = mapConfigPath();
          const stored = readMapConfig();
          if (body.clear === true) {
            // 「恢复默认底图」只清高德那一段。整份删文件会把同一文件里的百度配置一起抹掉，
            // 用户点高德的按钮却丢了百度的 Key，属于不可接受的副作用。
            const keepBaidu = stored.baidu && typeof stored.baidu === 'object' ? stored.baidu : null;
            const emptied = {
              version: 2,
              updatedAt: new Date().toISOString(),
              amap: { enabled: false, webKey: '', securityJsCode: '' },
              ...(keepBaidu ? { baidu: keepBaidu } : {}),
            };
            mkdirSync(dirname(file), { recursive: true });
            const tmp0 = file + '.' + process.pid + '.tmp';
            writeFileSync(tmp0, JSON.stringify(emptied, null, 2) + '\n', 'utf8');
            renameSync(tmp0, file);
            return json(mapConfigSummary({ ok: true, cleared: true }));
          }
          const prevAmap = stored.amap && typeof stored.amap === 'object' ? stored.amap : {};
          const prevBaidu = stored.baidu && typeof stored.baidu === 'object' ? stored.baidu : {};
          const segAmap = body.amap && typeof body.amap === 'object' ? body.amap : null;
          const segBaidu = body.baidu && typeof body.baidu === 'object' ? body.baidu : null;
          if (!segAmap && !segBaidu) return json({ ok: false, error: '没有要保存的配置段（amap / baidu）' }, 400);

          // 两块分别保存：只覆盖本次提交的那一段，另一段原样保留（前端两个区块分开用，
          // 保存百度不能把高德清掉，反之亦然）。
          let nextAmap = prevAmap;
          if (segAmap) {
            const enabled = segAmap.enabled === true;
            const preserve = segAmap.preserveExisting === true;
            const webKey = String(segAmap.webKey || (preserve ? prevAmap.webKey : '')).trim().slice(0, 256);
            // 与 webKey 同一口径：留空 + preserveExisting 表示「沿用原值」，
            // 只有明确传了非空值才覆盖（否则用户只是想改 Key 却把安全密钥清掉了）。
            const securityInput = String(segAmap.securityJsCode || '').trim().slice(0, 128);
            const securityJsCode = securityInput || (preserve ? String(prevAmap.securityJsCode || '') : '');
            if (enabled && !webKey) return json({ ok: false, error: '启用官方高德底图时必须填写 Key' }, 400);
            nextAmap = { enabled, webKey, securityJsCode };
          }
          let nextBaidu = prevBaidu;
          if (segBaidu) {
            const enabled = segBaidu.enabled === true;
            const preserve = segBaidu.preserveExisting === true;
            const webApiAk = String(segBaidu.webApiAk || (preserve ? prevBaidu.webApiAk : '')).trim().slice(0, 256);
            const agentPlanSk = String(segBaidu.agentPlanSk || (preserve ? prevBaidu.agentPlanSk : '')).trim().slice(0, 512);
            if (enabled && !webApiAk && !agentPlanSk) {
              return json({ ok: false, error: '启用百度地图时至少要填一个凭证：Web 服务 AK（BMAP_WEBAPI_AK）或 Agent Plan SK（BAIDU_MAP_AUTH_TOKEN）' }, 400);
            }
            nextBaidu = { enabled, webApiAk, agentPlanSk };
          }
          const payload = {
            version: 2,
            updatedAt: new Date().toISOString(),
            amap: nextAmap,
            baidu: nextBaidu,
          };
          mkdirSync(dirname(file), { recursive: true });
          const tmp = file + '.' + process.pid + '.tmp';
          writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
          renameSync(tmp, file);
          return json(mapConfigSummary({ ok: true }));
        } catch (e) { return fail(String((e && e.message) || e)); }
      },
    },

    // 批量表格 / 底稿工具（table-format / detail-print-format / declaration-print-format / link-restore）
    ...Object.keys(BATCH_TOOLS).flatMap((toolId) => ([
      {
        path: base + '/' + toolId + '/run', methods: ['POST'], fetch: async (req) => {
          try {
            const body = await readJson(req);
            const r = batchRun(toolId, body);
            return json(r, r.ok ? 200 : 400);
          } catch (e) { return fail(String((e && e.message) || e)); }
        },
      },
      {
        path: base + '/' + toolId + '/status', methods: ['GET', 'HEAD'], fetch: async () => json({ ok: true, task: taskView(tasks.get(toolId) || null) }),
      },
      {
        path: base + '/' + toolId + '/stop', methods: ['POST'], fetch: async () => json({ ok: true, stopped: stopTask(tasks.get(toolId)) }),
      },
    ])),

    // 折旧摊销与资本性支出预测
    {
      path: base + '/dep/status', methods: ['GET', 'HEAD'], fetch: async () => json({ ok: true, task: taskView(tasks.get(DEP_KEY) || null) }),
    },
    {
      path: base + '/dep/read', methods: ['POST'], fetch: async (req) => {
        try {
          const body = await readJson(req);
          const script = depScript();
          if (!script || !existsSync(script)) return json({ ok: false, error: '缺少折旧摊销预测脚本' }, 400);
          const input = String(body.input || '');
          if (!input) return json({ ok: false, error: '请先填写工作簿路径' }, 400);
          const sub = String(body.sub || 'status');
          const args = sub === 'status'
            ? ['-X', 'utf8', '-u', script, 'status', '--input', input]
            : ['-X', 'utf8', '-u', script, 'read', '--input', input, '--sheet', sub === 'read' ? 'summary' : sub];
          const started = spawnLines(pythonBin(), args, {
            cwd: dirname(script),
            env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          if (!started.ok) return json({ ok: false, error: started.error }, 500);
          let out = '';
          const exit = await collectLines(started.handle, (line) => { out += line + '\n'; });
          if (!exit.ok || exit.code !== 0) return json({ ok: false, error: (out || '读取失败').slice(0, 2000) }, 400);
          const trimmed = out.trim();
          if (trimmed.startsWith('{')) {
            try { return json(JSON.parse(trimmed)); } catch (e) { /* 落回文本 */ }
          }
          return json({ ok: true, output: trimmed });
        } catch (e) { return fail(String((e && e.message) || e)); }
      },
    },
    {
      path: base + '/dep/prepare', methods: ['POST'], fetch: async (req) => { const b = await readJson(req); const r = depRun('prepare', b); return json(r, r.ok ? 200 : 400); },
    },
    {
      path: base + '/dep/preflight', methods: ['POST'], fetch: async (req) => { const b = await readJson(req); const r = depRun('preflight', b); return json(r, r.ok ? 200 : 400); },
    },
    {
      path: base + '/dep/run', methods: ['POST'], fetch: async (req) => { const b = await readJson(req); const r = depRun('run', b); return json(r, r.ok ? 200 : 400); },
    },
    {
      path: base + '/dep/stop', methods: ['POST'], fetch: async () => json({ ok: true, stopped: stopTask(tasks.get(DEP_KEY)) }),
    },

    // 依赖浏览器驱动的数据源：如实说明缺什么，而不是 404
    ...['anjuke', 'auction', 'lease'].flatMap((mod) => ([
      {
        path: base + '/' + mod + '/run', methods: ['POST'], fetch: async () => json(browserDependencyError(mod), 503),
      },
      {
        path: base + '/' + mod + '/status', methods: ['GET', 'HEAD'], fetch: async () => json({ ok: true, task: null, note: '当前插件尚未实现该数据源，未启动任务' }),
      },
      {
        path: base + '/' + mod + '/stop', methods: ['POST'], fetch: async () => json({ ok: true, stopped: false }),
      },
      {
        path: base + '/' + mod + '/pause', methods: ['POST'], fetch: async () => json({ ok: false, error: '当前没有可暂停的任务' }, 400),
      },
      {
        path: base + '/' + mod + '/resume', methods: ['POST'], fetch: async () => json({ ok: false, error: '当前没有可恢复的任务' }, 400),
      },
      {
        // 前端有「重新导出 Excel」按钮；没有抓取结果时如实说清楚，不要回纯文本
        path: base + '/' + mod + '/export-excel', methods: ['POST'], fetch: async () => json({
          ok: false,
          code: 'DT_NO_RESULT_TO_EXPORT',
          error: '当前没有可导出的抓取结果。' + (BROWSER_DEPS[mod] ? BROWSER_DEPS[mod].name + '在当前插件中尚未实现。' : ''),
        }, 400),
      },
    ])),
  ];
}

export const DATA_TOOLS_REV = DT_REV;

// ---------- 数据工具可用性汇总（供设置页「运行环境自检」使用） ----------
// 只读探测：不发网络请求、不启动子进程、不写文件。
// 目的是让新用户一眼看到「哪个工具能用 / 缺什么 / 怎么补」，而不是点到面板里才撞错误码。
const TOOL_CATALOG = [
  { id: 'land', name: '浙江土地市场网', needs: 'zj-land-publicity 抓取脚本 + Python requests' },
  { id: 'wb58', name: '58同城采集', needs: '58-crawler/wb58_runner.py' },
  { id: 'auction', name: '阿里司法拍卖', needs: '插件侧实现（当前未实现）' },
  { id: 'lease', name: '阿里资产租赁', needs: '插件侧实现（当前未实现）' },
  { id: 'anjuke', name: '安居客数据', needs: '插件侧实现（当前未实现）' },
  { id: 'regions', name: '全国行政区目录', needs: 'china-regions 数据' },
  { id: 'map', name: '地图基础配置', needs: '高德 / 百度 自己的 API 凭据' },
  { id: 'table-format', name: 'Word 表格格式', needs: 'table-format 脚本 + python-docx' },
  { id: 'detail-print-format', name: '明细表打印格式', needs: 'appraisal-detail-print-format 脚本' },
  { id: 'declaration-print-format', name: '申报表打印格式', needs: 'declaration 脚本 + 明细表脚本' },
  { id: 'link-restore', name: '资产链接还原', needs: 'asset-link-restore 脚本' },
  { id: 'dep', name: '折旧摊销预测', needs: 'depreciation-capex-forecast 脚本' },
];

// 这些数据源是插件侧根本没实现，不是缺依赖——如实标出来，别让用户去装东西白费功夫。
const NOT_IMPLEMENTED = new Set(['auction', 'lease', 'anjuke']);

export function toolStatus() {
  const source = toolboxSource();
  const tools = TOOL_CATALOG.map((t) => {
    const row = { id: t.id, name: t.name, needs: t.needs, ok: false, state: 'missing', detail: null, fixable: false };
    if (NOT_IMPLEMENTED.has(t.id)) {
      row.state = 'unavailable';
      row.detail = '当前插件版本没有实现这个数据源，装什么依赖都不会变可用。';
      return row;
    }
    if (t.id === 'regions') {
      const n = loadRegionCatalog().length;
      row.ok = n > 0;
      row.state = row.ok ? 'ready' : 'missing';
      row.detail = row.ok ? ('共 ' + n + ' 个省级行政区') : '找不到 china-regions 数据文件';
      return row;
    }
    if (t.id === 'map') {
      let configured = false;
      try { configured = !!mapConfigSummary({}).configured; } catch { configured = false; }
      row.ok = configured;
      row.state = configured ? 'ready' : 'needs-credential';
      row.detail = configured ? '已配置地图凭据' : '需要在「地图基础配置」里填自己的高德/百度凭据（属于账号凭据，插件不会代填）';
      return row;
    }
    if (t.id === 'wb58') {
      const script = findSkillScript('58-crawler', 'wb58_runner.py');
      row.ok = !!script;
      row.state = row.ok ? 'ready' : 'not-shipped';
      row.detail = row.ok ? script : 'wb58_runner.py 从未随插件或评估工具箱发布，装任何东西都补不上';
      return row;
    }
    // 脚本类：直接看搜索树里有没有脚本
    const spec = BATCH_TOOLS[t.id];
    const script = spec
      ? (findSkillScript(...spec.script) && (t.id !== 'declaration-print-format'
        || findSkillScript(...BATCH_TOOLS['detail-print-format'].script)) ? findSkillScript(...spec.script) : '')
      : t.id === 'dep'
        ? depScript()
        : findSkillScript('zj-land-publicity', 'land_publicity_runner.py');
    row.ok = !!script;
    row.state = row.ok ? 'ready' : 'missing';
    row.detail = row.ok ? script : ('缺少脚本 ' + (spec ? spec.script.join('/') : t.needs));
    return row;
  });

  const tools_ok = tools.filter((t) => t.ok).length;
  const blocked = tools.filter((t) => t.state === 'missing');
  return {
    toolboxSource: source,             // 'bundled' | 'installed' | 'none'
    toolboxRoot: toolboxRoot() || null,
    python: pythonBin(),
    tools,
    summary: {
      // 只有「本该有脚本却没找到」才算不 ok；未实现 / 需自带凭据 属于信息项，不算故障。
      ok: blocked.length === 0,
      ready: tools_ok,
      total: tools.length,
      // 「装点东西就能修好」的缺失项：随包脚本缺失属于安装损坏，提示重装插件即可
      missing: blocked.map((t) => t.name),
      unavailable: tools.filter((t) => t.state === 'unavailable').map((t) => t.name),
      needsCredential: tools.filter((t) => t.state === 'needs-credential').map((t) => t.name),
    },
  };
}
