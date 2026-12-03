# Windows 交接说明（给开发 agent 的唯一入口）

> 本文件是 Windows 侧的交接总入口。所有结论都能在仓库内追溯，不含本机绝对路径、账号、项目数据或凭据。
> 配套文档：`WINDOWS-ACCEPTANCE.md`（验收标准）、`WINDOWS-ACCEPTANCE-RECEIPT.md`（本次验收回执全文）。

---

## 0. 一句话现状

Windows 侧有两个互相独立的 PR 都从 `main`（`e0d1df9`）分出，**都能单独合，但同时合会冲突**。验收发现 3 项阻断已修复，**1 项阻断（tycpv 导出）未解决且需要产品决策**。

| PR | 分支 | 基线 | 提交 | 规模 | 结论 |
|---|---|---|---|---|---|
| **#3** | `fix/windows-runtime-and-data-tools` | `main` | 7 | 50 文件 +15384/−114 | 运行环境与数据工具开箱可用性 |
| **#4** | `fix/windows-acceptance-blockers` | `fix/environment-and-browser-detection` | 3 | 7 文件 +513/−53 | 验收发现的阻断修复 + 回执 |

**两个 PR 都改的 3 个文件（合并冲突点）：**
`opencli-discovery.js`、`environment-diagnostics.js`、`scripts/check.mjs`

**建议合并顺序：先 #3（到 main）→ 再把 `fix/environment-and-browser-detection` 变基到新 main → 最后 #4。** 或者由开发侧统一做一次三方合并，我这边不擅自 rebase 别人的分支。

---

## 1. 问题清单（按严重度）

### 🔴 P1 · tycpv 导出在 Windows 上 100% 失败（**未解决，阻断发布**）

**现象**：点「明细表/申报表导出」或「报告导出 → 生成新版本」，一律 500：
> 出于参数注入安全限制，暂不支持执行 Windows `.cmd/.bat` 版 tycpv；请使用可信的原生可执行文件

**根因两层**：
1. `cli-auth.js:60-64` `assertSafeTycpv()` 对 `/\.(cmd|bat)$/i` 直接 throw。
2. **更关键**：tycpv 官方 Windows 包**根本不提供原生 exe**（目录内只有 `node.exe`、`unins000.exe` 与若干 shim），所以报错文案给的出路对用户不存在。

**已验证**：`.exe` 放行 ✅、`.cmd`/`.bat` 拒绝（预期）、登录路径本来就有 batch 兼容（`cli-auth.js:141-143`），只有导出/生成新版本走的是会 throw 的那条。

**三个候选方案（需产品决策，验收侧不擅自改安全语义）**：

| 方案 | 做法 | 代价 |
|---|---|---|
| **①（推荐）** | 静态解析 `.cmd` 内容 → 直接 `node.exe <app/src/cli/index.js>`，不经 `cmd.exe` | 约 150 行；PR #3 已实现并**真跑通导出**（308157 字节产物） |
| ② | 要求上游发原生 exe | 不可控，用户当下仍无法用 |
| ③ | 明确 Windows 不支持导出，UI 置灰 | 数据工具仍可用，但导出能力在 Windows 上缺失 |

**注意**：方案 ① 已在 PR #3 落地。若决定走别的路线，**PR #3 的 `cli-auth.js` / `index.js` 改动需要同步调整**，否则两处口径会打架。

---

### 🟠 P2 · opencli shim 在 npm 7+ 上 100% 被拒（**已修，PR #4**）

**现象**：新机 `npm i -g @jackwener/opencli` 后，浏览器通道全部报 `OPENCLI_UNSAFE_CMD: 无法可靠确定同一 npm 包入口`，用户看到的是「连不上浏览器扩展」。

**根因**：`opencli-discovery.js:61` 要求 `^@echo off$`（无 `@`），`:62` 正则硬编码 `%~dp0\node_modules\...` 且要求入口恰好出现 **2** 次。npm 7+ 的 cmd-shim 是 `@ECHO off` + `%dp0%`（无 `~`）+ 只出现 **1** 次。

**修复**：放宽头部匹配；入口从两种 dp0 形式收集后要求唯一；包根从 `@jackwener/opencli` 两段反推（兼容 pnpm 的 `<prefix>/global/v11/<hash>/node_modules/`）；**入口仍与 `package.json` 的 `bin.opencli` 严格比对**（安全护栏未放宽）。

**6 种夹具实测**：npm6 ✅ / **npm7 ✅（修前 ❌）** / 入口逃逸 ❌ / 双入口 ❌ / 非 npm 布局 ❌ / 真实 shim ✅

---

### 🟠 P3 · tycpv 授权态「假就绪」（**已修，PR #4**）

**现象**：设置页显示 tycpv「就绪」，但导出必挂——正是验收文档 §7 定义的阻断。

**根因**：`environment-diagnostics.js` 只判 `installed && authenticated`，没判「能不能真的执行」。

**修复**：新增 `runnable` 实测（复用 `assertSafeTycpv`），`ok = installed && authenticated && runnable`，并在 guidance 里写明「导出用不了但登录仍可用」。修后正确报红。

---

### 🟡 P4 · `openShell()` 假成功（**已修，PR #4**）

