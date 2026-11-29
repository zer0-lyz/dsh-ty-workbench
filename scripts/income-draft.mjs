#!/usr/bin/env node
/**
 * 天源收益法底稿「从零到历史期出数」的固化运行入口。
 *
 * 为什么需要这个脚本：
 *   收益法底稿的所有 /ty/api/assignment_draft/income/* 接口都是同源 fetch，
 *   凭 HttpOnly cookie 自动带票，无法从 Node 直接调用，必须在「天源收益法页面上下文」里执行。
 *   但「页面上下文里跑的代码」无法被版本管理、无法单测、刷新即失——此前所有操作都是临时
 *   opencli eval 内联代码，用户问「脚本固化了吗」时答案是「还没有」。
 *
 * 本脚本解决「页面执行」与「可维护/可单测」的矛盾：
 *   1. 纯协议逻辑在 ./income-draft.js（零 import，可 node:test 单测，见 income-draft.test.js）；
 *   2. 本 CLI 把它剥掉 export 前缀 + 拼上「页面侧 fetch 适配层」，生成一段自包含的 IIFE 字符串；
 *   3. 通过 `opencli browser dsh eval "<该字符串>"` 注入到天源页面执行（同源，自动带票）。
 *
 * 用法（先 opencli_open 天源收益法页面，确保不是 about:blank）：
 *   node scripts/income-draft.mjs groups                                     # 列 26 个分组
 *   node scripts/income-draft.mjs config <groupId>                           # 读模型设定 config 树
 *   node scripts/income-draft.mjs predict <groupId>                          # 读信息录入 predict 树
 *   node scripts/income-draft.mjs rebuild <groupId> --names a,b,c            # 先删后建子节点
 *   node scripts/income-draft.mjs history <groupId> --data data.json         # 写历史值（见下 data 格式）
 *   node scripts/income-draft.mjs seed <groupId> --names a,b,c --data d.json # 一步：删旧→建新→写历史→根聚合→回查
 *   node scripts/income-draft.mjs fix-root <groupId>                         # 根节点 dataSource=6 聚合修复
 *   node scripts/income-draft.mjs verify <groupId>                           # 回查 config+summary 核对
 *
 * history --data 的 JSON 格式（rows 里 name 必须与节点名一致）：
 *   { "rows": [ { "name": "员工费用", "values": ["2952863.32","3023596.75","2179508.98"] }, ... ] }
 *   也可以在 JSON 里直接写 { "history": {...}, "root": "formula" } 扩展，但当前只认 rows。
 *
 * 安全：本脚本不读取、不打印任何 token/cookie/授权链接；参数里的 projectId/companyId 是数字 id。
 */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);

const [,, cmd, ...rest] = process.argv;

// ---- 参数解析（简单手动解析 --key value，避免引入依赖） ----
function parseArgs(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      opt[k] = v;
    } else {
      pos.push(a);
    }
  }
  return { pos, opt };
}

const { pos, opt } = parseArgs(rest);

// ---- 生成页面侧执行代码 ----
// 页面上下文没有 ESM，所以把 income-draft.js 的 export 前缀剥掉，拼上 fetch 适配层。
async function buildPageScript() {
  const pure = await readFile(join(ROOT, 'income-draft.js'), 'utf8');
  const stripped = pure
    .replace(/^export /gm, '')          // 去 export 前缀（export const / export function）
    .replace(/^import .*$/gm, '');       // 去 import（本模块零 import，双保险）
  // 页面侧适配层：把纯函数包成可在页面调用的 API，返回值 JSON 字符串。
  const runtime = `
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
        groups: async () => {
          const d = await j(base + '/group/list?projectId=' + PROJ + '&companyId=' + COMP);
          return d;
        },
        config: async (gid) => {
          const d = await post('/model/config/query', { projectId: PROJ, companyId: COMP, groupIdList: [gid] });
          return d;
        },
        predict: async (gid) => {
          const d = await post('/predict_config', { companyId: COMP, projectId: PROJ, groupId: gid, dataType: 0, stage: 2 });
          return d;
        },
        saveConfig: async (gid, body) => post('/model/config/save', body),
        savePredict: async (gid, body) => post('/predict_config/save', body),
        summary: async (gid) => {
          const d = await j(base + '/model/data/query/summary?projectId=' + PROJ + '&companyId=' + COMP + '&groupId=' + gid + '&stage=2');
          return d;
        },
        calculateAll: async () => {
          const d = await j(base + '/predict_config/calculate/all?projectId=' + PROJ + '&companyId=' + COMP);
          return d;
        },
      };
    })();
  `;
  return stripped + runtime;
}

const USAGE = `用法：node scripts/income-draft.mjs <cmd> [args]
  groups
  config <groupId>
  predict <groupId>
  rebuild <groupId> --names a,b,c
  history <groupId> --data data.json
  seed <groupId> --names a,b,c --data data.json
  fix-root <groupId>
  verify <groupId>
`;

