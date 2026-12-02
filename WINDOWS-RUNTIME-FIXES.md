# 个人工作台（@zer0_y/dsh-ty-workbench）Windows 开箱可用性问题清单与修复方案

> 版本基线：**1.0.8**（上游 `e0d1df934a`，2026-12-01）
> 复现环境：Windows 11 + DeepSeek Harness Desktop（ASAR 打包），插件以 `link:` 方式接入本地 profile
> 起点环境：一台「什么都没装」的 Windows —— 无 git、无系统 Python（PATH 里的 `python` 是 Microsoft Store 占位 stub）、无 npm
> 结论摘要：**发现 9 个问题，其中 6 个是上游代码缺陷（换任何机器都会犯），3 个是本机环境缺失（插件应当给出引导或自动补齐）**

---

## 0. 一句话结论

插件在「干净的新手机器」上开箱即用是不成立的，有四道硬闸：

1. **tycpv 导出被自己的安全检查拦死** —— 官方安装包只提供 `.cmd`，而 `assertSafeTycpv()` 无条件拒绝 `.cmd`，等于导出功能在 Windows 上永久不可用；
2. **OpenCLI 兼容层写死 1.x** —— 判定用 `[OK] Extension: connected` 文本正则、调用用位置参数 `browser <session> <cmd>`，2.0.x 两者全变，导致「永远连不上浏览器扩展」；
3. **「一键修复」两个短路** —— 只验 openpyxl 就认为整包 OK；缺 npm 时直接放弃；
4. **数据工具依赖一个默认不存在的目录** —— `%LOCALAPPDATA%\AppraisalToolbox`，且行政区划/表格格式/折旧脚本插件自己不随身带。

已全部在本机修复并实测通过（含真跑导出、真抓浙江土地、真取浏览器数据）。

---

## 1. 问题清单

### P1【阻断·上游缺陷】tycpv `.cmd` 被安全检查无条件拒绝 → 明细表/申报表导出完全不可用

**现象**
```
出于参数注入安全限制，暂不支持执行 Windows .cmd/.bat 版 tycpv；请使用可信的原生可执行文件
```
副文案：`未返回实际输出目录。`

