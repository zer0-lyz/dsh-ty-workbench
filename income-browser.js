// 天源收益法底稿 · 浏览器页面上下文执行引擎（服务端，供 index.js 路由调用）
//
// 为什么单独一个模块：
//   - 所有 /ty/api/assignment_draft/income/* 都是同源 fetch，凭 HttpOnly cookie 自动带票，
//     Node 直连拿不到票，必须在「用户已登录的浏览器 · 天源收益法页面」里执行。
//   - 复用 report-browser.js 已上生产验证的同一条 opencli Browser Bridge 通道，
//     不重造浏览器驱动，也不引入新依赖。
//   - 纯协议逻辑（树序列化 / 历史值写入 / 聚合修复）放在 income-draft.js，注入时剥 export 前缀。
//
// 安全边界（写操作容易发生，务必守住）：
//   - 仅允许用户显式确认（confirm===true）后执行写类命令（rebuild / history / seed / fix-root）；
//   - projectId / companyId / groupId 全部强校验为数字，杜绝注入；
//   - 不在源码里硬编码任何真实项目/公司名，全部由调用方传入；
//   - 页面脚本里不读、不打印 cookie/token。

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
// income-browser.js 与 income-draft.js 同在插件根目录（不在 scripts/ 下），
// 所以 ROOT 就是 HERE 本身，不要像 scripts/income-draft.mjs 那样再 dirname 一次。
const ROOT = HERE;

import { resolveOpencliBin, opencliInvocation } from './opencli-discovery.js';
import { assertProfileConnected } from './opencli-profile.js';

const SESSION = 'dsh-income';          // 与报告导出会话分开，避免互相抢当前标签页
const TY_ORIGIN = 'https://excel.zhrdc.net';
const INCOME_PATH = '/ty/operation';

// 允许的命令白名单。读命令无副作用；写命令必须 confirm。
const READ_COMMANDS = new Set(['groups', 'config', 'predict', 'verify']);
const WRITE_COMMANDS = new Set(['seed', 'history', 'fix-root']);

function runOpencli(args, { timeout = 60000, bin, profile } = {}) {
  return new Promise((resolve) => {
    const exe = bin || resolveOpencliBin();
    if (!exe) { resolve({ code: -1, stdout: '', stderr: 'OPENCLI_NOT_FOUND' }); return; }
    const argv = Array.isArray(args) ? [...args] : [];
    if (profile && argv[0] === 'browser') argv.splice(0, 0, '--profile', String(profile));
    let child;
    try { const invocation = opencliInvocation(exe, argv); child = spawn(invocation.exe, invocation.args, { stdio: ['ignore', 'pipe', 'pipe'], ...(process.versions.electron && invocation.exe === process.execPath ? { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } } : {}) }); }
    catch (e) { resolve({ code: -1, stdout: '', stderr: String(e && e.message || e) }); return; }
    let stdout = '', stderr = '', settled = false;
    const done = (r) => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* noop */ }
      done({ code: -2, stdout, stderr: stderr + '\nOPENCLI_TIMEOUT' });
    }, timeout);
    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    child.on('error', e => done({ code: -1, stdout, stderr: stderr + String(e && e.message || e) }));
    child.on('close', code => done({ code: code == null ? -1 : code, stdout, stderr }));
  });
}

// opencli 输出常带升级提示尾巴，剥掉非 JSON 部分。
function extractJson(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  if (start < 0) return null;
  for (let end = s.length; end > start; end--) {
    try { return JSON.parse(s.slice(start, end)); } catch { /* 继续缩短 */ }
  }
  return null;
}

function js(value) { return JSON.stringify(value); }

// 页面侧执行环境：把纯协议层剥 export 后拼上 fetch 适配层。
function pagePrelude(projectId, companyId) {
  const pure = readFileSync(join(ROOT, 'income-draft.js'), 'utf8')
    .replace(/^export /gm, '')
    .replace(/^import .*$/gm, '');
  return `
const PROJ = ${js(String(projectId))}, COMP = ${js(String(companyId))};
${pure}
const TY = (() => {
  const base = '/ty/api/assignment_draft/income';
  async function j(url, opts) {
    const r = await fetch(url, opts);
    const t = await r.text();
    let d; try { d = JSON.parse(t); } catch (e) { d = { raw: t }; }
    return d;
  }
  const post = (p, body) => j(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify(body), credentials: 'same-origin',
  });
  return {
    groups: () => j(base + '/group/list?projectId=' + PROJ + '&companyId=' + COMP),
    config: (gid) => post('/model/config/query', { projectId: PROJ, companyId: COMP, groupIdList: [gid] }),
    predict: (gid) => post('/predict_config', { companyId: COMP, projectId: PROJ, groupId: gid, dataType: 0, stage: 2 }),
    saveConfig: (gid, body) => post('/model/config/save', body),
    savePredict: (gid, body) => post('/predict_config/save', body),
    summary: (gid) => j(base + '/model/data/query/summary?projectId=' + PROJ + '&companyId=' + COMP + '&groupId=' + gid + '&stage=2'),
  };
})();
`;
}

