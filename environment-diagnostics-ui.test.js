import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const clientSource = readFileSync(new URL('./client.js', import.meta.url), 'utf8');

test('environment self-check is user-triggered and warns before starting probes', () => {
  assert.doesNotMatch(clientSource, /useEffect\(\(\) => \{\s*runEnvDiag\(\);\s*\}, \[\]\);/);

  const sectionStart = clientSource.indexOf("Sub('运行环境自检')");
  const sectionEnd = clientSource.indexOf("fixInfo ? h('p'", sectionStart);
  assert.ok(sectionStart >= 0 && sectionEnd > sectionStart, 'settings contains a bounded environment-check section');
  const section = clientSource.slice(sectionStart, sectionEnd);
  const noticeAt = section.indexOf('自检由你手动启动。');
  const probeButtonAt = section.indexOf("onClick: runEnvDiag }, '运行自检'");

  assert.ok(noticeAt >= 0, 'side-effect notice is visible in the settings section');
  assert.ok(probeButtonAt > noticeAt, 'notice precedes the explicit self-check button');
  assert.match(section, /status\/doctor 探测可能自动启动 daemon/);
});

test('browser guide opens an unsent DSH draft without requesting credentials', () => {
  const helperStart = clientSource.indexOf('const openBrowserGuide = () => {');
  const helperEnd = clientSource.indexOf('// 交给模型排障', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, 'browser guide helper is present');
  const helper = clientSource.slice(helperStart, helperEnd);

  assert.match(helper, /workspace\.startSession\(undefined, \{ prompt, whenDraftExists: 'append' \}\)/);
  assert.match(helper, /该草稿不会自动发送/);
  assert.match(helper, /不要要求我提供密码、Cookie、验证码或 API 密钥/);
  assert.doesNotMatch(helper, /sendMessage|sendSession|\.submit\(/);

  const missingServiceAt = helper.indexOf("if (!workspace || typeof workspace.startSession !== 'function') {");
  const startSessionAt = helper.indexOf('workspace.startSession(undefined, { prompt, whenDraftExists: \'append\' })');
  const missingService = helper.slice(missingServiceAt, startSessionAt);
  assert.ok(missingServiceAt >= 0 && startSessionAt > missingServiceAt, 'missing-service path exits before requesting a draft');
  assert.match(missingService, /当前 DSH 未提供 uiWorkspace 新对话草稿服务/);
  assert.match(missingService, /这不等于 Browser Bridge 未连接/);
  assert.match(missingService, /return;/);
  assert.ok(helper.indexOf('已请求打开新对话并准备配置指引草稿') > startSessionAt, 'draft success is shown only after the host API call');
});

function loadBrowserGuide({ diagnostic = null, workspace = null, messages = [] } = {}) {
  const helperStart = clientSource.indexOf('const openBrowserGuide = () => {');
  const helperEnd = clientSource.indexOf('// 交给模型排障', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, 'browser guide helper is present');
  const helperSource = clientSource.slice(helperStart, helperEnd);
  return vm.runInNewContext(helperSource + '\nopenBrowserGuide;', {
    envDiag: diagnostic ? { opencli: diagnostic } : null,
    stateLabel: value => String(value || 'unknown'),
    appCtx: { get: name => name === 'uiWorkspace' ? workspace : null },
    setAgentFixInfo: message => messages.push(message),
  });
}

test('browser guide opens a new draft in append mode without sending it', () => {
  const calls = [];
  const messages = [];
  const workspace = { startSession: (...args) => calls.push(args) };
  const openBrowserGuide = loadBrowserGuide({
    diagnostic: { runnable: true, daemon: { status: 'running' }, extension: { status: 'connected' }, profilesChecked: false },
    workspace,
    messages,
  });
  openBrowserGuide();

  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], undefined);
  assert.equal(calls[0][1].whenDraftExists, 'append');
  assert.match(calls[0][1].prompt, /可能过时/);
  assert.match(calls[0][1].prompt, /不要要求我提供密码、Cookie、验证码或 API 密钥/);
  assert.match(messages[0], /该草稿不会自动发送/);
});

