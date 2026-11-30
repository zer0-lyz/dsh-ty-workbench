// 天源收益法底稿「从零到历史期出数」协议层（纯逻辑，零依赖，可单测）。
//
// 本模块只封装天源收益法在线底稿的「协议真相」，不发起任何网络请求：
//   - Rc：模型设定 config/save 的节点树序列化器（全局递增 sequence + 补默认字段）
//   - P ：信息录入 predict_config/save 的全树拍平器
//   - 两个 save 的 body 构造
//   - 历史值写入（dataSource=3 + configVal 字符串）与根节点聚合修复（dataSource=6）
//
// 为什么必须是「纯逻辑 + 单独模块」：
//   1. 所有 /ty/api/assignment_draft/income/* 都是同源 fetch，凭 HttpOnly cookie 自动带票，
//      不能从 Node 直接调用，必须在天源页面上下文里执行（经 opencli eval 注入）。
//   2. 页面上下文没有 ESM，所以本模块保持零 import，注入时由 CLI 剥掉 export 前缀即可。
//   3. 纯函数可 node:test 单测，不再靠「现场试错 + UI 抓包」重新摸索。
//
// 关键坑（都已在代码里体现，别改丢）：
//   a. predict_config/save 的 dataList 必须是 P([root]) 全树拍平，只传 [root] 会 200 但完全不落库。
//   b. config/save 同请求「删旧 + 建同名新节点」会 500「存在同名节点」——必须先删后建（两步）。
//   c. 禁止 JSON.parse(JSON.stringify()) 深拷贝节点——会丢 undefined 键，服务端返回 500 系统异常。
//   d. 历史值 configVal 必须是字符串（"2952863.32"），空值写 null；nodeVal 保持 0 由服务端回填。
//   e. 根节点聚合出数的真因在「顶层 dataSource」：sum_child 根必须 dataSource=6，写成 3（手动输入）会不出数。
//   f. 接口 200 / 「计算成功」都不代表生效；必须 POST predict_config 回查 + 必要时 location.reload()。

// ---- 分组 id 常量（GET /ty/api/assignment_draft/income/group/list 返回，项目级稳定） ----
export const GROUPS = {
  equity: 191698210652160,            // 股东全部权益价值
  mainRevenue: 191698210652161,       // 主营业务收入
  otherRevenue: 191698210652162,      // 其他业务收入
  mainCost: 191698210652163,          // 主营业务成本
  otherCost: 191698210652164,         // 其他业务成本
  taxSurcharge: 191698210652165,      // 税金及附加
  salesExpense: 191698210652166,      // 销售费用
  adminExpense: 191698210652167,      // 管理费用
  rdExpense: 191698210652168,         // 研发费用
  financeExpense: 191698210652169,    // 财务费用
  incomeTax: 191698210652170,         // 所得税费用
  daCapex: 191698210652171,           // 折旧摊销与资本性支出
  workingCapital: 191698210652172,    // 营运资金变动
  discountFactor: 191698210652173,    // 折现系数
  auxSurplus: 191698210652174,        // 辅助-溢余资金
  auxStaff: 191698210652175,          // 辅助-职工薪酬
  commonNode: 191698210652176,        // 公共节点
  historyCheck: 191698210652177,      // 历史报表校验
  // ⚠️ type-2/3 分组 id 同样带 191698 前缀（2026-11-30 线上 group/list 实测）。
  // 原来写成裸的 232016896..232016903，拿去 predict/config 查询会 500/空数据。
  // 全部 26 组共享 191698 前缀，只是 type-1 base=210652160、type-2/3 base=232016896。
  adjBalanceSheet: 191698232016896,   // 调整后资产负债表
  adjIncomeStatement: 191698232016897,// 调整后利润表
  surplusNonOp: 191698232016898,      // 溢余及非经数据
  interestDebt: 191698232016899,      // 有息负债
  daCapex2: 191698232016900,          // 折旧摊销及资本性支出
  discountRate: 191698232016901,      // 折现率
  outputVat: 191698232016902,         // 应交增值税
  perpetuityEdit: 191698232016903,    // 永续期编辑（type=3）
};