// 生成页面侧 IIFE 字符串。所有参数先 JSON.stringify，杜绝字符串拼接注入。
function buildExpr({ command, projectId, companyId, groupId, names, rows, fixRoot }) {
  const p = pagePrelude(projectId, companyId);
  const gid = Number(groupId);
  switch (command) {
    case 'groups':
      return `(async()=>{${p} return JSON.stringify(await TY.groups());})()`;
    case 'config':
      return `(async()=>{${p} return JSON.stringify(await TY.config(${gid}));})()`;
    case 'predict':
      return `(async()=>{${p} return JSON.stringify(await TY.predict(${gid}));})()`;
    case 'verify':
      return `(async()=>{${p}
        const cfg = await TY.config(${gid});
        const pre = await TY.predict(${gid});
        const sum = await TY.summary(${gid});
        const root = pre.data && pre.data[0];
        const names = root ? (root.children||[]).map(c => c.nodeName || (c.modelConfig&&c.modelConfig.nodeName)) : [];
        const rootVals = root ? (root.periodDataList||[]).map(x => x.nodeVal) : [];
        return JSON.stringify({ childCount: names.length, names, rootNodeVal: rootVals, summary: sum, configCode: cfg.code });
      })()`;
    case 'seed': {
      const nameList = names || [];
      const rowList = rows || [];
      return `(async()=>{${p}
        const t0 = Date.now();
        // 1. 删旧节点（calculateFlag:false：上游未完成时重算会 500，但节点实际已删）
        const q = await TY.config(${gid});
        const root = q.data && q.data[0];
        if (!root) return JSON.stringify({ error: 'config query 无 data[0]' });
        const oldIds = (root.childList || []).map(c => c.id).filter(Boolean);
        let deleteMs = 0;
        if (oldIds.length) {
          const d0 = Date.now();
          const del = await TY.saveConfig(${gid}, buildConfigSaveBody({ root: null, groupId: ${gid}, companyId: COMP, projectId: PROJ, deleteIdList: oldIds, calculateFlag: false }));
          deleteMs = Date.now() - d0;
          if (del.code && del.code !== 200) return JSON.stringify({ error: 'delete failed', del });
        }
        // 2. 建新节点
        const b0 = Date.now();
        const newRoot = Object.assign({}, root, { childList: ${js(nameList)}.map(n => newNodeDefaults({ nodeName: n, parentId: root.id, groupId: ${gid} })) });
        const save = await TY.saveConfig(${gid}, buildConfigSaveBody({ root: newRoot, groupId: ${gid}, companyId: COMP, projectId: PROJ }));
        const buildMs = Date.now() - b0;
        if (save.code && save.code !== 200) return JSON.stringify({ error: 'build failed', save });
        // 3. 写历史值 + 根聚合
        const h0 = Date.now();
        const pr = await TY.predict(${gid});
        const proot = pr.data && pr.data[0];
        if (!proot) return JSON.stringify({ error: 'predict query 无 data[0]' });
        writeHistoryValues(proot, ${js(rowList)});
        fixRootAggregate(proot);
        const psave = await TY.savePredict(${gid}, buildPredictSaveBody({ root: proot, groupId: ${gid}, companyId: COMP, projectId: PROJ }));
        const historyMs = Date.now() - h0;
        // 4. 回查
        const after = await TY.predict(${gid});
        const aRoot = after.data && after.data[0];
        const rv = aRoot ? (aRoot.periodDataList||[]).map(x => x.nodeVal) : null;
        return JSON.stringify({ deleteMs, buildMs, historyMs, totalMs: Date.now() - t0, saveCode: psave.code, rootNodeVal: rv, childCount: (aRoot && aRoot.children || []).length });
      })()`;
    }
    case 'history':
      return `(async()=>{${p}
        const q = await TY.predict(${gid});
        const root = q.data && q.data[0];
        if (!root) return JSON.stringify({ error: 'predict query 无 data[0]' });
        writeHistoryValues(root, ${js(rows || [])});
        if (${fixRoot ? 'true' : 'false'}) fixRootAggregate(root);
        const save = await TY.savePredict(${gid}, buildPredictSaveBody({ root, groupId: ${gid}, companyId: COMP, projectId: PROJ }));
        const after = await TY.predict(${gid});
        const aRoot = after.data && after.data[0];
        const rv = aRoot ? (aRoot.periodDataList||[]).map(x => x.nodeVal) : null;
        return JSON.stringify({ saveCode: save.code, rootNodeVal: rv });
      })()`;
    case 'fix-root':
      return `(async()=>{${p}
        const q = await TY.predict(${gid});
        const root = q.data && q.data[0];
        if (!root) return JSON.stringify({ error: 'predict query 无 data[0]' });
        fixRootAggregate(root);
        const save = await TY.savePredict(${gid}, buildPredictSaveBody({ root, groupId: ${gid}, companyId: COMP, projectId: PROJ }));
        return JSON.stringify({ saveCode: save.code });
      })()`;
    default:
      throw new Error('UNKNOWN_COMMAND: ' + command);
  }
}

