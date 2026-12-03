// Locate OpenCLI without invoking a shell or installing software.
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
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
  }
  roots.push('/usr/local/lib/node_modules/@jackwener/opencli', '/opt/homebrew/lib/node_modules/@jackwener/opencli');
  return roots.find(p => existsSync(join(p, 'package.json'))) || null;
}

// Windows .cmd is a shell script: never interpolate arbitrary page JS into cmd.exe.
// Instead execute the package's declared JS entry directly with the current Node.
//
// 兼容两种真实存在的 npm shim 形态（node_modules/.bin 与全局安装都可能是其中任一种）：
//   1. npm 6 及更早 / 手工改写版：`@echo off` + 两处 `"%~dp0\node_modules\@jackwener\opencli\..."`；
//   2. npm 7+（cmd-shim 3.x 起）：`@ECHO off` + `GOTO start` + `:find_dp0` + `SET dp0=%~dp0`，
//      入口只写一次且用 `%dp0%` 而不是 `%~dp0`。
// 判断依据不是字面量，而是「shim 里出现的那个相对入口」能否解析回同一个包：
// 取所有 `%~dp0/...` 与 `%dp0%/...` 形式的 JS 入口，去重后必须恰好剩一个，
// 再 realpath 校验它落在 name === '@jackwener/opencli' 的包根内。
export function opencliInvocation(bin, args, options = {}) {
  if ((options.platform || process.platform) !== 'win32' || !/\.(cmd|bat)$/i.test(bin)) return { exe: bin, args };
  const unsafe = () => new Error('OPENCLI_UNSAFE_CMD: 无法可靠确定同一 npm 包入口');
  try {
    if (!isAbsolute(bin) || !/(?:^|[\\/])opencli\.cmd$/i.test(bin)) throw unsafe();
    const shim = readFileSync(bin, 'utf8');
    // 必须确实是 cmd 脚本，避免把任意文本文件当 shim。
    if (!/^@+echo\s+off\s*$/im.test(shim) && !/GOTO\s+start/i.test(shim)) throw unsafe();
    // 收集 shim 里所有指向相对入口的 JS 路径。
    // 两种真实写法：`%~dp0`（npm 6 / 手工 shim，注意它没有结尾的 %）与 `%dp0%`（npm 7+）。
    const DP0 = /^%(?:~dp0|dp0%)/i;
    const entries = [...shim.matchAll(/"((?:%~dp0|%dp0%)[\\/][^"\r\n]+?\.(?:c?js|mjs))"/gi)].map(m => m[1]);
    const uniq = [...new Set(entries.map(e => e.replace(DP0, '').replace(/[\\/]+/g, '\\').toLowerCase()))];
    if (uniq.length !== 1) throw unsafe();
    const relEntry = entries[0].replace(DP0, '').replace(/^[\\/]+/, '');
    // 包根：从 shim 里那个相对入口反推，找 `…\node_modules\@jackwener\opencli` 这一段。
    // 不能靠「从 shim 所在目录往上走」——npm 全局布局是 <prefix>\opencli.cmd +
    // <prefix>\node_modules\@jackwener\opencli，pnpm 更是 <prefix>\bin + …\global\v11\<hash>\…，
    // 两者都不是上级目录直连包根。
    const startDir = dirname(bin);
    const segs = relEntry.split(/[\\/]+/).filter(Boolean);
    let at = -1;
    for (let i = 0; i + 1 < segs.length; i++) {
      if (segs[i].toLowerCase() === '@jackwener' && segs[i + 1].toLowerCase() === 'opencli') { at = i; break; }
    }
    if (at < 0) throw unsafe();
    const root = resolve(startDir, ...segs.slice(0, at + 2));
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const declared = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.opencli;
    if (pkg.name !== '@jackwener/opencli' || typeof declared !== 'string' || isAbsolute(declared) || win32.isAbsolute(declared)) throw unsafe();
    const declaredFile = realpathSync(resolve(root, declared.replace(/\\/g, sep)));
    // shim 指向的入口必须**就是**包里声明的那一个入口（防 shim 被改指向包内别的文件）。
    const shimFile = realpathSync(resolve(startDir, relEntry.replace(/\\/g, sep)));
    if (shimFile !== declaredFile) throw unsafe();
    const rel = relative(realpathSync(root), shimFile);
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw unsafe();
    if (!/\.(?:c?js|mjs)$/i.test(shimFile) || !statSync(shimFile).isFile()) throw unsafe();
    if (!/\.(?:c?js|mjs)$/i.test(declaredFile) || !statSync(declaredFile).isFile()) throw unsafe();
    return { exe: process.execPath, args: [declaredFile, ...args] };
  } catch { throw unsafe(); }
}