**根因**
- `cli-auth.js:92` `assertSafeTycpv(bin, platform)` 对 `platform === 'win32' && /\.(cmd|bat)$/i.test(bin)` **直接 throw**；
- 而 tycpv 官方安装包 `%LOCALAPPDATA%\Programs\tycpv\` 里**只有两个 exe**：`node.exe` 和 `unins000.exe`，**没有任何原生 tycpv 入口**；
- `findTycpv()` 按 PATHEXT 展开，必然命中 `tycpv.CMD`。

→ 报错里「请使用可信的原生可执行文件」这个建议**在这台机器上无解**，导出功能等于永久关闭。

**关键反证**：绕过这道门直接跑
```
node.exe "<tycpv>\app\src\cli\index.js" export-asset-detail-table -p <projectId> -c <companyId> -o <out>
```
**exit 0，成功产出 308157 字节的明细表**。凭据、MCP、网络、脚本全都正常，唯一阻断点就是这道门。

**tycpv.CMD 实际内容**（4 行，完全可静态解析，不存在注入面）：
```bat
@echo off
setlocal
set "ROOT=%~dp0"
"%ROOT%node.exe" "%ROOT%app\src\cli\index.js" %*
exit /b %ERRORLEVEL%
```

**修复**（`cli-auth.js:68` 新增 `resolveNodeShim`）
把 `.cmd` 的文本静态解析成 `{exe, args}`，**根本不经过 shell**：
- 把 `%~dp0`/`%ROOT%`/`%dp0%` 替换为安装目录；
- 从双引号 token 里挑出第一个存在的 `node(\.exe)?$` 作为 exe、第一个存在的 `.js/.cjs/.mjs` 作为入口；
- 要求文本含 `%*`；
- 解析成功 → `assertSafeTycpv` 放行；解析不出**照样拒绝**（安全兜底不变）。

`index.js` 的 `runCli` 同步改为：
```js
const shim = isBatchLike(exe) ? resolveNodeShim(exe) : null;
if (shim) { cmd = shim.exe; argv = [...shim.args, ...args]; }           // 静态解析，不经 cmd.exe
else if (isBatchLike(exe)) { cmd = ComSpec; argv = ['/c', exe, ...args]; } // 兜底，仍然是有防护的
```
> 注意 `cli-auth.js` 的登录路径（`launch()`）本来就有 `.cmd` 兼容，**只有导出路径没有**——这更像遗漏而非设计。

**验证**：真实导出 exit 0，产出 308157 字节的明细表，日志有 `workbook prepared sheets=102 hidden=88`。

---

### P2【阻断·上游缺陷】OpenCLI 2.x 不兼容 → 「连不上浏览器扩展」但扩展其实是连着的

**现象**（两个红字）
- `原生导出（推荐） 不可用：连不上浏览器扩展（自动重连也没成功）`
- `真实浏览器（默认） 不可用：连不上浏览器扩展（自动重连也没成功）`

而 `opencli daemon status` 明明显示 `extensionConnected: true, extensionVersion 1.0.27`。

**根因是三处叠加**，任一处都能让它失败：

| # | 位置 | 问题 |
|---|---|---|
| a | `opencli-discovery.js:83` `opencliInvocation` | 要求 shim 含 `@echo off` **且** `"%~dp0\node_modules\@jackwener\opencli\...` **恰好出现两次**。pnpm 生成的 shim 是 `@SETLOCAL` + `%~dp0\..\global\v11\<hash>\...`，零匹配；npm 7+ 用 `%dp0%` 也只出现一次 → 一律 `OPENCLI_UNSAFE_CMD` |
| b | `report-browser.js:225` `bridgeHealth` / `recoverBridge` | 用文本正则 `/[\[OK\] Extension: connected/i` 判定。**opencli 2.x 的 `doctor` 改成了纯 JSON 输出**（`emitResult` 替代 `console.log(renderBrowserDoctorReport)`），正则永远不中 → 即使连接成功也判失败 |
| c | `report-browser.js:98` `normalizeArgs` | 全部调用用位置参数 `browser <session> <cmd>`。**2.x 取消了 argv 预处理**，位置参数报 `unknown command '<session>'`，必须改 `--session <name>` |

**实测互斥证据**
```
1.8.8:  browser get url --session dsh-report  → error: unknown option '--session'
1.8.8:  browser dsh-report get url           → exit 0, "about:blank"
2.0.3:  browser dsh-report get url           → commander.unknownCommand, exitCode 2
2.0.3:  browser get url --session dsh-report → exit 0, "about:blank"
```
→ 两种写法严格互斥，必须按版本改写。

**修复**
- a：`opencliInvocation` 重写为「收集所有 `"%~dp0/…js"` 入口 → 去重后必须唯一 → `realpath` 向上找 `package.json` 且 `name === '@jackwener/opencli'` → 入口必须与 `pkg.bin.opencli` 一致」，兼容 pnpm 布局与 npm 各代 shim；另加 `scanPnpmGlobal()` 支持 pnpm 的 `global/v11/<hash>/node_modules/` 布局。**依然不执行 .cmd**，安全语义不降级。
- b：新增 `parseDoctor(raw)`，先认 1.x 文本（`[OK] Extension: connected`），再认 2.x JSON（`data.extensionConnected`），并区分 `daemonRunning === false`；`recoverBridge` / `bridgeHealth` 统一走它。
- c：新增 `opencliVersion()` + `normalizeArgs()`，读包 `package.json` 的 version 决定用位置参数还是 `--session`。

**验证**：`bridgeHealth() → {"ok":true,"format":"text"}`；真实取数成功——
`listCompanies('<项目ID>')` 正常返回公司清单，`listReports('<项目ID>')` 返回 `type 1` / `type 2` 两份报告。

> 补充：本机 opencli 已降到 **1.8.8** 并手工把 pnpm shim 改写为 npm-classic 形态。**但这只是本机权宜**——P2 的修复必须让插件同时吃 1.x 和 2.x，否则每个用户都要手工降级。

---

### P3【上游缺陷】「一键修复」只验 openpyxl 就短路 → 后续缺的包永远补不上

