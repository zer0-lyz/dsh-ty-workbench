import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function harness({ deferSlots = false } = {}) {
  const data = new Map(), callbacks = {}, scopes = {}, registered = [], disposed = [], pendingSlots = [];
  const storage = { getItem: k => data.get(k) || null, setItem: (k,v) => data.set(k,v) };
  let mod;
  const window = { localStorage: storage, addEventListener() {}, __ModuleLoader__: { load(x) { mod = x.factory(() => ({ createElement() {}, Component: class {} })); } } };
  vm.runInNewContext(readFileSync(new URL('./client.js', import.meta.url), 'utf8'), { window, document: { addEventListener() {} }, localStorage: storage, console, setTimeout, clearTimeout, fetch: () => Promise.reject(new Error('offline')) });
  const ctx = { locale: { register() {}, bind: () => () => '工作台' }, slots: { inject(_name, fn) { if (deferSlots) pendingSlots.push(fn); else fn(); }, register(meta) { registered.push(meta.name); } }, effect(fn) { fn(); }, inject(names, fn) { callbacks[names[0]] = fn; } };
  const mount = (name, service) => { const cleanup = []; const child = { [name]: service, effect(fn) { const d = fn(); if (typeof d === 'function') cleanup.push(d); } }; callbacks[name](child); scopes[name] = () => cleanup.reverse().forEach(fn => fn()); };
  return { mod, ctx, mount, scopes, registered, disposed, data, pendingSlots };
}

test('main slots load with optional services absent and late tabs dispose', () => {
  const h = harness();
  assert.deepEqual(Array.from(h.mod.inject), ['slots', 'locale', 'layout']);
  h.mod.apply(h.ctx);
  assert.deepEqual(h.registered, ['main', 'sidebar.panellist']);
  const ids = [];
  h.mount('betterSidebar', { registerTab(tab) { ids.push(tab.id); return () => h.disposed.push(tab.id); } });
  assert.deepEqual(ids, ['workbench:lite', 'workbench:full']);
  h.scopes.betterSidebar();
  assert.deepEqual(h.disposed, ['workbench:full', 'workbench:lite']);
  h.mount('sidebarRight', { openTab() {} });
  h.scopes.sidebarRight();
});

test('failed optional tab registration rolls back and leaves main slots available', () => {
  const h = harness(); h.mod.apply(h.ctx);
  h.mount('betterSidebar', { registerTab(tab) { if (tab.id.endsWith('full')) throw Error('registration failed'); return () => h.disposed.push(tab.id); } });
  assert.deepEqual(h.registered, ['main', 'sidebar.panellist']);
  assert.deepEqual(h.disposed, ['workbench:lite']);
  assert.match(h.data.get('dsh-workbench:diag'), /registration failed/);
});