test('browser guide degrades cleanly when DSH does not expose uiWorkspace', () => {
  const calls = [];
  const messages = [];
  const openBrowserGuide = loadBrowserGuide({ messages });
  openBrowserGuide();
  assert.equal(calls.length, 0);
  assert.match(messages[0], /当前 DSH 未提供 uiWorkspace 新对话草稿服务/);
  assert.match(messages[0], /这不等于 Browser Bridge 未连接/);
});

test('environment repair UI exposes scoped actions, authentic progress, and a follow-up check', () => {
  const checklistStart = clientSource.indexOf('function EnvChecklist(');
  const checklistEnd = clientSource.indexOf('// ---------- settings ----------', checklistStart);
  assert.ok(checklistStart >= 0 && checklistEnd > checklistStart, 'environment checklist component is present');
  const checklist = clientSource.slice(checklistStart, checklistEnd);
  assert.match(checklist, /onFix && onFix\(\[r\.key\]\)/, 'Python and OpenCLI rows expose single-target repair');
  assert.match(checklist, /onFix\(\['python'\]\)/, 'scanner repair maps to Python dependencies');
  assert.match(checklist, /onFix\(\['python', 'opencli'\]\)/, 'one-click repair targets all auto-fixable items');
  assert.match(checklist, /安装器实际回传步骤（不提供百分比估算）/);
  assert.match(checklist, /fixProgress\.slice\(-8\)/, 'only the latest actual progress entries are shown');

  const runFixStart = clientSource.indexOf('const runEnvFix = async (targets) => {');
  const runFixEnd = clientSource.indexOf('const openBrowserGuide = () => {', runFixStart);
  assert.ok(runFixStart >= 0 && runFixEnd > runFixStart, 'repair orchestration helper is present');
  const runFix = clientSource.slice(runFixStart, runFixEnd);
  assert.match(runFix, /\/env\/fix\/start/);
  assert.match(runFix, /\/env\/fix\/status/);
  assert.match(runFix, /setFixProgress\(Array\.isArray\(snapshot\.progress\) \? snapshot\.progress : \[\]\)/);
  assert.match(runFix, /await runEnvDiag\(\)/, 'repair completion triggers a fresh diagnostic');
  assert.match(runFix, /t && t\.ok === false/, 'per-target failures are inspected');
  assert.match(runFix, /problems\.push\(targetName\[key\] \+ ' 失败（' \+ why \+ '）'\)/, 'target reason and logs are presented');
  assert.match(runFix, /setFixInfo\('修复未完成：' \+ problems\.join\('；'\)\)/);
  assert.match(runFix, /setFixInfo\('运行环境已就绪。'\)/);
  assert.match(runFix, /setFixInfo\('修复失败：'/);
  assert.match(clientSource, /fixInfo \? h\('p'.*fixInfo\)/, 'repair result is rendered in the settings UI');
});

test('browser profile picker offers only connected choices and preserves manual fallback', () => {
  const pickerStart = clientSource.indexOf('const browserProfilePicker = () => {');
  const pickerEnd = clientSource.indexOf('const saveNow = async () => {', pickerStart);
  assert.ok(pickerStart >= 0 && pickerEnd > pickerStart, 'browser profile picker is present');
  const picker = clientSource.slice(pickerStart, pickerEnd);

  assert.match(picker, /dirInfo && dirInfo\.browserProfileError/);
  assert.match(picker, /为避免静默切回默认，浏览器操作会报错/);
  assert.match(picker, /profileEntries\.filter\(p => p && p\.connected === true\)/);
  assert.match(picker, /profilesChecked = !!\(opencliDiag && opencliDiag\.profilesChecked\)/);
  assert.match(picker, /未作为可选目标/);
  assert.match(picker, /直接手填 profile 别名\/contextId/);
  assert.match(clientSource, /placeholder: '留空 = 自动选择（opencli 默认浏览器）'/);
  assert.match(clientSource, /title: 'opencli profile 的别名或 contextId'/);
  assert.match(clientSource, /不等于该 profile 一定存在、已连接或已生效/);
  assert.match(clientSource, /已保存的 profile 会用于工作台后续浏览器通道/);
  assert.match(clientSource, /不会静默切回默认 profile/);
});
