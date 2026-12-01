import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = dirname(fileURLToPath(import.meta.url));
const required = [
  'vehicle-upload.js', 'folder-template.js', 'vehicle_cert.py',
  'print-scripts.js', 'python-environment.js', 'opencli-discovery.js',
  'environment-diagnostics.js', 'fix-environment.js',
  'resources/print-format-skills/LICENSE',
  'resources/print-format-skills/asset-link-restore/scripts/restore_links.py',
  'resources/print-format-skills/appraisal-detail-print-format/scripts/adjust_appraisal_detail_print.py',
  'resources/print-format-skills/appraisal-declaration-print-format/scripts/adjust_appraisal_declaration_print.py',
  'footer_workbook.py', 'fill_print_height.py', 'safe_fill_rows.py',
  'safe_print_rows.py', 'row_plan.py', 'uno_row_apply.py',
  'tools/uno_bridge/row_bridge.py', 'tools/uno_bridge/RowBridge.java', 'scripts/check.mjs',
  'data/exam-calendar.json', 'data/ty-cli.json', 'data/ty-tools.json',
  'skills/tianyuan-query/SKILL.md', 'cordis.patch.yml', 'client.js', 'icon.svg',
];
function run(cmd, args, options) {
  const result = spawnSync(cmd, args, { encoding: 'utf8', ...options });
  assert.equal(result.status, 0, `${cmd} failed: ${result.error || ''}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

test('actual npm tarball contains runtime dependencies and runs isolated check', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'workbench-pack-'));
  try {
    const home = join(tmp, 'home'); mkdirSync(home);
    const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config') };
    const output = run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', tmp], { cwd: root, env });
    const [pack] = JSON.parse(output);
    const dest = join(tmp, 'extract'); mkdirSync(dest);
    run('tar', ['-xzf', join(tmp, pack.filename), '-C', dest], { env });
    const pkg = join(dest, 'package');
    for (const path of required) assert.ok(existsSync(join(pkg, path)), `missing runtime file: ${path}`);
    // Inspect all shipped root JS for literal relative static and dynamic imports.
    for (const file of readdirSync(pkg).filter(f => f.endsWith('.js'))) {
      const source = readFileSync(join(pkg, file), 'utf8');
      const refs = source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)['"](\.\.?\/[^'"]+)['"]/g);
      for (const [, ref] of refs) assert.ok(existsSync(resolve(pkg, dirname(file), ref)), `${file}: missing ${ref}`);
    }
    const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
    for (const [key, target] of Object.entries(manifest.exports)) {
      if (typeof target === 'string' && !target.includes('*')) assert.ok(existsSync(resolve(pkg, target)), `missing export ${key}: ${target}`);
    }
    assert.equal(manifest.exports['./package.json'], './package.json');
    const check = run('npm', ['run', 'check'], { cwd: pkg, env });
    assert.match(check, /自检通过/);
    const resolverEnv = { ...env, TIANYUAN_PRINT_SKILLS_DIR: join(pkg, 'resources', 'print-format-skills'), DSH_DT_TOOLBOX: '', TIANYUAN_RUNTIME_DIR: '', LOCALAPPDATA: '' };
    run(process.execPath, ['--input-type=module', '-e', `
      import { resolvePrintScripts } from './print-scripts.js';
      import { realpathSync } from 'node:fs';
      import { sep } from 'node:path';
      const result = await resolvePrintScripts({ kind: 'declare', restore: true, format: true, home: process.env.HOME, packageDir: process.cwd() });
      if (!realpathSync(result.root).startsWith(realpathSync(process.cwd()) + sep)) throw new Error('unexpected non-package resource: ' + result.root);
    `], { cwd: pkg, env: resolverEnv });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
