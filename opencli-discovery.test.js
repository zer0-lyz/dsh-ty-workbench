import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, symlinkSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveOpencliBin, resolveOpencliRoot, opencliInvocation } from './opencli-discovery.js';
import { bridgeHealth, ensureBound } from './report-browser.js';

function fixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'opencli-test-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
// 下面两个用例依赖 POSIX 权限位（chmod 644/755）和符号链接：Windows 上 chmod 不改变「可执行」语义，
// 且 symlink 需要管理员/开发者模式，故在 win32 上 skip（逻辑本身由其余 win32 用例覆盖）。
const skipPosix = process.platform === 'win32' ? '依赖 POSIX chmod 权限位 / symlink' : false;
test('PATH search requires an executable and reports absence', { skip: skipPosix }, () => fixture(dir => {
  const bin = join(dir, 'opencli');
  writeFileSync(bin, ''); chmodSync(bin, 0o644);
  const options = { env: { PATH: dir }, home: join(dir, 'missing'), platform: 'linux' };
  assert.equal(resolveOpencliBin(options), null);
  chmodSync(bin, 0o755);
  assert.equal(resolveOpencliBin(options), bin);
}));
test('global npm package discovered through PATH symlink', { skip: skipPosix }, () => fixture(dir => {
  const root = join(dir, 'lib', 'node_modules', '@jackwener', 'opencli');
  const bindir = join(dir, 'bin');
  mkdirSync(join(root, 'dist', 'src'), { recursive: true }); mkdirSync(bindir);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@jackwener/opencli' }));
  const target = join(root, 'dist', 'src', 'cli.js'); writeFileSync(target, ''); chmodSync(target, 0o755);
  symlinkSync(target, join(bindir, 'opencli'));
  assert.equal(resolveOpencliRoot({ env: { PATH: bindir }, home: join(dir, 'missing'), platform: 'linux' }), realpathSync(root));
}));
test('Windows npm location and explicit root discovery', () => fixture(dir => {
  const binDir = join(dir, 'npm'); const root = join(binDir, 'node_modules', '@jackwener', 'opencli');
  mkdirSync(root, { recursive: true }); writeFileSync(join(root, 'package.json'), '{}');
  writeFileSync(join(binDir, 'opencli.cmd'), '');
  const options = { env: { APPDATA: dir, PATH: '' }, home: join(dir, 'missing'), platform: 'win32' };
  assert.equal(resolveOpencliBin(options), join(binDir, 'opencli.cmd'));
  assert.equal(resolveOpencliRoot(options), root);
  assert.equal(resolveOpencliRoot({ ...options, env: { DSH_OPENCLI_ROOT: 'explicit' } }), 'explicit');
}));
function windowsInstall(dir, entry = 'dist/cli.js') {
  const root = join(dir, 'node_modules', '@jackwener', 'opencli');
  mkdirSync(join(root, 'dist'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@jackwener/opencli', bin: { opencli: entry } }));
  writeFileSync(join(root, 'dist', 'cli.js'), '');
  const target = 'node_modules\\@jackwener\\opencli\\dist\\cli.js';
  const shim = join(dir, 'opencli.cmd');
  writeFileSync(shim, `@ECHO off\r\nIF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" "%~dp0\\${target}" %*\r\n) ELSE (\r\n  node "%~dp0\\${target}" %*\r\n)\r\n`);
  return { root, shim };
}

test('Windows invocation binds to the discovered shim, not another npm version', () => fixture(dir => {
  const a = windowsInstall(join(dir, 'a')); const b = windowsInstall(join(dir, 'b'));
  const args = ['eval', '" & echo injected'];
  const options = { platform: 'win32', env: { DSH_OPENCLI_ROOT: a.root, PATH: join(dir, 'a'), APPDATA: dir }, home: dir };
  assert.deepEqual(opencliInvocation(b.shim, args, options), { exe: process.execPath, args: [realpathSync(join(b.root, 'dist', 'cli.js')), ...args] });
}));

test('Windows rejects non-npm, ambiguous and missing shims', () => fixture(dir => {
  const { root, shim } = windowsInstall(dir);
  const options = { platform: 'win32', env: {}, home: dir };
  writeFileSync(join(root, 'dist', 'other.js'), '');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@jackwener/opencli', bin: 'dist/other.js' }));
  assert.throws(() => opencliInvocation(shim, [], options), /OPENCLI_UNSAFE_CMD/);
  writeFileSync(shim, '@echo off\r\nnode somewhere.js %*\r\n');
  assert.throws(() => opencliInvocation(shim, [], options), /OPENCLI_UNSAFE_CMD/);
  assert.throws(() => opencliInvocation('opencli.cmd', [], options), /OPENCLI_UNSAFE_CMD/);
  assert.throws(() => opencliInvocation(join(dir, 'missing.cmd'), [], options), /OPENCLI_UNSAFE_CMD/);
}));

test('Windows rejects entry path traversal and symlink escape', () => fixture(dir => {
  const { root, shim } = windowsInstall(dir);
  const options = { platform: 'win32', env: {}, home: dir };
  const manifest = entry => writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@jackwener/opencli', bin: entry }));
  manifest('../escape.js');
  assert.throws(() => opencliInvocation(shim, [], options), /OPENCLI_UNSAFE_CMD/);
  manifest('C:\\outside.js');
  assert.throws(() => opencliInvocation(shim, [], options), /OPENCLI_UNSAFE_CMD/);
  manifest('dist/cli.js');
  const outside = join(dir, 'outside.js'); writeFileSync(outside, '');
  rmSync(join(root, 'dist', 'cli.js')); symlinkSync(outside, join(root, 'dist', 'cli.js'));
  assert.throws(() => opencliInvocation(shim, [], options), /OPENCLI_UNSAFE_CMD/);
}));
test('normal invocation preserves argv verbatim', () => {
  const args = ['eval', '" & echo injected'];
  assert.deepEqual(opencliInvocation('/tmp/opencli', args), { exe: '/tmp/opencli', args });
});
test('preflight fails closed when command missing', async () => {
  await assert.rejects(ensureBound({ bin: '/nonexistent/opencli-test' }), e => e.message === 'NO_OPENCLI');
});
test('doctor unrecognized output is not a healthy bridge', async () => {
  const health = await bridgeHealth({ bin: process.execPath });
  assert.equal(health.ok, false);
});