// 录入方式 dataSource 取值（信息录入页「录入方式」下拉）
export const DS = {
  special: 2,      // 专项数据（具体码以服务端/下拉为准，此处仅占位，勿依赖）
  manual: 3,       // 手动输入
  formula: 6,      // 模型公式运算
  nA: 0,           // 不适用
};

// ---- UUID（Rm()，calculateNodeIdentify 用） ----
export function newUuid() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  // 兜底：无 randomUUID 环境（旧浏览器）用 Math.random 拼 v4。
  const h = [];
  for (let i = 0; i < 36; i++) {
    if (i === 8 || i === 13 || i === 18 || i === 23) h.push('-');
    else if (i === 14) h.push('4');
    else if (i === 19) h.push('89ab'.charAt(Math.floor(Math.random() * 4)));
    else h.push('0123456789abcdef'.charAt(Math.floor(Math.random() * 16)));
  }
  return h.join('');
}

// 新建节点默认字段（模型设定 config 树）
export function newNodeDefaults({ nodeName, parentId, groupId, sequence = 0 }) {
  return {
    showType: 3,
    showDecimal: 2,
    calculate: 1,
    annualizedFlag: 0,
    vatType: 0,
    type: 1,
    nodeName,
    groupId,
    childList: [],
    parentId,
    id: null,
    newNode: true,
    endFlag: 1,
    isExistAuxiliaryTable: false,
    isExistPredictAuxiliaryTable: false,
    sequence,
  };
}

// ---- Rc：模型设定 config/save 的节点树序列化器（与原前端 Rc 同构） ----
// 直接 mutate 传入树（不深拷贝，避免丢 undefined 键）。
// 行为：全局递增 sequence（跨层级）、newNode 节点 id 置 null、补 projectId/companyId、
//       prefix/suffix 兜底空串、type 兜底 1、vat=vatType||''、calculateNodeIdentify 兜底 UUID、
//       calculateMethod 兜底空串、递归 childList。
export function serializeConfig(root, projectId, companyId) {
  let n = 0;
  const walk = (list) => list.map((f) => {
    n += 1;
    f.sequence = n;
    f.id = f.newNode ? null : f.id;
    f.projectId = projectId;
    f.companyId = companyId;
    f.prefix = f.prefix || '';
    f.suffix = f.suffix || '';
    f.type = f.type || 1;
    f.vat = f.vatType ? f.vat : '';
    f.calculateNodeIdentify = f.calculateNodeIdentify || newUuid();
    f.calculateMethod = f.calculateMethod || '';
    if (f.childList && f.childList.length > 0) {
      f.childList = walk(f.childList);
    }
    return f;
  });
  return walk(Array.isArray(root) ? root : [root]);
}

// ---- P：信息录入 predict_config/save 的全树拍平（与原前端 P 同构） ----
// 注意 predict 树用 children 字段（config 树用 childList，两者字段名不同）。
export function flattenPredict(root) {
  const out = [];
  const walk = (nodes) => {
    (nodes || []).forEach((fe) => {
      out.push(fe);
      if (fe.children && fe.children.length) walk(fe.children);
    });
  };
  walk(Array.isArray(root) ? root : [root]);
  return out;
}

// ---- body 构造 ----

// 模型设定 config/save
//   saveBO: serializeConfig([root], pid, cid)
//   deleteIdList: 待删节点 id 数组（去重）
//   calculateFlag: UI 保存 false；删除 true
export function buildConfigSaveBody({ root, groupId, companyId, projectId, deleteIdList = [], calculateFlag = false }) {
  return {
    saveBO: root ? serializeConfig([root], projectId, companyId) : [],
    groupId,
    companyId,
    projectId,
    deleteIdList: [...new Set(deleteIdList || [])],
    calculateFlag: !!calculateFlag,
  };
}