**现象**：点「打开目录」，不存在/手输错的路径也返回 `{ok:true}`，用户毫无反应也没提示。

**修复**：`opener.js` 加 `existsSync` 前置校验，返回 `{ok:false, error:'ENOENT: 路径不存在：…'}`。

**顺带确认**：`explorer.exe` **不能**传 `windowsHide:true`（会把窗口藏起来），现有实现已正确不传，实测 `IsWindowVisible=True`。

---

### 🟡 P5 · `scripts/check.mjs` 在 Windows 上从未跑通（**已修，PR #4**）

**现象**：`exit 1`，`ERR_UNSUPPORTED_ESM_URL_SCHEME ... Received protocol 'c:'`。

**根因**：`import(join(ROOT, 'index.js'))` —— Windows 绝对路径必须转 `file://` URL。

**修复**：`import(pathToFileURL(join(ROOT,'index.js')).href)`。修后 6/6 全绿。

---

### 🟡 P6 · `fix-environment.test.js` 的 HOME 隔离在 Windows 失效（**已修夹具，PR #4**）

`isolateHome()` 只改 `HOME`，但 Windows 的 `os.homedir()` 读 **`USERPROFILE`** → 用例仍指向真实 venv，靠「本机恰好没 venv」才偶然通过。已改为同时改 `USERPROFILE`/`HOMEDRIVE`/`HOMEPATH`，修后 3/3 转绿。

---

### 🟢 P7 · 文档与实测的三处偏差（**建议改文档**）

1. 第 2 节期望路由 **174** 条，实际 **172**（`main` 也是 172）
2. 第 1 节「领先 main **9** 个提交」，实测 **12** 个
3. 第 3 节期望「278/278 全过」，Windows 上**不可达**（74 项平台限制），建议改成「已知失败白名单 + 新增失败必须为 0」

---

## 2. 测试基线（重要：请按这个口径验收）

| 版本 | tests | pass | fail | skipped |
|---|---|---|---|---|
| `main` 基线 | 258 | 164 | 74 | 20 |
| `fix/environment-and-browser-detection` 原状 | 278 | 180 | **77** | 21 |
| PR #4 修复后 | 279 | **184** | **74** | 21 |

**按用例名逐条去重对比：相对 `main` 新增失败 0、消失 1。**

74 项失败全部是 `main` 同批的 Windows 平台限制，**不是分支回归**：
- `EPERM: operation not permitted, symlink`（9 项，Windows 无符号链接权限）
- `archive directory must be private and owned by current user`（8 项，POSIX 权限位断言）
- POSIX shell 夹具（`#!/bin/sh` 无解释器、`chmodSync` 无效）
- 1 项 `EBUSY ... skills\asset-link-restore\scripts` —— **并发清理竞态，单独跑该文件 4/4 全过**

> 建议把这 74 项固化成「Windows 已知失败白名单」，验收门槛随之改为「白名单外新增失败 = 0」。

---

## 3. 本次未能覆盖的场景（请勿当作已通过）

| 未覆盖项 | 原因 |
|---|---|
| B 项 tycpv 导出 | 方案未决策（P1） |
| `py -3` 分支 | 本机无 `py` 启动器 |
| 「仅 C 盘」的默认目录引导 | 本机有 D 盘 |
| 真实浏览器 profile 写回链路 | 验收时浏览器进程数 0，且 GUI 返回 401（按 `verification.md` 未绕过鉴权） |
| H 项端到端补装 | 本机 venv 依赖已齐全，只验证了「缺模块如实报告」 |

---

## 4. 发布前还差什么

1. **P1 tycpv 决策**（阻断）
2. `resources/toolbox/` 的再分发授权确认（随包脚本来自外部工具箱，需明确 license）
3. 测试基线改成 Windows 已知失败白名单
4. 补验上面「未覆盖」五项

**结论：❌ 暂不可合并 `main`（#4 需与 #3 一起排期）、❌ 不可发布 npm 1.0.9 / 插件市场。**

---

## 5. 复现与取证材料

| 材料 | 位置 |
|---|---|
| 验收回执全文（376 行） | `WINDOWS-ACCEPTANCE-RECEIPT.md` |
| 验收标准 | `WINDOWS-ACCEPTANCE.md` |
| PR #3（运行环境 + 数据工具） | `fix/windows-runtime-and-data-tools` |
| PR #4（本轮阻断修复） | `fix/windows-acceptance-blockers` |

自查命令（Windows，Node ≥ 20）：

```powershell
node --check index.js
node --check client.js
node scripts/check.mjs
node --test *.test.js
```

> 注：`node --test` 需在仓库根目录跑；用 `2>&1 | Out-File log.txt` 留档后再统计，不要只看退出码。

---

## 6. 交接约束（沿用）

- 不改 `client.js` / `data-tools.js`（macOS 侧有未提交 WIP，本分支这两个文件是 `main` 基线）
- 验收结论与改动另建分支提交，不直接改交接分支
- 「假就绪 / 静默降级 / 跨账号串浏览器 / 窗口不可见」任一复现即阻断，先修再复验
- diff 不得含 token / cookie / 授权链接 / 真实项目与人名 / 本机绝对路径
