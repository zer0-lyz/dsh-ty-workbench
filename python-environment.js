import path from 'node:path';
import { homedir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';

// Actually run the interpreter and import the dependency; never install it.
const PROBE = 'import json,sys\ntry:\n import openpyxl\n print(json.dumps({"python":sys.version.split()[0],"openpyxl":getattr(openpyxl,"__version__",None)}))\nexcept Exception as e:\n print(json.dumps({"python":sys.version.split()[0],"error":str(e)}))\n sys.exit(3)';
const MAX_OUTPUT = 1024 * 1024;

function candidatesFor(options) {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const windows = (options.platform ?? process.platform) === 'win32';
  const candidates = [];
  const seen = new Set();
  const add = (value, source) => {
    if (typeof value !== 'string' || !value.trim()) return;
    const executable = value.trim();
    if (!seen.has(executable)) { seen.add(executable); candidates.push({ executable, source }); }
  };
  add(env.DSH_WORKBENCH_PYTHON, 'DSH_WORKBENCH_PYTHON');
  add(env.WORKBENCH_PYTHON, 'WORKBENCH_PYTHON');
  add(env.PYTHON, 'PYTHON');
  add(env.DSH_PYTHON, 'DSH_PYTHON'); // 兼容别名：历史版本只认 DSH_PYTHON
  const home = options.homeDir ?? homedir();
  const venvPython = venv => path.join(venv, windows ? 'Scripts' : 'bin', windows ? 'python.exe' : 'python3');
  if (typeof home === 'string' && home.trim()) add(venvPython(path.join(home, '.dsh', 'workbench-venv')), 'workbench-venv');
  for (const venv of options.venvPaths ?? [env.VIRTUAL_ENV, path.join(cwd, '.venv')]) {
    if (typeof venv === 'string' && venv.trim()) add(venvPython(venv), 'venv');
  }
  // DSH may ship an isolated workspace Python with openpyxl. It is optional:
  // probe it just like any other candidate, rather than assuming it exists.
  const dshHome = env.DSH_HOME || (home && path.join(home, '.dsh'));
  if (dshHome) {
    const runtime = path.join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python');
    for (const candidate of (windows ? [path.join(runtime, 'python.exe'), path.join(runtime, 'Scripts', 'python.exe')] : [path.join(runtime, 'bin', 'python3')])) add(candidate, 'dsh-runtime');
  }
  for (const name of (windows ? ['python.exe', 'python3.exe'] : ['python3', 'python'])) add(name, 'PATH');
  return { candidates, env, cwd, timeout: options.timeoutMs ?? 5000 };
}

function evaluate(candidate, result) {
  if (result.error) return { ...candidate, status: result.error.code === 'ETIMEDOUT' ? 'timeout' : 'unavailable', error: result.error.message };
  let info;
  try { info = JSON.parse((result.stdout || '').trim()); } catch { info = null; }
  const version = typeof info?.python === 'string' ? /^(\d+)\.(\d+)(?:\.|$)/.exec(info.python) : null;
  if (version && (Number(version[1]) < 3 || (Number(version[1]) === 3 && Number(version[2]) < 10))) {
    return { ...candidate, status: 'unsupported-version', pythonVersion: info.python, error: 'Python >= 3.10 required' };
  }
  if (result.status === 0 && version && Object.hasOwn(info, 'openpyxl')) {
    return { ...candidate, status: 'ready', pythonVersion: info.python, openpyxlVersion: info.openpyxl };
  }
  const missing = result.status === 3 && info && typeof info.python === 'string' && typeof info.error === 'string';
  return { ...candidate, status: missing ? 'dependency-error' : 'probe-failed', error: missing ? info.error : ((result.stderr || '').trim() || `probe exited ${result.status}`) };
}
function outcome(attempts, cancelled = false) {
  const ready = attempts.find(a => a.status === 'ready');
  if (ready && !cancelled) return { ok: true, executable: ready.executable, pythonVersion: ready.pythonVersion, openpyxlVersion: ready.openpyxlVersion, reason: null, attempts };
  const reason = cancelled ? 'cancelled' : attempts.some(a => a.status === 'dependency-error') ? 'openpyxl-unavailable' :
    attempts.some(a => a.status === 'unsupported-version') ? 'unsupported-version' :
    attempts.some(a => a.status === 'probe-failed' || a.status === 'timeout') ? 'probe-failed' : 'python-unavailable';
  return { ok: false, executable: null, pythonVersion: null, openpyxlVersion: null, reason, attempts };
}

/** Synchronous compatibility API; prefer diagnosePythonEnvironmentAsync in host code. */
export function diagnosePythonEnvironment(options = {}) {
  const { candidates, env, cwd, timeout } = candidatesFor(options);
  const attempts = [];
  for (const candidate of candidates) {
    let result;
    try { result = spawnSync(candidate.executable, ['-c', PROBE], { cwd, env, encoding: 'utf8', timeout, windowsHide: true, maxBuffer: MAX_OUTPUT }); }
    catch (error) { result = { error }; }
    const attempt = evaluate(candidate, result);
    attempts.push(attempt);
    if (attempt.status === 'ready') break;
  }
  return outcome(attempts);
}

function probeAsync(executable, { cwd, env, timeout, signal }) {
  return new Promise(resolve => {
    let child, timer, stdout = '', stderr = '', finished = false;
    const finish = result => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const stop = (code, message) => {
      // Resolve immediately even if a child refuses to terminate.
      try { child?.kill('SIGKILL'); } catch { /* process may already have exited */ }
      finish({ error: Object.assign(new Error(message), { code }) });
    };
    const onAbort = () => stop('ABORT_ERR', 'Python probe cancelled');
    if (signal?.aborted) return onAbort();
    try { child = spawn(executable, ['-c', PROBE], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { finish({ error }); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();
    timer = setTimeout(() => stop('ETIMEDOUT', 'Python probe timed out'), timeout);
    const receive = (chunk, output) => {
      if (output === 'stdout') stdout += chunk; else stderr += chunk;
      if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > MAX_OUTPUT) stop('ENOBUFS', 'Python probe output exceeded limit');
    };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => receive(chunk, 'stdout'));
    child.stderr.on('data', chunk => receive(chunk, 'stderr'));
    child.on('error', error => finish({ error }));
    child.on('close', status => finish({ status, stdout, stderr }));
  });
}

/**
 * 探测一个解释器能否导入一组模块（如后处理/扫描/文档解析依赖）。
 * 返回 { modules: { <name>: boolean }, error: string|null }，不抛异常；
 * signal 中止时返回 { modules: {}, error: 'cancelled' }。
 * 与 openpyxl 就绪探测（diagnosePythonEnvironmentAsync）分离：那个只关心「能不能跑后处理」，
 * 这个关心「扫描/文档解析所需的整组依赖」是否齐全，避免拿 openpyxl 一个包冒充全部就绪。
 */
export function probePythonModulesAsync(executable, modules, options = {}) {
  const names = [...new Set((modules || []).filter(m => typeof m === 'string' && m.trim()))];
  if (!names.length) return Promise.resolve({ modules: {}, error: null });
  const code = [
    'import json',
    'out={}',
    ...names.map(m => 'try:\n import ' + m + '\n out[' + JSON.stringify(m) + ']=True\nexcept Exception:\n out[' + JSON.stringify(m) + ']=False'),
    'print(json.dumps(out))',
  ].join('\n');
  const timeout = options.timeoutMs ?? options.timeout ?? 8000;
  return new Promise(resolve => {
    let child, timer, out = '', err = '';
    const finish = r => { clearTimeout(timer); resolve(r); };
    const onAbort = () => { try { child?.kill('SIGKILL'); } catch {} finish({ modules: {}, error: 'cancelled' }); };
    if (options.signal?.aborted) return onAbort();
    try {
      child = spawn(executable, ['-c', code], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { finish({ modules: {}, error: String((e && e.message) || e) }); return; }
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) return onAbort();
    timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish({ modules: {}, error: 'timeout' }); }, timeout);
    child.stdout.on('data', d => { out += d.toString(); });
    child.stderr.on('data', d => { err += d.toString(); });
    child.on('error', e => finish({ modules: {}, error: String((e && e.message) || e) }));
    child.on('close', status => {
      clearTimeout(timer);
      if (status !== 0) return finish({ modules: {}, error: (err || '').trim() || ('exit ' + status) });
      try { finish({ modules: JSON.parse((out || '').trim()) }); }
      catch { finish({ modules: {}, error: 'probe 输出无法解析' }); }
    });
  });
}

/**
 * Asynchronously discover Python >=3.10 with openpyxl, without shell or installation.
 * Options: env, cwd, platform, timeoutMs (per candidate), venvPaths, homeDir,
 * signal (AbortSignal). Checks DSH_WORKBENCH_PYTHON, WORKBENCH_PYTHON,
 * PYTHON, ~/.dsh/workbench-venv, VIRTUAL_ENV, cwd/.venv, optional DSH runtime, then PATH.
 * venvPaths replaces VIRTUAL_ENV/cwd/.venv. Returns the same result shape as
 * the synchronous API; aborted calls return {ok:false, reason:'cancelled', ...}.
 */
export async function diagnosePythonEnvironmentAsync(options = {}) {
  const { candidates, env, cwd, timeout } = candidatesFor(options);
  const attempts = [];
  for (const candidate of candidates) {
    if (options.signal?.aborted) return outcome(attempts, true);
    const result = await probeAsync(candidate.executable, { env, cwd, timeout, signal: options.signal });
    if (options.signal?.aborted) return outcome(attempts, true);
    const attempt = evaluate(candidate, result);
    attempts.push(attempt);
    if (attempt.status === 'ready') break;
  }
  return outcome(attempts, !!options.signal?.aborted);
}