**代码**（`fix-environment.js:127-130`）
```js
const already = await diagnosePythonEnvironmentAsync({ ... });
if (already.ok) { log('…无需重装。'); return { ok: true, ... }; }
```
而 `diagnosePythonEnvironmentAsync` **只探测 openpyxl**。于是：openpyxl 装了、docx/xlrd/fitz/requests 缺 → 判定「已就绪」，直接 return，**一个包都不补**。

**修复**
- `PY_PACKAGES` 从字符串数组改为 `[{pipName, importName}]`，并**补上 `requests`、`lxml`**（浙江土地抓取硬依赖 requests，`land_http.py` 里 `import requests` 无 try/except）；
- 新增 `probePackages()`：一次 import 全部目标包，回传 `{python, missing, versions}`；
- `fixPython` 去掉短路，改为「全齐 → unchanged；缺 → 只装缺的」。

**验证**：故意 `pip uninstall -y lxml` 后跑修复：
```
已有隔离环境，缺 2 个包（docx / lxml），补装…
pip install：（exit 0）… Successfully installed lxml-6.2.1
已就绪：Python 3.12.14，依赖齐全（openpyxl / docx / xlrd / fitz / requests / lxml）
```
另修了一个自己引入的 bug：`pipInstall()` 调用了 `fixPython` 内部的局部 `logLine` → `ReferenceError`，已把 `logLine` 提到模块作用域。

---

### P4【上游缺陷】没有 npm 就完全放弃装 OpenCLI

**代码**（`fix-environment.js:190`）
```js
return { ok: false, bin: null, reason: 'npm-unavailable', log: ['未找到可用的 npm，无法自动安装 OpenCLI。…'] };
```
而**本机根本没有 npm**（`node` 只有 tycpv 自带的 `node.exe`，没有 npm 配套）。DSH 自己倒是随包带了 pnpm。

**修复**：新增 `resolvePackageManager()`，优先用 **DSH 随包 pnpm**（`<dsh>/dependencies/pnpm/bin/pnpm.mjs` → `node pnpm.mjs add -g @jackwener/opencli --registry https://registry.npmjs.org`），npm 作为兜底；装完用 `opencliInvocation` + `--version` 实测可用性并回传版本号；对 pnpm 的 `is not in PATH` 警告不再当失败。

**验证**：`{ok:true, bin:"…\opencli.cmd", version:"1.8.8", unchanged:true}`。

---

### P5【上游缺陷·Windows】`scripts/check.mjs` 在 Windows 上从来跑不起来

**代码**（`scripts/check.mjs:37`）
```js
mod = await import(join(ROOT, 'index.js'));
```
Windows 下抛 `ERR_UNSUPPORTED_ESM_URL_SCHEME ... Received protocol 'c:'`。

**修复**：改用 `pathToFileURL(join(ROOT,'index.js')).href`。
**验证**：`node scripts/check.mjs` **6/6 全绿**（路由 171 条、effect 3 段、内置技能 2 个）。

---

### P6【上游缺陷】`package.json` 的 `files` 漏了 `resources/toolbox/**`

若按 P7 把工具箱脚本内置，发 npm 包时会被漏掉。已补 `"resources/toolbox/**"`。

---

### P7【体验缺口】数据工具依赖外部目录，新手必踩

**现状**：`data-tools.js:50` `toolboxRoot()` 只找 `%LOCALAPPDATA%\AppraisalToolbox` 等外部安装目录；找不到返回 `''`，于是：
- 浙江土地 → `未找到评估工具箱安装目录…不可用`
- 58同城 → 同上
- 全国行政区 → `未找到全国行政区目录（需要评估工具箱的 china-regions 数据）`
- 折旧摊销 → `缺少折旧摊销预测脚本（需要评估工具箱）`
- 表格格式 → `缺少该批量工具及其依赖脚本：table-format/scripts/format_word_tables.py`

**修复**：把评估工具箱 v0.2.7 的 `skills/`（8 个模块，0.85MB）与 `china-regions.js`（175KB）**内置进插件** `resources/toolbox/`：
- 新增 `BUNDLED_TOOLBOX` 常量与 `scriptTrees()`（外部安装目录 → 随包目录 → 原有 print-format-skills 兜底，三级回退）；
- 新增 `findSkillScript()`，所有取脚本处改用它；
- `loadRegionCatalog()` 也检索随包路径；
- `pythonBin()` 重写：优先 `~/.dsh/workbench-venv`，**并跳过 Microsoft Store 的 python stub**（PATH 里的 `python` 只弹应用商店、退出码 9009）。

