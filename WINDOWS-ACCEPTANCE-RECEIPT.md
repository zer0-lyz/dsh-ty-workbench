# Windows 真机验收回执

> 依据：`WINDOWS-ACCEPTANCE.md`（唯一验收依据）
> 被验分支：`fix/environment-and-browser-detection` @ `19a0bc9`（领先 main 10 个提交）
> 验收改动分支：`fix/windows-acceptance-blockers` @ `f121e6d`（基于交接分支 HEAD，未改动 `client.js` / `data-tools.js`）
> 验收时间：2026-12-03

---

## 1. 机器信息

| 项 | 值 |
|---|---|
| Windows | Windows 11 Pro，build 26300 |
| Node | v24.21.0（DSH 自带运行时 `dsh-runtimes/dsh-primary-runtime/dependencies/node`） |
| Python | 有 venv：`~/.dsh/workbench-venv`（Python 3.12.14 + openpyxl 3.1.5 + docx/xlrd/fitz/requests 齐全） |
| D 盘 | 有（`D:\` 存在）→ **E 项「仅 C 盘」场景无法覆盖** |
| `py` 启动器 | **不存在**（`Get-Command py` 为空）→ **C 项 `py -3` 回退分支无法覆盖** |
| opencli | 1.8.8（`~/.npm-global/bin/opencli.cmd`，npm-classic 形态 shim）；daemon 运行中（PID 19948，port 19825） |
| tycpv 形态 | `%LOCALAPPDATA%\Programs\tycpv\tycpv.CMD`（**无原生 `.exe`**，目录内只有 `node.exe` 与 `unins000.exe`） |
| 浏览器 | 验收时 msedge/chrome 进程数 = 0（扩展 `disconnected` 是真实状态） |
| DSH GUI | `http://127.0.0.1:58960` 返回 401（需已登录窗口），按 `verification.md` 未绕过鉴权 |

---

## 2. 自检结果

### 2.1 `node scripts/check.mjs`

**交接分支原状：❌ exit 1**

```
✗ 模块无法 import：Only URLs with a scheme in: file, data, and node are supported by the
default ESM loader. On Windows, absolute paths must be valid file:// URLs.
Received protocol 'c:'
Error [ERR_UNSUPPORTED_ESM_URL_SCHEME]
```

根因：`scripts/check.mjs:37` `mod = await import(join(ROOT, 'index.js'));` —— 该文件在交接分支上与 main 一致（`git diff --stat main..HEAD -- scripts/check.mjs` 无输出），即 **Windows 上这个自检脚本从未跑通过**。

**验收修复后：✅ 6/6 全绿**

```
[6/6] 包名与 client factory id
  ✓ client.js factory id 与包名一致：@zer0_y/dsh-ty-workbench
  ✓ cordis.patch.yml 引用的包名一致
  ✓ exports ./client 指向 client.js

✓ 自检通过（路由 172 条、effect 3 段、内置技能 2 个）
```

> ⚠️ 文档第 2 节期望「路由 **174** 条」，实测为 **172** 条（main 基线也是 172）。属文档笔误，非功能缺陷。

### 2.2 `node --test`

| 版本 | tests | pass | fail | skipped |
|---|---|---|---|---|
| main 基线（`e0d1df9`） | 258 | 164 | **74** | 20 |
| 交接分支原状（`19a0bc9`） | 278 | 180 | **77** | 21 |
| 验收修复后 | 279 | 184 | **74** | 21 |

**逐用例名对比（去掉耗时后去重）：相对 main 新增失败 0 个，消失 1 个。**

- 新增：**无**
- 消失：`runEnvironmentFix returns ok:false for opencli when npm is unavailable`（该用例在 main 上也失败；本分支改了 `fixOpencli` 的分流逻辑后转绿）

> ❌ **文档期望「278/278 全过」与实际严重不符**。74 个失败**全部是 main 上也存在的同一批**，不是本分支引入的回归。逐项归因见 2.3。

### 2.3 74 个失败的归因（全部为 Windows 平台限制，非分支回归）

