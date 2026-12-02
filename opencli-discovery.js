// Locate OpenCLI without invoking a shell or installing software.
import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';

export function resolveOpencliBin({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  const names = platform === 'win32' ? ['opencli.exe', 'opencli.cmd'] : ['opencli'];
  const dirs = [join(home, '.npm-global', 'bin'), join(home, '.local', 'bin')];
  if (platform === 'win32' && env.APPDATA) dirs.push(join(env.APPDATA, 'npm'));
  if (platform !== 'win32') dirs.push('/opt/homebrew/bin', '/usr/local/bin');
  dirs.push(...String(env.PATH || env.Path || '').split(platform === 'win32' ? ';' : delimiter).filter(Boolean));
  for (const dir of dirs) for (const name of names) {
    const p = join(dir, name);
    try {
      if (!statSync(p).isFile()) continue;
      accessSync(p, platform === 'win32' ? constants.F_OK : constants.X_OK);
      return p;
    } catch { /* next candidate */ }
  }
  return null;
}

export function resolveOpencliRoot({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  if (env.DSH_OPENCLI_ROOT) return env.DSH_OPENCLI_ROOT;
  const roots = [join(home, '.npm-global', 'lib', 'node_modules', '@jackwener', 'opencli')];
  if (env.APPDATA) roots.push(join(env.APPDATA, 'npm', 'node_modules', '@jackwener', 'opencli'));
  if (env.npm_config_prefix) {
    const prefix = env.npm_config_prefix;
    roots.push(join(prefix, 'node_modules', '@jackwener', 'opencli'), join(prefix, 'lib', 'node_modules', '@jackwener', 'opencli'));
  }
  const bin = resolveOpencliBin({ env, platform, home });
  if (bin) {
    let resolved = bin;
    try { resolved = realpathSync(bin); } catch { /* retain path */ }
    let dir = dirname(resolved);
    for (let i = 0; i < 6; i++) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        if (pkg.name === '@jackwener/opencli') { roots.push(dir); break; }
      } catch { /* keep walking */ }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    roots.push(join(dirname(bin), 'node_modules', '@jackwener', 'opencli'), join(dirname(bin), '..', 'lib', 'node_modules', '@jackwener', 'opencli'));
    // pnpm 全局布局：<prefix>/global/<vN>/<hash>/node_modules/@jackwener/opencli
    // 这里的目录名是内容哈希，无法拼出固定路径，只能扫。
    roots.push(...scanPnpmGlobal(dirname(bin), env));
  }
  roots.push('/usr/local/lib/node_modules/@jackwener/opencli', '/opt/homebrew/lib/node_modules/@jackwener/opencli');
  return roots.find(p => existsSync(join(p, 'package.json'))) || null;
}

// 扫 pnpm 的 global store 目录，返回所有 @jackwener/opencli 包根。失败一律返回空数组。
function scanPnpmGlobal(startDir, env) {
  const out = [];
  const prefixes = [join(startDir, '..')];
  if (env.PNPM_HOME) prefixes.push(env.PNPM_HOME, join(env.PNPM_HOME, '..'));
  for (const prefix of prefixes) {
    for (const versionDir of ['v11', 'v10', 'v3']) {
      const root = join(prefix, 'global', versionDir);
      let hashes = [];
      try { hashes = readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); }
      catch { continue; }
      for (const hash of hashes) {
        const p = join(root, hash, 'node_modules', '@jackwener', 'opencli');
        if (existsSync(join(p, 'package.json'))) out.push(p);
      }
    }
  }
  return out;
}

// Windows .cmd is a shell script: never interpolate arbitrary page JS into cmd.exe.
// Instead execute the package's declared JS entry directly with the current Node.
//
// 判定原则：**永远不执行这个 .cmd**，只是从它的文本里读出「它到底会跑哪个 JS 入口」，
// 然后自己用 process.execPath 去跑那个入口。因此真正的安全条件不是 shim 的写法，
// 而是「入口必须能反查到一个真实的 @jackwener/opencli 包，且入口就在这个包的目录里」。
// 早先的实现只认 npm 生成的经典形态（必须含 `@echo off` 且 `%~dp0\node_modules\...` 恰好出现两次），
// 于是 pnpm 全局安装（`@SETLOCAL` + `%~dp0\..\global\v11\<hash>\node_modules\...`）
// 和 npm 7+ 形态（`%dp0%`）一律被误判为 UNSAFE，用户看到的是「连不上浏览器扩展」。
export function opencliInvocation(bin, args, options = {}) {
  if ((options.platform || process.platform) !== 'win32' || !/\.(cmd|bat)$/i.test(bin)) return { exe: bin, args };
  const unsafe = () => new Error('OPENCLI_UNSAFE_CMD: 无法可靠确定同一 npm 包入口');
  try {
    if (!isAbsolute(bin) || !/(?:^|[\\/])opencli\.cmd$/i.test(bin)) throw unsafe();
    const shim = readFileSync(bin, 'utf8');
    const shimDir = dirname(bin);

    // 从 shim 里收集所有「会被执行的 JS 入口」。两种前缀都要认：
    //   %~dp0  —— npm / pnpm 生成的 shim
    //   %dp0%  —— npm 7+ 的写法
    const targets = [];
    const re = /"((?:%~dp0|%dp0%)[\\/][^"\r\n]+?\.(?:c?js|mjs))"/gi;
    for (const m of shim.matchAll(re)) targets.push(m[1]);
    if (!targets.length) throw unsafe();
    // 所有分支必须指向同一个文件（shim 里通常 node.exe 分支和 node 分支各出现一次）
    const normalized = targets.map(t => resolve(shimDir, t.replace(/^%~dp0[\\/]|^%dp0%[\\/]/i, '').replace(/[\\/]/g, sep)));
    const uniq = [...new Set(normalized.map(p => p.toLowerCase()))];
    if (uniq.length !== 1) throw unsafe();

    const file = realpathSync(normalized[0]);
    if (!statSync(file).isFile() || !/\.(?:c?js|mjs)$/i.test(file)) throw unsafe();

    // 反查包根：从入口向上最多 8 层找 package.json，且 name 必须是 @jackwener/opencli。
    let dir = dirname(file);
    let pkgRoot = null;
    let pkg = null;
    for (let i = 0; i < 8; i++) {
      try {
        const parsed = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        if (parsed && parsed.name === '@jackwener/opencli') { pkgRoot = dir; pkg = parsed; break; }
      } catch { /* keep walking */ }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (!pkgRoot || !pkg) throw unsafe();

    // 入口必须落在包目录里，且与 package.json 的 bin 声明一致（防止入口被替换成包外的任意脚本）。
    const rel = relative(pkgRoot, file);
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw unsafe();
    const declared = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.opencli;
    if (typeof declared !== 'string') throw unsafe();
    if (isAbsolute(declared) || win32.isAbsolute(declared)) throw unsafe();
    try {
      const want = realpathSync(resolve(pkgRoot, declared.replace(/[\\/]/g, sep)));
      if (want !== file) throw unsafe();
    } catch { throw unsafe(); }
    return { exe: process.execPath, args: [file, ...args] };
  } catch { throw unsafe(); }
}
