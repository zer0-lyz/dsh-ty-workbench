# Windows 新机验收清单 · 交接文档

> 本文档供在 **Windows 真机**上执行的 agent 使用，作为「环境/浏览器方案」新机验收的唯一交接依据。
> 交接方（macOS 侧）已在分支 `fix/environment-and-browser-detection` 完成代码修复、专项测试与本机真实只读实测；**Windows 新机实测通过前，不得发布 npm 1.0.9 或插件市场**。

---

## 0. 一句话背景

个人工作台插件（`@zer0_y/dsh-ty-workbench`）此前「环境自检」与「浏览器通道」存在假就绪、静默降级、跨账号串浏览器等问题。本分支做了 9 个提交的修复（详见第 3 节）。这些修复在 macOS 已回归通过，但其中大量分支逻辑依赖 Windows 的路径分隔符、`.cmd/.bat` 可执行体、`explorer.exe` 行为、`py -3` 等，**必须 Windows 实机复验**，否则不能合并发布。

## 1. 仓库与分支

| 项 | 值 |
|---|---|
| 仓库 | https://github.com/zer0-lyz/dsh-ty-workbench |
| 交接分支 | `fix/environment-and-browser-detection`（已推送 origin，领先 main 9 个提交） |
| 基底 | `main`（`e0d1df9`） |
| 包名 | `@zer0_y/dsh-ty-workbench`（factory id 必须与此一致） |
| Node 要求 | ≥ 20（DSH 自带运行时即可） |
| Python 要求 | 3.10+，导出整理需 `openpyxl`，报告表格格式需 `python-docx`，旧 `.xls` 需 `xlrd`，PDF 解析需 `PyMuPDF`(fitz) |

```bash
git clone https://github.com/zer0-lyz/dsh-ty-workbench.git
cd dsh-ty-workbench
git fetch origin
git checkout fix/environment-and-browser-detection
git status   # 必须干净（见下）
```

### ⚠️ 不要动这两个文件

macOS 侧有**两个未提交 WIP**（`client.js` 的「58 城市目录在线化 rev27」、`data-tools.js`），它们**没有包含在交接分支里**（branch 上这些文件仍是 main 基线版本）。Windows agent：

- **不要**把这两个文件覆盖、提交或带进 PR；
- 你的验收改动一律**另建分支**提交，且**不要 touch `client.js` 的 WIP 部分**；若你的验收需要改 `client.js` 设置页，请基于分支基线改，并在 PR 描述里标注「与 macOS 侧 WIP 无关」。

## 2. 自检 / 回归入口（先跑，确认基线可用）

```bash
node --test                  # 期望 283 项全过（283/283）
node scripts/check.mjs       # 期望「自检通过（路由 174 条、effect 3 段、内置技能 2 个）」
node --check index.js        # 全量语法检查（可对每个改动文件逐个 --check）
```

> 注意：`node --test` 在 Windows 首次跑可能因路径分隔符触发个别用例失败。**如实记录**：哪些用例失败、失败信息全文，这本身就是 Windows 验收要抓的差异信号，不要自行改测试去「放水」。

## 3. 交接分支做了什么（11 提交）

| 提交 | 内容 | 对 Windows 的关键影响 |
|---|---|---|
| `8464a21` | OpenCLI 分层检测（可执行/daemon/扩展分开判定） | 消除「有 opencli 就报就绪」假象 |
| `be40d7c` / `a4e4f88` | Python 解释器解析同源，统一 `DSH_WORKBENCH_PYTHON` 兼容别名 | Windows `Scripts/python.exe` 路径 |
| `eb6774c` | 浏览器文案中性化（Chrome→浏览器） | 无平台差异 |
| `e7ba042` | 「交给模型排障」脱敏产出、不自动执行 | 无平台差异 |
| `c5aa771` | 浏览器通道可指定 opencli profile（store + 三通道透传 + 设置页） | profile 概念在 Windows 需实测 |
| `766a9ec` | 浏览器目标一致性 + 环境修复精准化（全依赖复检、tycpv 授权拆分） | tycpv `.cmd/.bat` 授权态拆分 |
| `ef2bce8` | browser profile 专项测试（透传 + 拒绝降级语义） | 纯测试 |
| `087560b` | bogus profile 快速失败（预检 profile-disconnected，<1s 拒绝） | 依赖 opencli daemon `/status` |
| `19a0bc9` | 本交接文档 | — |
| `f7f59bf` | 预检接入报告导出/写回 + 收益法通道（opencli-profile.js 共享模块；tysync 原实现迁入） | macOS 真机实测 bogus profile：报告 36ms / 收益法 26ms / 同步 26ms 干净拒绝（原挂 45s）；Windows 需复测 F 项 |

## 4. Windows 待实测点（逐条，含代码定位）