| 类别 | 数量 | 典型报错 |
|---|---|---|
| 符号链接权限 | 9 | `Error: EPERM: operation not permitted, symlink '...' -> '...'` |
| POSIX 权限位断言 | 8 | `Error: archive directory must be private and owned by current user` |
| 测试夹具用 POSIX shell / `chmodSync` | 其余 | 夹具造 `#!/bin/sh` 脚本，Windows 无 shebang 解释 |
| 临时目录清理时序 | 1 | `EBUSY: resource busy or locked, rmdir '...\dt-link-test-*\skills\asset-link-restore\scripts'` |

已验证：**单独跑 `data-tools-link-restore.test.js` → 4/4 全过**（`EBUSY` 是并发清理竞态，非功能缺陷）。

失败全文留存于交付物 `test-main.log` / `test-accept.log` / `test-final.log`。

---

## 3. 逐条验收（A–H）

### A. OpenCLI 可执行体与 `.cmd/.bat` shim —— ❌→✅（已修复）

**交接分支原状：❌ 阻断**

实测 `opencliInvocation()` 对 **npm 7+ 生成的 `opencli.cmd`** 一律拒绝：

```
OPENCLI_UNSAFE_CMD: 无法可靠确定同一 npm 包入口
```

复现步骤：用 npm 7+ 真实 cmd-shim 模板写一个 `opencli.cmd`（内容为 `@ECHO off` / `GOTO start` / `:find_dp0` / `SET dp0=%~dp0` / `"%_prog%"  "%dp0%\node_modules\@jackwener\opencli\dist\src\main.js" %*`），调 `opencliInvocation(bin, ['--version'])` → 抛错。

根因两条硬闸：

- `opencli-discovery.js:61` `if (!/^@echo off\s*$/im.test(shim)) throw unsafe();` —— npm 7+ 写的是 `@ECHO off`（大写）且后面紧跟 `GOTO start`；
- `opencli-discovery.js:62` 正则硬编码 `"%~dp0\(node_modules\@jackwener\opencli\...)"` 且要求 `targets.length !== 2` 才放行 —— npm 7+ 用 `%dp0%` 且入口**只出现一次**。

影响：**任何新机用 `npm i -g @jackwener/opencli` 安装后，插件都会拒绝执行 opencli**，浏览器通道全挂。这正好是文档第 4 节 A 项要抓的「新机首次安装路径」。

**修复**（`opencli-discovery.js`）：接受 `@echo off` / `@ECHO off` 两种写法；入口正则同时认 `%~dp0` 与 `%dp0%`，去重后必须唯一；包根从 `@jackwener` / `opencli` 两段反推（兼容 pnpm 的 `<prefix>/global/v11/<hash>/node_modules/...` 布局）；**shim 指向的入口必须与 `package.json` 的 `bin.opencli` 严格相等**（不放宽为「同在包内」——放宽会让既有安全用例 `Windows rejects non-npm, ambiguous and missing shims` 失败）。

**修复后实测**（`_wbtmp/acc-shim-fix.mjs`）：

| 夹具 | 结果 |
|---|---|
| npm 6 形态（`%~dp0` 两处） | ✅ ACCEPTED |
| **npm 7+ 形态（`%dp0%` 一处）** | ✅ ACCEPTED（修复前 REJECTED） |
| 入口逃出包根 | ✅ REJECTED |
| 两个不同入口 | ✅ REJECTED |
| 非 npm 布局 | ✅ REJECTED |
| 本机真实 shim | ✅ ACCEPTED，entry 落到 `...store/v11/links/@jackwener/opencli/1.8.8/.../dist/src/main.js` |

结论：**A 项通过**（含新机 npm 7+ 场景）。

---

### B. tycpv `.cmd/.bat` 的授权 vs 导出 —— ❌ 未解决（阻断）

**实测**（`_wbtmp/acc-B.mjs`）：

```
findTycpv()            = %LOCALAPPDATA%\Programs\tycpv\tycpv.CMD
export(assertSafeTycpv) = THROW: 出于参数注入安全限制，暂不支持执行 Windows .cmd/.bat 版 tycpv；
                                 请使用可信的原生可执行文件
status()                = {"installed":true,"authenticated":true,"state":"authenticated",
                           "provider":"windows-dpapi","expired":false}
```

