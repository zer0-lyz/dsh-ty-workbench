import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config, info, setBrowserProfile } from './store.js';
import { browserOptionsFromStore } from './browser-profile-options.js';

test('browser profile persists when selected and clearing restores automatic selection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'workbench-browser-profile-'));
  const configPath = join(dir, 'workbench-store.json');
  const previousConfigPath = process.env.DSH_WORKBENCH_CONFIG;
  process.env.DSH_WORKBENCH_CONFIG = configPath;
  try {
    assert.equal((await config()).browserProfileError, undefined);
    const saved = await setBrowserProfile('  work-alias  ');
    assert.equal(saved.ok, true);
    assert.equal(saved.browserProfile, 'work-alias');
    assert.equal((await config()).browserProfile, 'work-alias');

    const reset = await setBrowserProfile('   ');
    assert.equal(reset.ok, true);
    assert.equal(reset.browserProfile, undefined);
    assert.equal((await config()).browserProfile, undefined);
    const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(Object.hasOwn(persisted, 'browserProfile'), false);
  } finally {
    if (previousConfigPath === undefined) delete process.env.DSH_WORKBENCH_CONFIG;
    else process.env.DSH_WORKBENCH_CONFIG = previousConfigPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unreadable config is surfaced and profile writes refuse to overwrite it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'workbench-browser-profile-invalid-'));
  const configPath = join(dir, 'workbench-store.json');
  const previous = {
    config: process.env.DSH_WORKBENCH_CONFIG,
    dataDir: process.env.DSH_WORKBENCH_DATA_DIR,
    projectsDir: process.env.DSH_WORKBENCH_PROJECTS_DIR,
  };
  const invalidConfig = '{ invalid json';
  process.env.DSH_WORKBENCH_CONFIG = configPath;
  process.env.DSH_WORKBENCH_DATA_DIR = dir;
  process.env.DSH_WORKBENCH_PROJECTS_DIR = dir;
  try {
    writeFileSync(configPath, invalidConfig, 'utf8');
    const configResult = await config();
    assert.match(configResult.browserProfileError, /无法读取工作台配置/);
    assert.equal(configResult.browserProfile, undefined);
    await assert.rejects(
      browserOptionsFromStore({ config }),
      error => error.code === 'BROWSER_PROFILE_CONFIG_UNREADABLE',
    );

    const infoResult = await info();
    assert.equal(infoResult.browserProfileError, configResult.browserProfileError);

    const save = await setBrowserProfile('work-alias');
    assert.equal(save.ok, false);
    assert.match(save.error, /拒绝覆盖/);
    assert.equal(readFileSync(configPath, 'utf8'), invalidConfig);

    const clear = await setBrowserProfile('');
    assert.equal(clear.ok, false);
    assert.match(clear.error, /拒绝覆盖/);
    assert.equal(readFileSync(configPath, 'utf8'), invalidConfig);

    writeFileSync(configPath, '[]', 'utf8');
    const invalidShape = await config();
    assert.match(invalidShape.browserProfileError, /根节点必须是 JSON 对象/);
    const invalidShapeSave = await setBrowserProfile('another-alias');
    assert.equal(invalidShapeSave.ok, false);
    assert.equal(readFileSync(configPath, 'utf8'), '[]');
  } finally {
    if (previous.config === undefined) delete process.env.DSH_WORKBENCH_CONFIG;
    else process.env.DSH_WORKBENCH_CONFIG = previous.config;
    if (previous.dataDir === undefined) delete process.env.DSH_WORKBENCH_DATA_DIR;
    else process.env.DSH_WORKBENCH_DATA_DIR = previous.dataDir;
    if (previous.projectsDir === undefined) delete process.env.DSH_WORKBENCH_PROJECTS_DIR;
    else process.env.DSH_WORKBENCH_PROJECTS_DIR = previous.projectsDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
