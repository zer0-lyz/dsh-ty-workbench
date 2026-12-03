import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { Buffer } from 'node:buffer';
import { browserOptionsFromStore } from './browser-profile-options.js';

const indexSource = readFileSync(new URL('./index.js', import.meta.url), 'utf8');

test('saved OpenCLI profile reaches workbench browser options', async () => {
  const options = await browserOptionsFromStore({
    async config() { return { browserProfile: 'work-alias' }; },
  }, { timeoutMs: 1234 });
  assert.deepEqual(options, { profile: 'work-alias', timeoutMs: 1234 });
});

test('browser options fail closed when profile config cannot be read', async () => {
  await assert.rejects(
    browserOptionsFromStore({
      async config() { return { browserProfileError: 'config unavailable' }; },
    }),
    error => error.code === 'BROWSER_PROFILE_CONFIG_UNREADABLE' && /config unavailable/.test(error.message),
  );
  await assert.rejects(
    browserOptionsFromStore({
      async config() { throw new Error('store unavailable'); },
    }),
    /store unavailable/,
  );
});

test('index wires saved profile options to report and sync browser consumers', () => {
  assert.match(indexSource, /async function browserOpts\(extra\) \{\s+return browserOptionsFromStore\(store, extra\);\s+\}/);
  assert.match(indexSource, /rb\.listReports\(String\(projectId\), await browserOpts\(\)\)/);
  assert.match(indexSource, /tySyncRun\(data, \{ timeoutMs: 300000, \.\.\.\(await browserOpts\(\)\) \}\)/);
  assert.match(indexSource, /openSyncSpace\(await browserOpts\(\)\)/);
});

const incomeSource = readFileSync(new URL('./income-browser.js', import.meta.url), 'utf8');

test('income endpoint forwards the selected profile to each OpenCLI command', () => {
  const routeStart = indexSource.indexOf("path: PREFIX + '/income/run'");
  const routeEnd = indexSource.indexOf("path: PREFIX + '/ty/status'", routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart, 'income route must be present');
  const incomeRoute = indexSource.slice(routeStart, routeEnd);
  assert.match(incomeRoute, /runIncomeCommand\(\{[\s\S]*?\.\.\.\(await browserOpts\(\)\)/);

  assert.match(incomeSource, /export async function runIncomeCommand\(\{[^}]*profile\s*}\)/);
  assert.match(incomeSource, /await assertProfileConnected\(profile\)/);
  assert.match(incomeSource, /if \(profile && argv\[0\] === 'browser'\) argv\.splice\(0, 0, '--profile', String\(profile\)\)/);
  const browserCalls = incomeSource.match(/runOpencli\(\['browser', SESSION, [^\]]+\], \{[^}]*\}\)/g) || [];
  assert.equal(browserCalls.length, 5, 'all five OpenCLI browser commands must be enumerated');
  for (const call of browserCalls) assert.match(call, /\bprofile\b/);
});

function makeIncomeRoute({ config, calls }) {
  const pathIndex = indexSource.indexOf("path: PREFIX + '/income/run'");
  const routeStart = indexSource.lastIndexOf('    {', pathIndex);
  const routeEnd = indexSource.indexOf('\n    },', pathIndex);
  assert.ok(pathIndex >= 0 && routeStart >= 0 && routeEnd > routeStart, 'income route must be present');
  const routeCode = indexSource.slice(routeStart, routeEnd + '\n    }'.length);
  const route = vm.runInNewContext('(' + routeCode + ')', {
    PREFIX: '/api/workbench',
    Buffer,
    browserOpts: () => browserOptionsFromStore({ async config() { return config; } }),
    runIncomeCommand: async options => { calls.push(options); return { accepted: true }; },
    json: (body, status = 200) => ({ body, status }),
  });
  return route;
}

test('income route passes the persisted browser profile to its executor', async () => {
  const calls = [];
  const route = makeIncomeRoute({ config: { browserProfile: 'tianyuan-session' }, calls });
  const response = await route.fetch({
    text: async () => JSON.stringify({ command: 'groups', projectId: '12', companyId: '34' }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].profile, 'tianyuan-session');
});

test('income route rejects unreadable profile config before invoking the executor', async () => {
  const calls = [];
  const route = makeIncomeRoute({ config: { browserProfileError: 'invalid config' }, calls });
  const response = await route.fetch({
    text: async () => JSON.stringify({ command: 'groups', projectId: '12', companyId: '34' }),
  });
  assert.equal(response.status, 400);
  assert.equal(response.body.ok, false);
  assert.equal(response.body.code, 'BROWSER_PROFILE_CONFIG_UNREADABLE');
  assert.equal(calls.length, 0);
});