分支策略实测：`.exe` → PASS；`.cmd` → THROW；`.bat` → THROW；darwin 平台 → 全部 PASS。

**与文档预期的偏差**：文档预期「导出被干净拒绝且报错文案可理解」——**文案可理解，但在这台机器上「改装原生 exe」这条出路不存在**：

```
%LOCALAPPDATA%\Programs\tycpv\ 内容：
  node.exe (91.7 MB)   ← 唯一可执行体
  tycpv (sh)  tycpv.CMD  tycpv.ps1  tycpv.ico
  app\        (= @zhrdc/tycpv-agent-cli v0.1.0)
  unins000.exe
```

**全目录只有 `node.exe` 与卸载器两个 exe，官方安装包根本不提供原生 `tycpv.exe`。** 报错让用户「请使用可信的原生可执行文件」在 Windows 上是死路。

**登录路径可用**（`cli-auth.js:141-143` 对 batch 走 `ComSpec /c`），用户能正常授权；**但明细表/申报表导出与报告「生成新版本」在 Windows 上 100% 不可用**——调用点 `index.js:1875-1878`、`index.js:4020-4023` 必然返回 500。

> 这是本分支**未解决**的一项。落地方案需要产品决策（三选一）：
> 1. 静态解析 `tycpv.cmd` 内的 node 二段式调用，绕过 `cmd.exe` 直接 `node.exe + app/src/cli/index.js`（我已在 PR #3 里实现并真跑通过导出，308157 字节产物）；
> 2. 向上游 `@zhrdc/tycpv-agent-cli` 要求发布原生 exe；
> 3. 明确 Windows 不支持导出，在 UI 上把该功能置灰并说明。
>
> 我未在本分支擅自实现方案 1（会改变安全语义，属产品决策），仅记录。

---

### C. Python 解释器解析（venv / DSH runtime / `py -3`）—— ✅ 通过

实测 `diagnosePythonEnvironmentAsync()`：

```
ok=true  executable=~/.dsh/workbench-venv/Scripts/python.exe  python 3.12.14 / openpyxl 3.1.5  source=workbench-venv
```

- ① venv 优先命中 `Scripts\python.exe` ✅
- ② `DSH_WORKBENCH_PYTHON` 覆盖生效（source 变为 `DSH_WORKBENCH_PYTHON`，路径正确）✅
- ③ DSH runtime 布局：`dependencies\python\python.exe` 存在、`Scripts\python.exe` 不存在；`python-environment.js:35` 的 win 分支两路都覆盖 ✅
- ④ **WindowsApps Store stub 不会被误判就绪** ✅：把 `C:\...\WindowsApps\python.exe` 作首候选 → `probe-failed`（`probe exited 9009`），正确判为不可用
- ⚠️ **`py -3` 回退无法覆盖**：本机无 `py` 启动器（`ENOENT`）。代码 `scanner.js:109` `if (process.platform === 'win32') cands.push({ cmd: 'py', pre: ['-3'] });` 存在且顺序正确，但**未实机验证**

**与文档的差异（记录，未放水）**：`scanner-python.test.cjs:63` 有 1 条失败，断言用 `/dsh-primary-runtime\/dependencies\/python\/bin\/python3$/` 匹配，实际值为 `\isolated\home\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\bin\python3` —— **Windows 反斜杠导致正则不匹配**，属测试正则可移植性问题（实现返回的是正确的 Windows 路径）。该失败在 main 上同样存在。

---

### D. `explorer.exe` 不传 windowsHide —— ❌→✅（已修复）

**防隐藏设计有效** ✅（枚举 `CabinetWClass` + `IsWindowVisible` 实测）：

| 调用方式 | 窗口标题 | 可见性 |
|---|---|---|
| 传 `windowsHide: true` | `deepseek-accept-window-hidden - 文件资源管理器` | **VISIBLE=False**（复现了 `opener.js:9-16` 注释所述坑） |
| `openShell(target, false)` | `deepseek-accept-window - 文件资源管理器` | **VISIBLE=True** ✅ |