> 顺序按风险从高到低。每条给「验什么 / 在哪 / 怎么验 / 预期」。

### A. OpenCLI 可执行体查找与 `.cmd/.bat` shim（风险最高）

- **代码**：`opencli-discovery.js:7`（win32 找 `opencli.exe`/`opencli.cmd`）、`:9`（`APPDATA\npm`）、`:11`（PATH 用 `;` 分隔）、`:51-67`（`.cmd/.bat` 的 shim 重写：读 `%~dp0` 下 opencli 入口、校验两分支同名、失败抛 `OPENCLI_UNSAFE_CMD`）。
- **验什么**：Windows 上 `npm i -g @jackwener/opencli` 后，`opencli` 通常是 `opencli.cmd`（npm shim）而非原生 exe。验证插件能否正确找到它、并且 shim 重写是否安全放行（而不是误判为 `OPENCLI_UNSAFE_CMD` 拒绝）。
- **怎么验**：运行插件「环境自检」→ 看 OpenCLI 一栏是否 `runnable: true`；再实际触发一次需要浏览器通道的操作（报告写回或同步），看是否走通。
- **预期**：能识别 `opencli.cmd` 且安全 shim 放行；若报 `OPENCLI_UNSAFE_CMD`，记录完整报错与 `opencli-discovery.js:51-67` 判断分支，反馈 macOS 侧。

### B. tycpv `.cmd/.bat` 的授权 vs 导出策略

- **代码**：`cli-auth.js:16`（`WIN = win32`）、`:61-62`（**导出**对 `.cmd/.bat` 抛「参数注入安全」拒绝）、`:140`（**登录**保留 `.cmd` 固定参数兼容）、`:103`（`TYCPV_BIN` 提示「Windows 为 tycpv.cmd」）。
- **验什么**：Windows 上 tycpv 通常是 `tycpv.cmd`。验证：①登录授权是否真能走通（保留兼容路径）；②导出是否如设计被拒，还是应该支持原生 `tycpv.exe` 而当前缺检测。
- **怎么验**：设 `TYCPV_BIN` 指向 `.cmd`，分别走「授权 CLI」和「自动导出」，记录两条路径的实际结果。
- **预期**：登录可用、导出被干净拒绝且报错文案可理解；若有原生 `.exe`，验证 `.exe` 能否同时用于登录与导出（.exe 不在 `.cmd/.bat` 拒绝分支内）。

### C. Python 解释器解析（venv / DSH runtime / py -3）

- **代码**：`python-environment.js:25`（venv `Scripts\python.exe`）、`:35`（DSH runtime 候选 `python.exe` + `Scripts\python.exe`）、`:37`（PATH 候选 `python.exe`/`python3.exe`）；`scanner.js:100`（venv `Scripts\python.exe`）、`:106`（runtime `python.exe`）、`:109`（`py -3` 回退）、`:335`（提示 `DSH_WORKBENCH_PYTHON`）。
- **验什么**：①裸机无 Python 时是否走到 `py -3`（Windows 商店 Python 启动器）；②有 venv 时是否优先 `Scripts\python.exe`；③DSH 自带 runtime 的 Windows 布局（`runtime\python.exe` vs `runtime\Scripts\python.exe`）是否命中。
- **怎么验**：环境自检 → 看 scanner 一栏报告的解释器路径与就绪状态；分别在有/无 Python 的环境下各跑一次。
- **预期**：解释器路径正确、`DSH_WORKBENCH_PYTHON` 指向 `python.exe` 时能覆盖；README 中「DSH 运行时 Windows 布局尚需实机验证」这条应在本次验收后给出结论。

### D. `explorer.exe` 不传 windowsHide（防窗口隐藏）

- **代码**：`opener.js:24-31`（win32 用 `explorer.exe`、reveal 用 `/select,`）、`:53`（explorer 成功也以退出码 1 退出属正常）、`:10-19`（**永不传 windowsHide** 的注释与原因）。
- **验什么**：点「打开项目文件夹」/「打开文件」/「在资源管理器中显示」后，资源管理器窗口**肉眼可见**（不被 SW_HIDE 隐藏），且退出码 1 不被误报失败。
- **怎么验**：真实点开一个项目文件夹，确认窗口可见、无假成功/假失败。
- **预期**：窗口可见、`{ok:true}`；不存在路径返回 `{ok:false,error:...ENOENT}` 而非假报成功。

### E. 默认目录与盘符根 mkdir