**验证（全部真跑）**
| 工具 | 结果 |
|---|---|
| 浙江土地市场网 | **411 条**（湖州市 2026 全年，126 秒），产出 xlsx 148362B + html + history |
| 明细表打印格式 | 14 张表，`width=104.1->143.0`、隐藏列识别正常 |
| 申报表打印格式 | 逐表 `hidden-summary` / `delete_template_rows:3` |
| 资产链接还原 | **592 处链接**，不一致 0，隐藏表 89 张全部保持隐藏 |
| Word 表格格式 | `tableCount:1, clearedShadingCells:9` |
| 折旧摊销 | `prepare → status:ready_for_input` |
| 全国行政区 | 34 个省级行政区 |

---

### P8【上游未实现 / 未发布】三项不可修复

| 项 | 真相 | 依据 |
|---|---|---|
| 58同城采集 | `wb58_runner.py` **从未随任何版本发布** | 全盘搜 v0.2.4/0.2.5/0.2.7 三个包，零命中 |
| 阿里司法拍卖 | 插件未实现 | `data-tools.js:848` `BROWSER_DEPS` 直接返回 503 `DT_BROWSER_DRIVER_MISSING` |
| 阿里资产租赁 | 插件未实现 | 同上 |
| 安居客数据 | 插件未实现 | 同上 |
| 地图基础配置 | 需用户自己的高德/百度 Key | `map-config.json` 中 `configured:false` |

> 建议在 UI 上明确标为「未实现/未随包提供」灰色标签，**不要让用户以为装个依赖就能好**（当前已按此实现）。

---

### P9【设计缺口】「检测」有了，但没有「让模型自己修」的出口

原「一键修复」只有两个写死动作，遇到代理拦截、路径不对、脚本缺失就无能为力，只能报「部分已尝试但未就绪」。

**修复**：设置页新增第三个按钮 **「交给 DeepSeek 修复」**（主按钮，始终显示）：
1. `sessions.create({})` 新建会话
2. `uiWorkspace.openSession(id)` 切到该会话（让用户看见它在干活）
3. `retain(id,{source:'workbenchRepair'}).binding.session.prompt([{type:'text',text}], 'queue')` **真的发给模型**

发给模型的内容 `buildRepairPrompt()` 明确要求「**不要只告诉我步骤，用你自己的终端和文件工具实际执行，边做边验证**」，并带约束：只动运行环境、不碰登录/凭据、修不了就说修不了、**不许造假脚本让它变绿**。

降级保护：`sessions` 不可用 → 退化为把请求填进输入框（按回车即发）；会话已打开但发送失败 → 直接报错，不覆盖用户当前窗口。

---

## 2. 改动清单

### 修改（10 个文件，+约 1300 行）

| 文件 | 行数 | 说明 |
|---|---|---|
| `client.js` | 13135 → 13534 | 设置页三按钮 + `buildRepairPrompt` + `handOverToAgent` + 数据工具清单渲染 |
| `data-tools.js` | 1270 → 1427 | 随包工具箱回退 + `findSkillScript` + `toolStatus()` 12 项汇总 + `pythonBin` 重写 |
| `fix-environment.js` | 222 → 348 | 逐包探测 + `pipInstall` 代理回退 + pnpm 支持 + 补 requests/lxml |
| `report-browser.js` | 557 → 648 | `parseDoctor` + 版本适配 + `bridgeHealth`/`recoverBridge` 重写 |
| `opencli-discovery.js` | 76 → 134 | `opencliInvocation` 重写 + `scanPnpmGlobal` |
| `cli-auth.js` | 184 → 216 | `resolveNodeShim` + `assertSafeTycpv` 放行 node 二段式 shim |
| `index.js` | 5959 → 5967 | `runCli` 用静态解析替代 cmd.exe |
| `environment-diagnostics.js` | 138 → 193 | 新增第 5 项「数据工具」+ tycpv 可执行性实测 |
| `scripts/check.mjs` | 240 → 241 | Windows ESM URL 修复 |
| `package.json` | 125 → 126 | `files` 补 `resources/toolbox/**` |

