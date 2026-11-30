// 收益法底稿浏览器引擎的安全边界单测（不碰真实浏览器）。
// runIncomeCommand 的校验都在 resolveOpencliBin()/spawn 之前，
// 所以非法输入会在起浏览器前就抛错，可安全单测。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runIncomeCommand, INCOME_REV } from './income-browser.js';

// 用普通数字占位，校验在起浏览器前就完成，不需要真实项目 id。
const GOOD = { command: 'groups', projectId: '123456', companyId: '654321' };

test('命令白名单：未知命令在起浏览器前就被拒', async () => {
  await assert.rejects(
    () => runIncomeCommand({ ...GOOD, command: 'drop_database' }),
    /不支持的命令/
  );
});

test('写操作必须显式 confirm=true（CONFIRM_REQUIRED）', async () => {
  for (const command of ['seed', 'history', 'fix-root']) {
    await assert.rejects(
      () => runIncomeCommand({ ...GOOD, command, groupId: '191698210652166' }),
      (e) => e.code === 'CONFIRM_REQUIRED' && /显式确认/.test(e.message)
    );
  }
});

test('projectId / companyId 必须是纯数字', async () => {
  await assert.rejects(
    () => runIncomeCommand({ ...GOOD, projectId: "1' || 1=1 --" }),
    /projectId 必须为数字/
  );
  await assert.rejects(
    () => runIncomeCommand({ ...GOOD, companyId: 'abc' }),
    /companyId 必须为数字/
  );
});

test('非 groups 命令必须有纯数字 groupId', async () => {
  await assert.rejects(
    () => runIncomeCommand({ ...GOOD, command: 'config', groupId: 'x' }),
    /groupId 必须为数字/
  );
});

test('INCOME_REV 是稳定版本标识', () => {
  assert.equal(typeof INCOME_REV, 'string');
  assert.ok(INCOME_REV.startsWith('rev'));
});