function errExit(msg) {
  console.error(msg);
  process.exit(1);
}

async function runEval(js) {
  // opencli browser dsh eval "<js>"：js 作为单个位置参数传入，不拼 shell。
  const { stdout, stderr } = await exec('opencli', ['browser', 'dsh', 'eval', js], {
    timeout: 60000, maxBuffer: 8 * 1024 * 1024,
  });
  if (stderr && stderr.trim()) console.error('[stderr] ' + stderr.trim().slice(-2000));
  return stdout;
}

// 项目/公司 id 不硬编码真实值：须通过 --projectId/--companyId 传入（数字 id）。
// 缺省时回退为占位值（非真实项目），实际使用务必显式传入。
const PROJ = opt.projectId ? String(opt.projectId) : 'PROJECT_ID';
const COMP = opt.companyId ? String(opt.companyId) : 'COMPANY_ID';

async function main() {
  if (!cmd) errExit(USAGE);
  const gid = pos[0] != null ? Number(pos[0]) : null;

  // 先把 PROJ/COMP 常量注入页面脚本顶部（模板占位）。
  const inject = `const PROJ = ${JSON.stringify(PROJ)}; const COMP = ${JSON.stringify(COMP)};\n`;
  const page = inject + (await buildPageScript());

  switch (cmd) {
    case 'groups': {
      const out = await runEval(`(async()=>{${page} const d = await TY.groups(); return JSON.stringify(d);})()`);
      console.log(out.trim());
      break;
    }
    case 'config': {
      if (gid == null) errExit('缺少 groupId');
      const out = await runEval(`(async()=>{${page} const d = await TY.config(${gid}); return JSON.stringify(d);})()`);
      console.log(out.trim());
      break;
    }
    case 'predict': {
      if (gid == null) errExit('缺少 groupId');
      const out = await runEval(`(async()=>{${page} const d = await TY.predict(${gid}); return JSON.stringify(d);})()`);
      console.log(out.trim());
      break;
    }
    case 'rebuild': {
      if (gid == null) errExit('缺少 groupId');
      if (!opt.names) errExit('缺少 --names（逗号分隔节点名）');
      const names = String(opt.names).split(',').map((s) => s.trim()).filter(Boolean);
      if (names.length === 0) errExit('--names 不能为空');
      const out = await runEval(`(async()=>{${page}
        const q = await TY.config(${gid});
        const root = q.data && q.data[0];
        if (!root) return JSON.stringify({ error: 'config query 无 data[0]' });
        const oldIds = (root.childList || []).map(c => c.id).filter(Boolean);
        // 两步：先删旧（不触发重算），再建新（不触发重算）
        if (oldIds.length) {
          const del = await TY.saveConfig(${gid}, buildConfigSaveBody({ root: null, groupId:${gid}, companyId:COMP, projectId:PROJ, deleteIdList: oldIds, calculateFlag: false }));
          if (del.code && del.code !== 200) return JSON.stringify({ error: 'delete failed', del });
        }
        const newNode = (name, parentId) => newNodeDefaults({ nodeName: name, parentId, groupId: ${gid} });
        const children = ${JSON.stringify(names)}.map(n => newNode(n, root.id));
        const newRoot = Object.assign({}, root, { childList: children });
        const save = await TY.saveConfig(${gid}, buildConfigSaveBody({ root: newRoot, groupId:${gid}, companyId:COMP, projectId:PROJ }));
        const after = await TY.config(${gid});
        const count = (after.data && after.data[0] && after.data[0].childList || []).length;
        return JSON.stringify({ save, afterCount: count });
      })()`);
      console.log(out.trim());
      break;
    }
    case 'seed': {
      // 一条命令完成「删旧节点 → 建新节点 → 写历史值 → 根聚合 → 回查」，并输出分段耗时。
      if (gid == null) errExit('缺少 groupId');
      if (!opt.names) errExit('缺少 --names（逗号分隔节点名）');
      if (!opt.data) errExit('缺少 --data data.json');
      const names = String(opt.names).split(',').map((s) => s.trim()).filter(Boolean);
      if (names.length === 0) errExit('--names 不能为空');
      const raw = await readFile(opt.data, 'utf8');
      const spec = JSON.parse(raw);
      const rows = spec.rows || [];
      const out = await runEval(`(async()=>{${page}
        const t0 = Date.now();
        // 1. 删旧节点
        const q = await TY.config(${gid});
        const root = q.data && q.data[0];
        if (!root) return JSON.stringify({ error: 'config query 无 data[0]' });
        const oldIds = (root.childList || []).map(c => c.id).filter(Boolean);
        let deleteMs = 0;
        if (oldIds.length) {
          const d0 = Date.now();
          // 删除不触发重算（calculateFlag:false）：上游未完成时重算会 500「节点运算失败」，但节点实际已删。
          const del = await TY.saveConfig(${gid}, buildConfigSaveBody({ root: null, groupId:${gid}, companyId:COMP, projectId:PROJ, deleteIdList: oldIds, calculateFlag: false }));
          deleteMs = Date.now() - d0;
          if (del.code && del.code !== 200) return JSON.stringify({ error: 'delete failed', del });
        }
        // 2. 建新节点
        const b0 = Date.now();
        const newNode = (name, parentId) => newNodeDefaults({ nodeName: name, parentId, groupId: ${gid} });
        const children = ${JSON.stringify(names)}.map(n => newNode(n, root.id));
        const newRoot = Object.assign({}, root, { childList: children });
        const save = await TY.saveConfig(${gid}, buildConfigSaveBody({ root: newRoot, groupId:${gid}, companyId:COMP, projectId:PROJ }));
        const buildMs = Date.now() - b0;
        if (save.code && save.code !== 200) return JSON.stringify({ error: 'build failed', save });
        // 3. 写历史值 + 根聚合
        const h0 = Date.now();
        const p = await TY.predict(${gid});
        const proot = p.data && p.data[0];
        if (!proot) return JSON.stringify({ error: 'predict query 无 data[0]' });
        writeHistoryValues(proot, ${JSON.stringify(rows)});
        fixRootAggregate(proot);
        const psave = await TY.savePredict(${gid}, buildPredictSaveBody({ root: proot, groupId:${gid}, companyId:COMP, projectId:PROJ }));
        const historyMs = Date.now() - h0;
        // 4. 回查
        const after = await TY.predict(${gid});
        const aRoot = after.data && after.data[0];
        const rv = aRoot ? (aRoot.periodDataList||[]).map(p => p.nodeVal) : null;
        const totalMs = Date.now() - t0;
        return JSON.stringify({ deleteMs, buildMs, historyMs, totalMs, saveCode: psave.code, rootNodeVal: rv, childCount: (aRoot && aRoot.children || []).length });
      })()`);
      console.log(out.trim());
      break;
    }
    case 'history': {
      if (gid == null) errExit('缺少 groupId');
      if (!opt.data) errExit('缺少 --data data.json');
      const raw = await readFile(opt.data, 'utf8');
      const spec = JSON.parse(raw);
      const rows = spec.rows || [];
      if (!Array.isArray(rows) || rows.length === 0) errExit('--data JSON 缺少 rows 数组');
      const out = await runEval(`(async()=>{${page}
        const q = await TY.predict(${gid});
        const root = q.data && q.data[0];
        if (!root) return JSON.stringify({ error: 'predict query 无 data[0]' });
        writeHistoryValues(root, ${JSON.stringify(rows)});
        if (${opt['fix-root'] ? 'true' : 'false'}) fixRootAggregate(root);
        const save = await TY.savePredict(${gid}, buildPredictSaveBody({ root, groupId:${gid}, companyId:COMP, projectId:PROJ }));
        const after = await TY.predict(${gid});
        const aRoot = after.data && after.data[0];
        const rv = aRoot ? (aRoot.periodDataList||[]).map(p => p.nodeVal) : null;
        return JSON.stringify({ saveCode: save.code, rootNodeVal: rv });
      })()`);
      console.log(out.trim());
      break;
    }
    case 'fix-root': {
      if (gid == null) errExit('缺少 groupId');
      const out = await runEval(`(async()=>{${page}
        const q = await TY.predict(${gid});
        const root = q.data && q.data[0];
        if (!root) return JSON.stringify({ error: 'predict query 无 data[0]' });
        fixRootAggregate(root);
        const save = await TY.savePredict(${gid}, buildPredictSaveBody({ root, groupId:${gid}, companyId:COMP, projectId:PROJ }));
        return JSON.stringify({ saveCode: save.code });
      })()`);
      console.log(out.trim());
      break;
    }
    case 'verify': {
      if (gid == null) errExit('缺少 groupId');
      const out = await runEval(`(async()=>{${page}
        const cfg = await TY.config(${gid});
        const pre = await TY.predict(${gid});
        const sum = await TY.summary(${gid});
        const root = pre.data && pre.data[0];
        const names = root ? (root.children||[]).map(c => c.nodeName || (c.modelConfig&&c.modelConfig.nodeName)) : null;
        const rootVals = root ? (root.periodDataList||[]).map(p => p.nodeVal) : null;
        return JSON.stringify({ childCount: names ? names.length : 0, names, rootNodeVal: rootVals, summary: sum });
      })()`);
      console.log(out.trim());
      break;
    }
    default:
      errExit(USAGE);
  }
}

main().catch((e) => {
  console.error('[income-draft] ' + (e && e.message));
  process.exit(1);
});