- **代码**：`store.js:29`（`DEFAULT_DIR = D:\天源评估\个人工作台`）、`:31`（`DEFAULT_PROJECTS_DIR = D:\天源评估\00项目ing`）、`:36`（盘符根 `D:` 补分隔符，防削成 `D:`）、`:309`（项目可放任意位置）。
- **验什么**：①无 `D:` 盘的机器上（例如仅 C 盘），默认目录解析是否报可理解的错误、是否可引导用户在设置页改目录；②有 `D:` 盘时默认目录能否正常创建，`D:` 根目录拼接不被削成 `D:`。
- **预期**：`D:` 拼接正确；无 D 盘时给出可操作引导而非静默失败。

### F. 浏览器 profile 透传与预检（Windows 下 opencli profile 语义）

- **代码**：`report-browser.js:29-38`（`--profile` 插在 `browser` 子命令前）、`tysync.js:108-133`（`profileConnectParams` 拒绝静默降级、`precheckProfileConnected` 快速失败）、`:820`（openSyncPage 先解析 profile 再建 bridge）。
- **验什么**：Windows 上 opencli 是否同样支持 `--profile` 与 `/status?contextId=` 预检；指定一个存在的 profile 能否走通、指定不存在的 profile 是否 <1s 干净拒绝（而非挂 45s 或静默退回默认浏览器）。三条通道都要测：报告导出/写回（report-browser.js → ensureBound/openTyHost 入口）、收益法（income-browser.js → runIncomeCommand 入口）、同步（tysync.js → profileConnectParams），共享预检逻辑在 `opencli-profile.js`（assertProfileConnected / profileConnectParams）。
- **怎么验**：设置页选 profile → 触发一次报告写回/同步；再填一个不存在的 profile → 触发，看是否快速报「浏览器未连接/不存在，已停止（不会改用默认浏览器）」。
- **预期**：存在→走通；不存在→快速干净拒绝。

### G. tycpv 授权态拆分（installed vs authenticated）

- **代码**：`environment-diagnostics.js:68-83`（`ok = installed && authenticated`，分别记录 `installed`/`authenticated`/`binPath`/`reason`/`guidance`）。
- **验什么**：装好 tycpv 但未 `login` 时，环境自检是否显示「已安装但未授权」而非「就绪」；`login` 后是否变「就绪」。
- **预期**：三态（未装 / 已装未授权 / 已授权）能正确区分。

### H. 环境一键修复精准化（全依赖复检，不只 openpyxl）

- **代码**：`fix-environment.js`（`SCAN_MODULES=['docx','openpyxl','xlrd','fitz']`、先验 openpyxl 再验整组、缺项返回 `scan-modules-missing`）、`python-environment.js`（`probePythonModulesAsync` 探测整组可导入性）。
- **验什么**：在只有 `openpyxl`、缺 `python-docx`/`xlrd`/`fitz` 的 Windows 环境跑「一键修复」，确认它**不再**只验 openpyxl 就报成功，而是明确列出缺失模块并（可选）补装。
- **预期**：修复后报告「缺哪些扫描模块」而非假成功；补装路径若因网络失败应如实报错不掩盖。

## 5. 真实宿主验收（Windows 版，最小集）

> 以下需在真实 DeepSeek Harness 桌面版 + 真实天源/浏览器登录态下做，不能用 mock。

1. **环境自检**：页面「环境自检」四栏（Python / OpenCLI / tycpv / 扫描）各自状态正确、无假就绪。
2. **一键修复**：制造一个缺依赖场景 → 点修复 → 缺项被准确报告。
3. **浏览器通道**：选 profile → 真实写回一条报告节点 / 触发一次天源同步 → 确认落在所选浏览器 profile 上（而非默认浏览器）。
4. **bogus profile**：填不存在 profile → 触发 → 快速干净拒绝。
5. **打开文件夹**：点开项目文件夹，窗口可见。
6. **tycpv**：授权态三态正确；登录可用。

## 6. 报告产出（回传 macOS 侧的交接物）

按下面格式，把每一项的结果写进回执（Markdown 或直接回帖）：

```
### 机器信息
- Windows 版本 / Node 版本 / Python 布局（有无 D 盘、有无 venv、有无 py 启动器）
- opencli 版本 / tycpv 形态（.cmd 还是 .exe）

### 自检结果
- node --test 通过数/失败数 + 失败用例全文
- node scripts/check.mjs 输出

### 逐条验收（A–H + 真实宿主 1–6）
- 每条：✅ 通过 / ❌ 失败 / ⚠️ 差异
- 失败或差异：完整报错 + 相关文件:行号 + 复现步骤

### 结论
- 可否合并 main？可否发布 npm 1.0.9 + 市场？
```

## 7. 发布门槛（硬约束）

- Windows 新机验收**全部关键项**（A/B/C/D 四类高风险）✅ 之前，**不合并、不发布**。
- 任何「假就绪 / 静默降级 / 跨账号串浏览器 / 窗口不可见」类问题复现，即为**阻断**，须先修复再复验。
