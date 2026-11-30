---
name: income-draft-entry
description: 天源收益法在线底稿「从零到历史期出数」的固化录入流程。当用户要求在天源收益法底稿里新建节点、录入历史期（或预测期）数值、修复分组父节点不聚合合计时使用。触发词：收益法录入、销售费用/管理费用/财务费用底稿、天源底稿节点重建、收益法历史期、income-approach。
---

# 天源收益法底稿录入（协议层固化）

## 何时用本技能
- 要在天源网页端「收益法」底稿里：新建/删除节点、批量设「录入方式」、录入历史期(2023H/2024H/2025H)或预测期数值、修复「父节点有子节点但不出合计」。
- 用户明确要求「尽量不用浏览器 UI」「用更直接的方式批量处理」。

## 前置：环境与登录态
- 所有接口是**同源 fetch**，凭 HttpOnly cookie 自动带票，**无法从 Node 直接调用**。
- 必须先在真实 Chrome 里打开天源收益法页（用户已登录）：
  `opencli_open https://excel.zhrdc.net/ty/operation/<projectId>/<companyId>/income-approach`
- **坑**：页面 reload 后 `location.href` 会变 `about:blank`、cookie/localStorage 全空，相对路径 fetch 报 `Failed to parse URL`。
  每次执行前先 `opencli_open` 天源 URL 回页，再跑命令。
- 项目/公司 id 通过 `--projectId/--companyId` 传入（数字 id），或改用 `scripts/income-draft.mjs` 内默认值；本 SKILL 不硬编码真实 id。

## 运行入口（已固化，别再现场试错）
```
node scripts/income-draft.mjs groups                     # 列 26 个分组（拿 groupId）
node scripts/income-draft.mjs config <groupId>           # 读模型设定 config 树（childList 字段）
node scripts/income-draft.mjs predict <groupId>          # 读信息录入 predict 树（children 字段）
node scripts/income-draft.mjs rebuild <groupId> --names a,b,c   # 先删后建子节点
node scripts/income-draft.mjs history <groupId> --data data.json --fix-root   # 写历史值
node scripts/income-draft.mjs fix-root <groupId>         # 根节点聚合修复（dataSource=6）
node scripts/income-draft.mjs verify <groupId>           # 回查 config+predict+summary 核对
```

## 分组 id 速查（GROUPS，income-draft.js）
销售费用 `191698210652166`、管理费用 `191698210652167`、财务费用 `191698210652169`、
主营业务收入 `191698210652161`、主营业务成本 `191698210652163`、税金及附加 `191698210652165`、
折旧摊销与资本性支出 `191698210652171`、折现系数 `191698210652173`、辅助-职工薪酬 `191698210652175`。
完整 26 组见 `income-draft.js` 的 `GROUPS`。

## 核心协议（收入固化在 income-draft.js，单测 income-draft.test.js）
1. **Rc 序列化**（模型设定 config/save 用）：全局递增 `sequence`（跨层级）、`newNode` 节点 id 置 null、
   补 `projectId/companyId/prefix/suffix/type/vat/calculateNodeIdentify/calculateMethod`。
2. **P 拍平**（信息录入 predict_config/save 用）：`dataList` 必须是 `flattenPredict([root])` 全树拍平
   （根+所有后代）。**只传 `[root]` 会 200 但完全不落库**（核心坑）。
3. **先删后建**：config/save 同请求「删旧 + 建同名新节点」会 500「存在同名节点」；必须两步
   （`buildConfigDeleteBody` → `buildConfigSaveBody`）。
4. **历史值写入**：子节点 `dataSource=3`（手动输入），`periodDataList[].configVal` 是**字符串**
   （如 `"2952863.32"`），空值写 `null`，`nodeVal=0` 由服务端回填。
5. **根节点聚合**：`sum_child` 根必须**顶层 `dataSource=6`**（模型公式运算）+ 历史期 `periodDataList[].dataSource=6`。
   写成 3 会导致「子节点有数、父节点合计 0」。`fixRootAggregate()` 一键修复。
6. **禁止深拷贝**：不要 `JSON.parse(JSON.stringify(node))`（丢 undefined 键 → 500 系统异常）。

## 验证口径（关键）
- 接口 `code:200` 或「计算成功」都**不代表生效**；必须 `POST predict_config` 回查 + 必要时 `location.reload()`。
- `verify` 命令同时回查 config（childCount/names）、predict（rootNodeVal）、summary（zeroFlag/summaryDetailList），
  三处一致才算落库成功。

## 底稿数据来源（xlsx 解析）
- 底稿是 24MB/72 表，**openpyxl 会卡死**；用 `xml.etree.ElementTree` 或 `unzip` + 手写 tokenizer。
- 工作表映射：管理费用=rId33、销售费用=rId34、职工薪酬=rId37、财务费用=rId40、折旧摊销=rId41。
- 历史期列：销售/管理费用 G=2023/H=2024/I=2025；财务费用 F=2023/G=2024/H=2025（H 可能为空，见备注）。
- 别用正则 `<c ...>(.*?)</c>` 盲匹配（会被自闭合 `<c/>` 打断导致列错位），务必用 ElementTree。

## 安全红线
- 不读取、不打印、不落盘任何 token/cookie/授权链接（`zhmcp_...`）。
- 参数只用数字 id；diff 不得含真实项目人名、本机绝对路径、凭据文件内容。
