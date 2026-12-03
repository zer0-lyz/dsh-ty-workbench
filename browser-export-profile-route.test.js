import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('./index.js', import.meta.url), 'utf8');
const start = source.indexOf("path: PREFIX + '/ty/browser/export'");
const end = source.indexOf('\n      },', start);
assert.ok(start >= 0 && end > start, 'browser export route exists');
const routeCode = '({' + source.slice(start, end) + '\n})';

test('unreadable browser profile fails before export filesystem and job side effects', async () => {
  let configReads = 0;
  let mkdirCalls = 0;
  const exportProgress = new Map();
  const context = {
    PREFIX: '/api/workbench',
    browserOpts: async () => { throw new Error('BROWSER_PROFILE_CONFIG_UNREADABLE: invalid config'); },
    json: (body, status = 200) => ({ body, status }),
    store: { config: async () => { configReads += 1; return { dir: '/tmp/workbench' }; } },
    safeFolderName: value => value,
    join: (...parts) => parts.join('/'),
    mkdir: async () => { mkdirCalls += 1; },
    exportProgress,
    rb: { resolveOpencliBin: () => '/fake/opencli', exportReports: async () => ({ ok: true }) },
    String, Number, Array, RegExp, Error, Date, Map, Promise, queueMicrotask,
  };
  const route = vm.runInNewContext(routeCode, context);
  const response = await route.fetch({
    json: async () => ({
      jobId: 'job123', projectId: '123',
      items: [{ companyId: '4', type: 1, mode: 'current' }],
    }),
  });

  assert.equal(response.status, 500);
  assert.equal(response.body.ok, false);
  assert.match(response.body.error, /BROWSER_PROFILE_CONFIG_UNREADABLE/);
  assert.equal(configReads, 0, 'do not read export destination config');
  assert.equal(mkdirCalls, 0, 'do not create an output directory');
  assert.equal(exportProgress.size, 0, 'do not start an export job');
});
