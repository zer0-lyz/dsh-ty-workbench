import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GROUPS, DS, newUuid, newNodeDefaults,
  serializeConfig, flattenPredict,
  buildConfigSaveBody, buildConfigDeleteBody, buildPredictSaveBody,
  writeHistoryValues, fixRootAggregate, writePeriodValues,
} from './income-draft.js';

// 造一个含 2 子节点的 config 根树（模型设定 childList 字段名）。
function configTree() {
  return {
    nodeName: '销售费用', id: 100, parentId: 99, groupId: GROUPS.salesExpense,
    calculateMethod: 'round(sum_child,-2)', type: 1, endFlag: 0,
    childList: [
      { nodeName: '员工费用', id: 101, parentId: 100, childList: [], calculateMethod: '', endFlag: 1 },
      { nodeName: '考核奖金', id: 102, parentId: 100, childList: [], calculateMethod: '', endFlag: 1 },
    ],
  };
}

// 造一个含 2 子节点的 predict 根树（信息录入 children 字段名）。
function predictTree() {
  return {
    nodeName: '销售费用', id: 100, dataSource: DS.formula,
    children: [
      { nodeName: '员工费用', id: 101, dataSource: null, children: [],
        periodDataList: [
          { label: -3, configVal: null, nodeVal: 0, specialVal: null, dataSource: null },
          { label: -2, configVal: null, nodeVal: 0, specialVal: null, dataSource: null },
          { label: -1, configVal: null, nodeVal: 0, specialVal: null, dataSource: null },
        ] },
      { nodeName: '考核奖金', id: 102, dataSource: null, children: [],
        periodDataList: [
          { label: -3, configVal: null, nodeVal: 0, specialVal: null, dataSource: null },
          { label: -2, configVal: null, nodeVal: 0, specialVal: null, dataSource: null },
          { label: -1, configVal: null, nodeVal: 0, specialVal: null, dataSource: null },
        ] },
    ],
  };
}

test('serializeConfig：全局递增 sequence、补 projectId/companyId、newNode id 置 null、calculateNodeIdentify 兜底', () => {
  const tree = configTree();
  tree.childList[0].newNode = true;
  tree.childList[0].id = 'pending';
  const out = serializeConfig([tree], 111, 222);
  const root = out[0];
  assert.equal(root.sequence, 1);
  assert.equal(root.childList[0].sequence, 2);
  assert.equal(root.childList[1].sequence, 3); // 跨层级全局递增，非同级序号
  assert.equal(root.projectId, 111);
  assert.equal(root.companyId, 222);
  assert.equal(root.childList[0].id, null);    // newNode 置 null
  assert.equal(root.childList[1].id, 102);     // 非 newNode 保留 id
  assert.equal(typeof root.childList[0].calculateNodeIdentify, 'string');
  assert.ok(root.childList[0].calculateNodeIdentify.length >= 8);
  assert.equal(root.childList[0].calculateMethod, ''); // 兜底空串
  assert.equal(root.prefix, '');
  assert.equal(root.suffix, '');
  assert.equal(root.type, 1);
  // 不应丢失原始关键字段
  assert.equal(root.calculateMethod, 'round(sum_child,-2)');
});

test('flattenPredict：全树拍平（根+后代，字段名 children）', () => {
  const tree = predictTree();
  const flat = flattenPredict([tree]);
  assert.equal(flat.length, 3);
  assert.deepEqual(flat.map((x) => x.nodeName), ['销售费用', '员工费用', '考核奖金']);
});

test('buildConfigSaveBody / DeleteBody：body 形状正确', () => {
  const tree = configTree();
  const save = buildConfigSaveBody({ root: tree, groupId: GROUPS.salesExpense, companyId: 1, projectId: 2 });
  assert.equal(save.saveBO.length, 1);
  assert.equal(save.saveBO[0].sequence, 1);
  assert.deepEqual(save.deleteIdList, []);
  assert.equal(save.calculateFlag, false);

  const del = buildConfigDeleteBody({ groupId: GROUPS.salesExpense, companyId: 1, projectId: 2, deleteIdList: [101, 102, 101] });
  assert.deepEqual(del.saveBO, []);
  assert.deepEqual(del.deleteIdList, [101, 102]); // 去重
  assert.equal(del.calculateFlag, true);
});

test('buildPredictSaveBody：dataList 是 P() 全树拍平（关键坑：只传 [root] 不落库）', () => {
  const tree = predictTree();
  const body = buildPredictSaveBody({ root: tree, groupId: GROUPS.salesExpense, companyId: 1, projectId: 2 });
  assert.equal(body.dataType, 0);
  assert.equal(body.calculateFlag, true);
  assert.equal(body.dataList.length, 3);
  assert.equal(body.dataList[0].nodeName, '销售费用');
  assert.equal(body.dataList[1].nodeName, '员工费用');
  assert.equal(body.dataList[2].nodeName, '考核奖金');
});