// 两步删除：先删（saveBO 空 + deleteIdList 有值 + calculateFlag:true），再建。
export function buildConfigDeleteBody({ groupId, companyId, projectId, deleteIdList }) {
  return buildConfigSaveBody({ root: null, groupId, companyId, projectId, deleteIdList, calculateFlag: true });
}

// 信息录入 predict_config/save
//   dataList: flattenPredict([root])（全树拍平，根+所有后代）
export function buildPredictSaveBody({ root, groupId, companyId, projectId, calculateFlag = true, dataType = 0 }) {
  return {
    dataType,
    companyId,
    projectId,
    groupId,
    calculateFlag: !!calculateFlag,
    dataList: root ? flattenPredict([root]) : [],
  };
}

// 按节点名在 predict 树（children）里找子节点（只搜一层子节点）。
export function findChildrenByName(root, name) {
  return (root.children || []).filter((c) => (c.nodeName || (c.modelConfig && c.modelConfig.nodeName)) === name);
}

function nodeNameOf(n) {
  return n.nodeName || (n.modelConfig && n.modelConfig.nodeName) || '';
}

// 历史期 periodDataList 的 label 约定：-3/-2/-1 = 2023H/2024H/2025H（历史期）。
const HIST_LABELS = [-3, -2, -1];

function periodOf(n, label) {
  // 真实结构：periodDataList[i].dataPeriod.label（-3/-2/-1 历史期，1..5 预测期）。
  // 兼容 mock：若测试里直接给 p.label 也能命中。
  return (n.periodDataList || []).find((p) => p.label === label || (p.dataPeriod && p.dataPeriod.label === label));
}

// 历史值写入：对每个子节点设 dataSource=3（手动输入），并把 values 写进 configVal（字符串）。
// values 形如 ['2952863.32', '3023596.75', '2179508.98']（2023/2024/2025）；空/缺失写 null。
export function writeHistoryValues(root, rows) {
  // rows: [{ name, values: [v2023, v2024, v2025] }]
  const byName = new Map(rows.map((r) => [r.name, r]));
  (root.children || []).forEach((c) => {
    const name = nodeNameOf(c);
    const row = byName.get(name);
    if (!row) return;
    c.dataSource = DS.manual;
    const vals = row.values || [];
    HIST_LABELS.forEach((label, i) => {
      const p = periodOf(c, label);
      if (!p) return;
      p.dataSource = DS.manual;
      p.configVal = vals[i] == null || vals[i] === '' ? null : String(vals[i]);
      p.nodeVal = 0;
      p.specialVal = null;
    });
  });
  return root;
}

// 根节点聚合修复：sum_child 根必须顶层 dataSource=6（模型公式运算），历史期 periodDataList 也设 6。
export function fixRootAggregate(root) {
  root.dataSource = DS.formula;
  (root.periodDataList || []).forEach((p) => {
    p.dataSource = DS.formula;
  });
  return root;
}

// 用于预测期（label 1..5 = 2026E–2030E）后续录入的占位工具：把指定 label 的值写成手动输入字符串。
export function writePeriodValues(root, labels, valueMap) {
  // labels: [1,2,3,4,5]；valueMap: { 节点名: [v1..v5] }
  const byName = new Map(Object.entries(valueMap));
  (root.children || []).forEach((c) => {
    const name = nodeNameOf(c);
    const vals = byName.get(name);
    if (!vals) return;
    c.dataSource = DS.manual;
    labels.forEach((label, i) => {
      const p = periodOf(c, label);
      if (!p) return;
      p.dataSource = DS.manual;
      p.configVal = vals[i] == null || vals[i] === '' ? null : String(vals[i]);
      p.nodeVal = 0;
      p.specialVal = null;
    });
  });
  return root;
}