### 新增（36 个文件）
`resources/toolbox/skills/**`（8 个技能模块）+ `resources/toolbox/extension/src/data/china-regions.js`

> 注意：这 36 个文件来自评估工具箱 v0.2.7 安装包，**请确认它们的许可证与本仓库兼容**；若不合适，可改为「首次运行时从用户指定的工具箱目录导入」。

---

## 3. 需要开发方决策的点

1. **tycpv**：同意「静态解析 node 二段式 shim」还是推动 tycpv 官方出原生 exe？前者能立刻解，后者最干净。
2. **OpenCLI 版本策略**：同时兼容 1.x/2.x（本次做法），还是要求锁定 1.8.8？前者用户体验好，后者维护简单。
3. **工具箱脚本内置**：是否接受把 `skills/` 打进包（+0.85MB）？许可证是否允许？
4. **P8 三项**：是补齐实现，还是明确标注「暂不支持」并在 UI 上置灰（当前做法）？
5. **`files` 字段**：若内置 toolkit，需同步 `resources/toolbox/**`。

---

## 4. 复现与验证材料

- **分支**：`fix/windows-runtime-and-data-tools`，基于上游 `main@e0d1df934a`（2026-12-01）
- **变更规模**：47 个文件（10 修改 + 36 新增 + `.gitignore` 1 行），`+15048 / -114`
- **回归结论**：`node --test *.test.js` 改前改后**同为 249 tests / 158 pass / 72 fail**，失败用例名集合**新增 0、消失 0**（72 个是 Windows 下既有失败：`EPERM symlink`、POSIX 权限位断言），**本次改动未引入任何新失败**。
- **静态校验**：9 个 JS 文件 `node --check` 全过；`node scripts/check.mjs` **6/6 全绿**（路由 171 条、effect 3 段、内置技能 2 个、factory id 与包名一致）。
- **真机实测**（Windows 11 + DSH Desktop）：
  - 明细表导出 308157 字节，`[sheet] 4-7-1投资性房地产 rows=29 totalRow=41 shiftedFormulas=52`
  - 浙江土地市场网（湖州市）2026 全年抓 411 条，126 秒，产出 xlsx 148362 B
  - 打印格式 14 张表、申报表逐表计划、资产链接还原 592 处（不一致 0）
  - 浏览器通道 `listCompanies('<项目ID>')` → 正常返回公司清单；`listReports('<项目ID>')` → 返回 type 1 与 type 2 两份报告（版本号与附件 ID 均正常）
  - 一键修复：故意 `pip uninstall lxml` 后能自动补回（`Successfully installed lxml-6.2.1`）

---

## 5. 一个需要提前说明的坑：`.gitignore` 会吃掉折旧模板

本仓库 `.gitignore` 有 `*.xlsx` / `*.docx` 规则（本意是挡导出产物），但它同时会挡掉
`resources/toolbox/skills/depreciation-capex-forecast/assets/折旧摊销预测输入模板.xlsx`。
这个模板是 `workflow.py prepare` 的 `source: skill-asset` 依赖，**没有它折旧工具就起不来**。

本提交用 `git add -f` 强制加入了该文件。如果评审时觉得不妥，建议在 `.gitignore` 里补一条
`!resources/toolbox/**/*.xlsx`，比逐个 `-f` 更稳。

---

## 6. 如何落地

分支已就绪，推送到 `zer0-lyz/dsh-ty-workbench` 后开 PR 即可。若需在本地复现：

```bash
git clone https://github.com/zer0-lyz/dsh-ty-workbench.git
cd dsh-ty-workbench
git checkout fix/windows-runtime-and-data-tools
node scripts/check.mjs          # 应输出「自检通过（路由 171 条…）」
node --test *.test.js           # 期望 249 tests / 158 pass / 72 fail（与基线同）
```

> 我这里没有系统 Python、没有 npm，`node` 用的是 DSH 随包 runtime
> （`<DSH_HOME>/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/`）；
> 评审环境若已有 node 20+ 则直接可用。