/**
 * 在用户已登录的天源收益法页面里执行一条命令。
 * @returns {Promise<object>} 页面返回的 JSON（已解包）
 */
export async function runIncomeCommand({ command, projectId, companyId, groupId, names, rows, fixRoot, confirm, profile }) {
  if (!READ_COMMANDS.has(command) && !WRITE_COMMANDS.has(command)) throw new Error('不支持的命令：' + command);
  if (WRITE_COMMANDS.has(command) && confirm !== true) {
    const e = new Error('写操作需要显式确认（confirm=true）');
    e.code = 'CONFIRM_REQUIRED';
    throw e;
  }
  if (!/^\d+$/.test(String(projectId || ''))) throw new Error('projectId 必须为数字');
  if (!/^\d+$/.test(String(companyId || ''))) throw new Error('companyId 必须为数字');
  if (command !== 'groups' && !/^\d+$/.test(String(groupId || ''))) throw new Error('groupId 必须为数字');

  const bin = resolveOpencliBin();
  if (!bin) {
    const e = new Error('未找到 opencli（浏览器通道）');
    e.code = 'NO_OPENCLI';
    throw e;
  }

  // 指定 profile 时先做「已连接」预检：格式合法但不存在的 profile 会被 opencli 硬 pin 后
  // 挂到 connect 超时（默认 45s）才报 profile-disconnected。这里提前 <1s 干净拒绝，
  // 且绝不静默退回默认浏览器（避免写到另一个账号的浏览器上下文）。
  await assertProfileConnected(profile);

  // 确保会话指向本项目/公司的收益法页面（复用页面登录态，不打扰用户当前标签页）
  const target = `${TY_ORIGIN}${INCOME_PATH}/${projectId}/${companyId}/income-approach`;
  const cur = await runOpencli(['browser', SESSION, 'get', 'url'], { timeout: 30000, bin, profile });
  const curUrl = String(cur.stdout || '').trim().split('\n')[0] || '';
  if (!curUrl.startsWith(`${TY_ORIGIN}${INCOME_PATH}/${projectId}/${companyId}`)) {
    const o = await runOpencli(['browser', SESSION, 'open', target], { timeout: 30000, bin, profile });
    if (o.code !== 0) {
      const raw = String(o.stdout || o.stderr || '').trim();
      const e = new Error('打开天源页面失败：' + raw.slice(0, 240));
      e.code = /extension/i.test(raw) ? 'BRIDGE_DISCONNECTED' : 'OPEN_FAILED';
      throw e;
    }
    await runOpencli(['browser', SESSION, 'wait', 'time', '1'], { timeout: 15000, bin, profile });
  }

  const location = await runOpencli(['browser', SESSION, 'eval', 'location.href'], { timeout: 30000, bin, profile });
  if (location.code !== 0) {
    const e = new Error('无法确认页面地址：' + String(location.stderr || location.stdout || '').slice(0, 240));
    e.code = 'EVAL_FAILED';
    throw e;
  }
  const href = String(location.stdout || '').trim();
  if (href.indexOf('auth.zhrdc.net') >= 0) {
    const e = new Error('浏览器被重定向到天源登录页，请先在浏览器登录天源');
    e.code = 'NOT_LOGGED_IN';
    throw e;
  }

  if (!href.startsWith(`${TY_ORIGIN}${INCOME_PATH}/${projectId}/${companyId}/`)) {
    const e = new Error('无法确认当前收益法页面属于指定项目和公司');
    e.code = 'WRONG_PAGE';
    throw e;
  }

  const expr = buildExpr({ command, projectId, companyId, groupId, names, rows, fixRoot });
  const r = await runOpencli(['browser', SESSION, 'eval', expr], { timeout: 120000, bin, profile });
  const out = String(r.stdout || '').trim();
  if (r.code !== 0) {
    const e = new Error('页面执行失败：' + (out.slice(0, 400) || String(r.stderr || '').slice(0, 400)));
    e.code = 'EVAL_FAILED';
    throw e;
  }
  const data = extractJson(out);
  if (!data) {
    const e = new Error('页面返回不是 JSON：' + out.slice(0, 300));
    e.code = 'BAD_RESPONSE';
    throw e;
  }
  if (data.error) {
    const e = new Error(String(data.error));
    e.code = 'PAGE_ERROR';
    e.detail = data;
    throw e;
  }
  return data;
}

export const INCOME_REV = 'rev74-income-ui';