**但存在假成功** ❌：`openShell('C:\__not_exist_...')` 返回 `{ok:true}` —— explorer.exe 对不存在路径以退出码 1 退出且不发 error 事件，`launchShell` 不校验目标存在性。文档第 4 节 D 项明确要求「不存在路径返回 `{ok:false,error:...ENOENT}` 而非假报成功」。

**修复**（`opener.js`）：`openShell` 前置 `existsSync` 校验，空路径返回 `{ok:false,error:'路径为空'}`，不存在返回 `{ok:false,error:'ENOENT: 路径不存在：<path>'}`。

**修复后实测**：

```
不存在路径 → {"ok":false,"error":"ENOENT: 路径不存在：C:\\__no_such_dir_acceptance_1796283810042"}
空串       → {"ok":false,"error":"路径为空"}
存在路径   → {"ok":true}
```

结论：**D 项通过**。

---

### E. 默认目录与盘符根 mkdir —— ✅ 逻辑正确，⚠️ 仅 C 盘场景未覆盖

- `store.js:36` 盘符根归一实测：`D:` / `D:\` / `D:/` / `D:\\` → 全部正确归一为 `D:\`（不会被削成 `D:`）✅
- 本机有 `D:\` → `DEFAULT_DIR` / `DEFAULT_PROJECTS_DIR` 正常解析 ✅
- ⚠️ **无 D 盘（仅 C 盘）场景无法在本机复现**，文档要求的「给出可操作引导而非静默失败」**未验证**。请 macOS 侧或用一台无 D 盘的机器补验。

---

### F. 浏览器 profile 透传与预检 —— ✅ 通过

实测（`_wbtmp/acc-F.mjs`）：

| 场景 | 结果 |
|---|---|
| profile 为空（自动选择） | ✅ `{}`，放行 |
| 不存在的 profile | ✅ **339 ms 干净拒绝**：`浏览器标识「no-such-profile-xyz」（contextId no-such-profile-xyz）对应的浏览器未连接或不存在，已停止（不会改用默认浏览器）。` |

`--profile` 注入位置（用假 opencli 回显 argv 验证）：

```
无 profile      → browser|dsh-report|get|url
有 profile      → --profile|edge-main|browser|dsh-report|get|url     ← 在 browser 子命令之前 ✅
非 browser 命令 → doctor                                              ← 不注入 ✅
```

预检耗时 339 ms < 1 s，满足文档「快速干净拒绝」要求，且**明确拒绝降级到默认浏览器**（无「静默降级」问题）。

⚠️ 未覆盖：文档第 5 节第 3 项「真实写回一条报告节点，确认落在所选 profile 上」需真实登录态 + 运行中的浏览器，验收时浏览器未开启、GUI 需登录，**未能实机执行**。

---

### G. tycpv 授权态拆分（installed vs authenticated）—— ❌→✅（已修复）

**交接分支原状：❌ 阻断（假就绪）**

```
diagnoseEnvironment().tycpv = {ok:true, installed:true, authenticated:true, binPath:...tycpv.CMD}
```

面板显示「就绪」，但同一可执行体 `assertSafeTycpv()` 抛错，导出必失败 —— 这正是文档第 7 节定义的「**假就绪**」阻断。根因：`environment-diagnostics.js:68-84` 只判 `installed && authenticated`，没有实测可执行性。

**修复**：新增 `runnable` / `runError` 字段，用 `assertSafeTycpv()` 实测能否执行；`ok = installed && authenticated && runnable`；`reason` 增加 `tycpv 无法安全执行`；`guidance` 拼出真实原因与出路。

**修复后实测**：

```
tycpv = {
  ok: false,
  installed: true,
  authenticated: true,
  runnable: false,
  binPath: "%LOCALAPPDATA%\\Programs\\tycpv\\tycpv.CMD",
  reason: "tycpv 无法安全执行（详见 guidance）",
  guidance: "出于参数注入安全限制，暂不支持执行 Windows .cmd/.bat 版 tycpv；请使用可信的
             原生可执行文件。导出与「生成新版本」都用不了，但登录本身仍可用。请让 DeepSeek
             用模型排查该路径，或改装原生 exe 版 tycpv 并设置 TYCPV_BIN。"
}
summary.missing = ["OpenCLI", "tycpv"]
```

三态区分实测：未装（无 binPath）/ 已装未授权（`authenticated:false`）/ 已装授权但不可执行（`runnable:false`，本次新增）—— **不再谎报就绪**。

---

### H. 环境一键修复精准化（全依赖复检）—— ✅ 通过

- `fix-environment.js:35` `SCAN_MODULES = ['docx','openpyxl','xlrd','fitz']`；`:138-147` venv 已存在时**必须「后处理 ok」且「扫描整组 ok」才短路返回**，否则打日志「后处理依赖已就绪，但扫描/文档解析还缺：X，继续补齐…」并继续 pip。
- `:177-188` 装完复验，缺项返回 `reason:'scan-modules-missing'` + `missingScanModules`，**不假成功**。

实测（`_wbtmp/acc-HE.mjs`）：对 DSH runtime 的 Python（缺 xlrd/fitz）整组探测 → `{docx:true, openpyxl:true, xlrd:false, fitz:false}` → `missing=['xlrd','fitz']`，如实报告 ✅。

⚠️ 本机 venv 已齐全（四项全 true），**「缺模块 → 补齐」的端到端路径未能实机复现**（仅验证了分流逻辑走的是补齐分支而非短路分支）。

---

## 4. 真实宿主验收（第 5 节 1–6）

| # | 项目 | 结果 | 说明 |
|---|---|---|---|
| 1 | 环境自检四栏无假就绪 | ✅ | 模块级实测：python ✅ / opencli ⚠️（扩展未连，因浏览器未开，属真实状态）/ tycpv ✅（修复后正确报红）/ scanner ✅ |
| 2 | 一键修复准确报缺 | ✅ | 「缺 xlrd/fitz」如实报告（H 项） |
| 3 | 浏览器通道落在所选 profile | ⚠️ **未验证** | 需真实登录态 + 运行中的浏览器；验收时浏览器进程数 0，GUI 401 |
| 4 | bogus profile 快速干净拒绝 | ✅ | 339 ms 拒绝（F 项） |
| 5 | 打开文件夹窗口可见 | ✅ | 枚举确认 `VISIBLE=True`（D 项） |
| 6 | tycpv 三态正确 + 登录可用 | ✅ | 三态正确；登录路径保留 `ComSpec /c` 兼容 |

---

## 5. 本次验收的改动（分支 `fix/windows-acceptance-blockers` @ `f121e6d`）

| 文件 | 改动 |
|---|---|
| `opencli-discovery.js` | npm 7+ shim 放行（A 项），保持安全校验不放宽 |
| `environment-diagnostics.js` | tycpv 增加 `runnable`/`runError`，消除假就绪（G 项） |
| `opener.js` | `openShell` 前置存在性校验，消除假成功（D 项） |
| `scripts/check.mjs` | `pathToFileURL` 修复 Windows ESM 导入 |
| `report-browser-profile.test.js` | 夹具由 POSIX shell 改为 Windows npm 布局 `.cmd` |
| `fix-environment.test.js` | HOME 隔离补 `USERPROFILE`（Windows `os.homedir()` 不读 `HOME`） |

6 files changed, +137 / −53。**未改动 `client.js` 与 `data-tools.js`**（已用 `git diff --name-only HEAD -- client.js data-tools.js` 确认输出为空）。

### 关于 `fix-environment.test.js` 的隔离修复（重要）

原 `isolateHome()` 只改 `process.env.HOME`，但 Windows 上 `os.homedir()` 读的是 **`USERPROFILE`**：

```
HOME          = undefined
USERPROFILE   = C:\Users\<user>
os.homedir()  = C:\Users\<user>     ← 读 USERPROFILE，不读 HOME
```

后果：`VENV_DIR()` 仍指向真实 `~/.dsh/workbench-venv`，一旦本机真有可用 venv，`fixPython` 直接走「已就绪」短路，用例再也测不到 `python-unavailable`。修复后三条用例全部转绿（`3/3 pass`）。

> 该用例在 main 上时而过时不过（CI 无 venv 时通过，本机有 venv 时失败），属**既有的 flaky 用例**，非本分支回归。

---

## 6. 文档未覆盖的 Windows 差异（追加）

1. **文档第 2 节路由数笔误**：期望 174 条，实际 172 条（main 基线也是 172）。
2. **文档第 1 节「领先 main 9 个提交」**：实际为 **10 个**提交。
3. **文档第 2 节期望「278/278 全过」不现实**：74 项与平台限制相关（EPERM symlink 9、POSIX 权限位断言 8、POSIX shell 夹具），Windows 上无法全绿。
4. **`scripts/check.mjs` 在 Windows 上从未跑通**（`ERR_UNSUPPORTED_ESM_URL_SCHEME`），文档把它当基线入口但未提示该问题。
5. **`py -3` 回退**：本机无 `py` 启动器，文档 C 项要求的这条分支无法验证。
6. **仅 C 盘场景**：本机有 D 盘，E 项要求的「无 D 盘引导」无法验证。
7. **`tycpv` 官方安装包不提供原生 exe**：文档 B 项假设「若有原生 `.exe`」，实际 Windows 版只有 `.cmd` —— 这条假设不成立，安全门文案需重新设计。

---

## 7. 结论

### 可否合并 main？

**❌ 暂不可合并。**

理由（按文档第 7 节发布门槛）：

- **A / D / G 三项阻断已修复并在 Windows 实机复验通过**（npm 7+ shim、explorer 假成功、tycpv 假就绪）；
- **B 项（tycpv 导出）仍未解决且属阻断**：Windows 上明细表/申报表导出与报告「生成新版本」100% 抛 500，而官方安装包无原生 exe，报错文案给的出路不存在。这需要产品决策（静态解析 `.cmd` / 要求上游出 exe / 明确置灰），**不宜由验收侧单方面变更安全语义**；
- 文档要求的 278/278 全过在 Windows 不可达（74 项平台限制），需先修正基线期望；
- 第 5 节第 3、4 项（真实浏览器 profile 写回）与 C 项 `py -3`、E 项仅 C 盘场景**未覆盖**。

### 可否发布 npm 1.0.9 / 插件市场？

**❌ 不可发布。**

除上述 B 项与未覆盖项外，发布前还需确认：

1. **B 项方案定稿**并复验（当前 Windows 用户装完插件，导出功能必挂）；
2. `resources/toolbox/` 随包脚本的**再分发授权**是否允许（PR #3 遗留问题，未解决）；
3. 把 `node --test` 的 Windows 基线从「278 全过」改为「74 项已知平台限制」白名单，否则每次 Windows CI 都是红的；
4. 补验 C 项 `py -3`、E 项仅 C 盘、第 5 节浏览器 profile 三项。

### 建议的放行路径

1. 先合本次 `fix/windows-acceptance-blockers`（A/D/G + 自检可移植性，均已在 Windows 复验，无新增失败）；
2. B 项单独决策后实现并复验；
3. 补齐未覆盖的四项；
4. 更新 `WINDOWS-ACCEPTANCE.md` 的基线期望（172 条路由、Windows 失败白名单）。

---

## 附：验收证据文件

| 文件 | 内容 |
|---|---|
| `_wbtmp/test-main.log` | main 基线全量测试（258/164/74/20） |
| `_wbtmp/test-accept.log` | 交接分支原状全量测试（278/180/77/21） |
| `_wbtmp/test-final2.log` | 验收修复后全量测试（279/184/74/21） |
| `_wbtmp/acc-shim-fix.mjs` | A 项：6 种 shim 夹具 |
| `_wbtmp/acc-B.mjs` | B 项：tycpv 授权/导出策略 |
| `_wbtmp/acc-HE.mjs` | H/E 项：全依赖复检 + 盘符根 |
| `_wbtmp/acc-F.mjs` | F 项：profile 透传与预检 |
| `_wbtmp/acc-diag-final.mjs` | 环境自检最终快照 |
| `_wbtmp/enum-windows.ps1` | D 项：窗口可见性枚举 |