test('writeHistoryValues：dataSource=3 + configVal 字符串 + 空值 null', () => {
  const tree = predictTree();
  writeHistoryValues(tree, [
    { name: '员工费用', values: ['2952863.32', '3023596.75', '2179508.98'] },
    { name: '考核奖金', values: ['1018406.71', '', null] },
  ]);
  const emp = tree.children[0];
  assert.equal(emp.dataSource, DS.manual);
  assert.equal(emp.periodDataList[0].configVal, '2952863.32'); // 字符串
  assert.equal(emp.periodDataList[1].configVal, '3023596.75');
  assert.equal(emp.periodDataList[2].configVal, '2179508.98');
  assert.equal(emp.periodDataList[0].nodeVal, 0);

  const bonus = tree.children[1];
  assert.equal(bonus.periodDataList[0].configVal, '1018406.71');
  assert.equal(bonus.periodDataList[1].configVal, null); // 空串 → null
  assert.equal(bonus.periodDataList[2].configVal, null); // null → null
});

test('writeHistoryValues：真实结构 dataPeriod.label（回归 #periodOf 漏写 bug）', () => {
  // 真实 predict_config 返回的 periodDataList 项是 { dataPeriod:{label}, dataSource, nodeVal, configVal, specialVal }，
  // label 不在顶层。早期 periodOf 只找 p.label 导致整批静默跳过（configVal 停留 0）。
  const tree = {
    nodeName: '研发费用', id: 100, dataSource: DS.formula,
    children: [
      { nodeName: '员工费用', id: 101, dataSource: null, children: [],
        periodDataList: [
          { dataPeriod: { label: -3, name: '2023年H' }, dataSource: null, nodeVal: 0, configVal: 0, specialVal: null },
          { dataPeriod: { label: -2, name: '2024年H' }, dataSource: null, nodeVal: 0, configVal: 0, specialVal: null },
          { dataPeriod: { label: -1, name: '2025年H' }, dataSource: null, nodeVal: 0, configVal: 0, specialVal: null },
        ] },
    ],
  };
  writeHistoryValues(tree, [{ name: '员工费用', values: ['7428100', '7703000', '7938000'] }]);
  const emp = tree.children[0];
  assert.equal(emp.dataSource, DS.manual);
  assert.deepEqual(emp.periodDataList.map((p) => p.configVal), ['7428100', '7703000', '7938000']);
  assert.deepEqual(emp.periodDataList.map((p) => p.dataSource), [DS.manual, DS.manual, DS.manual]);
});

test('fixRootAggregate：根 dataSource=6 且历史期 periodDataList 也设 6', () => {
  const tree = predictTree();
  tree.dataSource = DS.manual; // 模拟被错误写成手动输入
  tree.periodDataList = [
    { label: -3, dataSource: DS.manual, configVal: null, nodeVal: 0, specialVal: null },
    { label: -2, dataSource: DS.manual, configVal: null, nodeVal: 0, specialVal: null },
  ];
  fixRootAggregate(tree);
  assert.equal(tree.dataSource, DS.formula);
  assert.ok(tree.periodDataList.every((p) => p.dataSource === DS.formula));
});

test('writePeriodValues：预测期 label 1..5 写手动输入字符串', () => {
  const tree = predictTree();
  // 给每个子节点补 5 个预测期 periodDataList 项
  tree.children.forEach((c) => {
    c.periodDataList = [1, 2, 3, 4, 5].map((l) => ({ label: l, configVal: null, nodeVal: 0, specialVal: null, dataSource: null }));
  });
  writePeriodValues(tree, [1, 2, 3, 4, 5], {
    员工费用: ['2200000', '2300000', '2400000', '2500000', '2600000'],
    考核奖金: ['1000000', null, '1200000', '', '1400000'],
  });
  assert.equal(tree.children[0].periodDataList[0].configVal, '2200000');
  assert.equal(tree.children[0].periodDataList[4].configVal, '2600000');
  assert.equal(tree.children[1].periodDataList[1].configVal, null);
  assert.equal(tree.children[1].periodDataList[3].configVal, null);
});

test('GROUPS：全部 26 组 id 带 191698 前缀（type-2/3 回归，线上 group/list 实测）', () => {
  const keys = Object.keys(GROUPS);
  assert.equal(keys.length, 26);
  for (const k of keys) {
    const id = String(GROUPS[k]);
    assert.ok(id.startsWith('191698'), k + ' 的 id 缺少 191698 前缀：' + id);
    assert.equal(id.length, 15, k + ' 的 id 长度异常：' + id);
  }
  // 关键锚点：type-1 起点、type-2 起点、type-3 末点
  assert.equal(GROUPS.equity, 191698210652160);
  assert.equal(GROUPS.adjBalanceSheet, 191698232016896);
  assert.equal(GROUPS.perpetuityEdit, 191698232016903);
});

test('newUuid / newNodeDefaults：默认字段与 UUID', () => {
  assert.equal(typeof newUuid(), 'string');
  assert.ok(newUuid().length >= 32);
  const n = newNodeDefaults({ nodeName: '办公费', parentId: 100, groupId: GROUPS.salesExpense });
  assert.equal(n.nodeName, '办公费');
  assert.equal(n.parentId, 100);
  assert.equal(n.groupId, GROUPS.salesExpense);
  assert.equal(n.id, null);
  assert.equal(n.newNode, true);
  assert.equal(n.endFlag, 1);
  assert.equal(n.type, 1);
  assert.equal(n.vatType, 0);
  assert.equal(n.showType, 3);
  assert.deepEqual(n.childList, []);
});
