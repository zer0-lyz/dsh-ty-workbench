const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const source = fs.readFileSync(path.join(__dirname, 'scanner.js'), 'utf8');
const section = source.slice(source.indexOf('function findPython()'), source.indexOf('// ------------------------------------------------------------ 项目聚合'));

function harness(platform, env, answer) {
  const calls = [];
  const spawn = (cmd, args) => {
    calls.push({ cmd, args });
    const p = new EventEmitter();
    p.stdout = new EventEmitter();
    p.kill = () => {};
    process.nextTick(() => {
      const result = answer(cmd, args);
      if (result === 'error') p.emit('error', new Error('ENOENT'));
      else { if (result.output) p.stdout.emit('data', Buffer.from(result.output)); p.emit('close', result.code); }
    });
    return p;
  };
  const ctx = { process: { platform, env }, spawn, join: path.join, homedir: () => '/isolated/home', setTimeout, clearTimeout };
  vm.createContext(ctx);
  vm.runInContext(section + '\nthis.resolve = resolvePython; this.candidates = findPython;', ctx);
  return { ...ctx, calls };
}
const ok = { code: 0, output: '3\n' };

test('explicit override and dedicated venv retain precedence', async () => {
  const h = harness('darwin', { DSH_PYTHON: '/custom/python' }, () => ok);
  assert.equal((await h.resolve()).cmd, '/custom/python');
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].cmd, '/custom/python');
  const v = harness('darwin', {}, () => ok);
  assert.match((await v.resolve()).cmd, /workbench-venv\/bin\/python3$/);
});

test('explicit override variables follow python-environment.js precedence', async () => {
  // DSH_WORKBENCH_PYTHON > WORKBENCH_PYTHON > PYTHON > DSH_PYTHON（兼容别名）
  const h = harness('darwin', {
    DSH_WORKBENCH_PYTHON: '/env/dsh-workbench',
    WORKBENCH_PYTHON: '/env/workbench',
    PYTHON: '/env/python',
    DSH_PYTHON: '/env/dsh-legacy',
  }, () => ok);
  assert.equal((await h.resolve()).cmd, '/env/dsh-workbench');

  const h2 = harness('darwin', { WORKBENCH_PYTHON: '/env/workbench', PYTHON: '/env/python', DSH_PYTHON: '/env/dsh-legacy' }, () => ok);
  assert.equal((await h2.resolve()).cmd, '/env/workbench');

  const h3 = harness('darwin', { PYTHON: '/env/python', DSH_PYTHON: '/env/dsh-legacy' }, () => ok);
  assert.equal((await h3.resolve()).cmd, '/env/python');

  const h4 = harness('darwin', { DSH_PYTHON: '/env/dsh-legacy' }, () => ok);
  assert.equal((await h4.resolve()).cmd, '/env/dsh-legacy');
});

test('bundled interpreter is executed and must import format dependencies', async () => {
  const h = harness('darwin', {}, cmd => cmd.includes('workbench-venv') ? 'error' : ok);
  assert.match((await h.resolve()).cmd, /dsh-primary-runtime\/dependencies\/python\/bin\/python3$/);
  assert.match(h.calls[1].args[1], /import docx, openpyxl, xlrd, fitz/);
});

test('DSH_HOME overrides bundled runtime root only when nonempty', async () => {
  for (const [value, root] of [['/custom/dsh', '/custom/dsh'], ['', '/isolated/home/.dsh']]) {
    const h = harness('darwin', { DSH_HOME: value }, cmd => cmd.includes('workbench-venv') ? 'error' : ok);
    assert.equal((await h.resolve()).cmd, path.join(root, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'bin', 'python3'));
  }
});

test('broken or incomplete bundle falls back preserving Windows py -3', async () => {
  for (const failure of ['error', { code: 1, output: '' }, { code: 0, output: '2\n' }]) {
    const h = harness('win32', {}, cmd => cmd === 'py' ? ok : cmd.includes('workbench-venv') ? 'error' : failure);
    const selected = await h.resolve();
    assert.equal(selected.cmd, 'py');
    assert.deepEqual(Array.from(selected.pre), ['-3']);
    assert.equal(h.calls.at(-1).args[0], '-3');
  }
});

test('legacy interpreter stays selected but incomplete dependencies are reported', async () => {
  const h = harness('darwin', { DSH_PYTHON: '/custom/python' }, (cmd, args) => args[1].includes('import docx') ? { code: 1, output: '' } : ok);
  const selected = await h.resolve();
  assert.equal(selected.cmd, '/custom/python');
  assert.equal(selected.depsVerified, false);
  assert.equal(h.calls.length, 2);
});

test('all unavailable returns null and system fallback remains ordered', async () => {
  const h = harness('darwin', {}, () => 'error');
  assert.equal(await h.resolve(), null);
  assert.deepEqual(h.calls.slice(-2).map(c => c.cmd), ['python3', 'python']);
});

test('dependency warnings survive event truncation and status returns a copy', () => {
  const block = source.slice(source.indexOf('const S = {'), source.indexOf('/** 找一个可用的 python'));
  const ctx = { lib: { rootPath: () => '/isolated' }, SCRIPT: '/isolated/scan.py' };
  vm.createContext(ctx);
  vm.runInContext(block.replace('export function status()', 'function status()') + '\nthis.state = S; this.push = pushEvent; this.status = status;', ctx);
  ctx.state.warnings = ['依赖未验证'];
  for (let i = 0; i < 250; i++) ctx.push({ ev: 'log', text: String(i) });
  const result = ctx.status();
  assert.equal(result.events.length, 40);
  assert.equal(result.warnings[0], '依赖未验证');
  result.warnings.push('unexpected');
  assert.equal(ctx.status().warnings.length, 1);
});
