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
export function opencliInvocation(bin, args, options = {}) {
  if ((options.platform || process.platform) !== 'win32' || !/\.(cmd|bat)$/i.test(bin)) return { exe: bin, args };
  const unsafe = () => new Error('OPENCLI_UNSAFE_CMD: 无法可靠确定同一 npm 包入口');
  try {
    // Only accept the npm-generated shim whose two branches name the same
    // package entry. Never resolve an unrelated global root or run the shim.
    if (!isAbsolute(bin) || !/(?:^|[\\/])opencli\.cmd$/i.test(bin)) throw unsafe();
    const shim = readFileSync(bin, 'utf8');
    if (!/^@echo off\s*$/im.test(shim)) throw unsafe();
    const targets = [...shim.matchAll(/"%~dp0\\(node_modules\\@jackwener\\opencli\\[^"\r\n]+\.(?:c?js|mjs))"\s+%\*/gi)].map(m => m[1]);
    if (targets.length !== 2 || targets[0].toLowerCase() !== targets[1].toLowerCase()) throw unsafe();
    const root = realpathSync(join(dirname(bin), 'node_modules', '@jackwener', 'opencli'));
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const entry = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.opencli;
    if (pkg.name !== '@jackwener/opencli' || typeof entry !== 'string' || isAbsolute(entry) || win32.isAbsolute(entry)) throw unsafe();
    const file = realpathSync(resolve(root, entry.replace(/\\/g, sep)));
    const rel = relative(root, file);
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) || !/\.(?:c?js|mjs)$/i.test(file) || !statSync(file).isFile()) throw unsafe();
    const shimFile = realpathSync(resolve(dirname(bin), targets[0].replace(/\\/g, sep)));
    if (file !== shimFile) throw unsafe();
    return { exe: process.execPath, args: [file, ...args] };
  } catch { throw unsafe(); }
}
