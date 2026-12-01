// Resolve a complete set of selected scripts from a single skills tree.
// This module does not install scripts or grant redistribution rights.
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PRINT_SCRIPTS = Object.freeze({
  restore: 'asset-link-restore/scripts/restore_links.py',
  detail: 'appraisal-detail-print-format/scripts/adjust_appraisal_detail_print.py',
  declare: 'appraisal-declaration-print-format/scripts/adjust_appraisal_declaration_print.py',
});

export async function resolvePrintScripts({ kind, restore = false, format = false, env = process.env, home = homedir(), packageDir = dirname(fileURLToPath(import.meta.url)) }) {
  if (!['detail', 'declare'].includes(kind) || typeof restore !== 'boolean' || typeof format !== 'boolean' || (!restore && !format)) throw new TypeError('无效的整理脚本选择');
  const required = [];
  if (restore) required.push(PRINT_SCRIPTS.restore);
  if (format) {
    required.push(PRINT_SCRIPTS[kind]);
    // The declaration formatter imports the detail formatter at runtime.
    if (kind === 'declare') required.push(PRINT_SCRIPTS.detail);
  }
  const candidates = [...new Set([
    env.TIANYUAN_PRINT_SKILLS_DIR,
    env.DSH_DT_TOOLBOX && join(env.DSH_DT_TOOLBOX, 'skills'),
    env.TIANYUAN_RUNTIME_DIR && join(env.TIANYUAN_RUNTIME_DIR, 'skills'),
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'AppraisalToolbox', 'skills'),
    join(home, 'AppData', 'Local', 'AppraisalToolbox', 'skills'),
    '/Applications/AppraisalToolbox.app/Contents/Resources/skills',
    join(home, 'Library', 'Application Support', 'AppraisalToolbox', 'skills'),
    join(home, '.tianyuan-workbench', 'dependencies', '天源评估系统', 'print-format-skills'),
    join(home, 'Projects', 'tianyuan-workbench-release-20261001', 'skills'),
    // Preserve an existing installation's formatter behavior; use the packaged
    // fallback on new machines or when no complete external tree is available.
    join(packageDir, 'resources', 'print-format-skills'),
  ].filter(Boolean))];
  for (const root of candidates) {
    const complete = await Promise.all(required.map(async path => {
      try { const file = join(root, path); await access(file); return (await stat(file)).isFile(); } catch { return false; }
    }));
    if (complete.every(Boolean)) return { root, restoreScript: join(root, PRINT_SCRIPTS.restore), formatScript: join(root, PRINT_SCRIPTS[kind]) };
  }
  throw new Error('未找到所需处理脚本（' + required.join('、') + '）；请安装相应脚本并设置 TIANYUAN_PRINT_SKILLS_DIR');
}
