import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mod = await import('./index.js');
const routes = [];
mod.apply({
  connection: { fetch: { register: (route) => { routes.push(route); return () => {}; } } },
  logger: { warn: () => {}, info: () => {} },
  effect: (fn) => fn(),
});
const startRoute = routes.find((route) => route.path === '/api/workbench/env/fix/start');
const statusRoute = routes.find((route) => route.path === '/api/workbench/env/fix/status');
assert.ok(startRoute, 'async environment repair start route is registered');
assert.ok(statusRoute, 'async environment repair status route is registered');

function makePost(body) {
  return new Request('http://127.0.0.1/api/workbench/env/fix/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function readTask(taskId) {
  const req = new Request('http://127.0.0.1/api/workbench/env/fix/status?taskId=' + encodeURIComponent(taskId));
  const response = await statusRoute.fetch(req);
  return { response, body: await response.json() };
}

test('async environment repair validates input, serializes work, and exposes terminal status', async () => {
  const home = mkdtempSync(join(tmpdir(), 'env-fix-task-home-'));
  const keys = ['HOME', 'PATH', 'DSH_HOME', 'DSH_WORKBENCH_PYTHON', 'WORKBENCH_PYTHON', 'PYTHON', 'DSH_WORKBENCH_BASE_PYTHON'];
  const old = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.PATH = '';
  const expectedFailure = process.platform === 'win32' ? 'python-unavailable' : 'venv-create-failed';
  if (process.platform === 'win32') {
    process.env.DSH_WORKBENCH_BASE_PYTHON = 'C:\\nonexistent\\no-such-python.exe';
  } else {
    const fakePython = join(home, 'controlled-fake-python');
    writeFileSync(fakePython, `#!/bin/sh
if [ "$1" = "-c" ]; then echo 3.12.0; exit 0; fi
if [ "$1" = "-m" ] && [ "$2" = "venv" ]; then echo controlled-venv-failure >&2; exit 23; fi
exit 1
`);
    chmodSync(fakePython, 0o755);
    process.env.DSH_WORKBENCH_BASE_PYTHON = fakePython;
  }
  for (const key of ['DSH_HOME', 'DSH_WORKBENCH_PYTHON', 'WORKBENCH_PYTHON', 'PYTHON']) delete process.env[key];

  let acceptedTaskId = null;
  try {
    const nullBody = await startRoute.fetch(makePost(null));
    assert.equal(nullBody.status, 400);
    assert.match((await nullBody.json()).error, /JSON 对象/);

    const emptyTargets = await startRoute.fetch(makePost({ targets: [] }));
    assert.equal(emptyTargets.status, 400);
    assert.match((await emptyTargets.json()).error, /非空数组/);

    const unsupportedTarget = await startRoute.fetch(makePost({ targets: ['tycpv'] }));
    assert.equal(unsupportedTarget.status, 400);
    assert.match((await unsupportedTarget.json()).error, /python \/ opencli/);

    const unknown = await readTask('not-a-live-task');
    assert.equal(unknown.response.status, 404);
    assert.equal(unknown.body.ok, false);

    // Fire both calls before awaiting either response: the shared lock must admit exactly one.
    const [firstResponse, secondResponse] = await Promise.all([
      startRoute.fetch(makePost({ targets: ['python'] })),
      startRoute.fetch(makePost({ targets: ['python'] })),
    ]);
    const responses = await Promise.all([firstResponse, secondResponse].map(async (response) => ({ response, body: await response.json() })));
    const accepted = responses.filter(({ response }) => response.status === 202);
    const busy = responses.filter(({ response }) => response.status === 409);
    assert.equal(accepted.length, 1, 'one concurrent repair request is accepted');
    assert.equal(busy.length, 1, 'the competing repair request is rejected as busy');
    assert.equal(busy[0].body.code, 'ENV_FIX_BUSY');
    acceptedTaskId = accepted[0].body.taskId;
    assert.ok(acceptedTaskId);

    const deadline = Date.now() + 8000;
    let finalSnapshot;
    while (Date.now() < deadline) {
      const snapshot = await readTask(acceptedTaskId);
      assert.equal(snapshot.response.status, 200);
      assert.equal(snapshot.body.taskId, acceptedTaskId);
      if (snapshot.body.status === 'succeeded' || snapshot.body.status === 'failed') {
        finalSnapshot = snapshot.body;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(finalSnapshot, 'repair task reaches a terminal status');
    assert.equal(finalSnapshot.status, 'failed');
    assert.equal(finalSnapshot.result.python.reason, expectedFailure);
    assert.ok(Array.isArray(finalSnapshot.progress));
    if (process.platform !== 'win32') {
      assert.ok(finalSnapshot.progress.some((entry) => entry.message.includes('创建隔离环境')),
        'real installer progress callback is retained in the task status');
    }
    assert.ok(finalSnapshot.finishedAt);
  } finally {
    // Do not leave a background task running if an assertion failed before polling it.
    if (acceptedTaskId) {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const snapshot = await readTask(acceptedTaskId).catch(() => null);
        if (!snapshot || snapshot.body.status === 'succeeded' || snapshot.body.status === 'failed') break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    for (const key of keys) {
      if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
    }
    rmSync(home, { recursive: true, force: true });
  }
});
