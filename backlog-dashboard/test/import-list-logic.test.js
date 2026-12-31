'use strict';

// BT-543: 取り込み一覧の並べ替え・絞り込み
const test = require('node:test');
const assert = require('node:assert/strict');
const logic = require('../public/import-list-logic.js');
const { listLabels } = require('../db/import-status.js');

const row = (id, extra = {}) => ({ issue: { id, title: `issue ${id}`, labels: [], updated: '', ...extra }, children: [] });
const ids = (groups) => groups.map((g) => g.issue.id);
const valuesOf = (issue) => issue;

test('filters: AND across columns, OR within a column, empty value selects rows without labels', () => {
  const groups = [
    row(1, { labels: ['bug'], state: 'open' }),
    row(2, { labels: ['feature', 'ui'], state: 'open' }),
    row(3, { state: 'closed' }),
  ];
  const run = (filters) => ids(logic.applyView(groups, { filters }, valuesOf));
  assert.deepEqual(run({ labels: { values: ['bug', 'ui'] } }), [1, 2]);
  assert.deepEqual(run({ labels: { values: [''] } }), [3]);
  assert.deepEqual(run({ labels: { values: ['bug', 'ui'] }, title: { text: ' ISSUE 2 ' } }), [2]);
  assert.deepEqual(run({ id: { text: '#3' } }), [3]);
  assert.deepEqual(run({ labels: { values: [] }, title: { text: '  ' } }), [1, 2, 3]);
});

test('date filter: recent N days include today, ranges are inclusive, rows without a date are excluded', () => {
  const groups = [row(1, { updated: '2026-12-31' }), row(2, { updated: '2026-12-25' }), row(3, { updated: '2026-12-24' }), row(4)];
  const run = (updated) => ids(logic.applyView(groups, { filters: { updated } }, valuesOf, '2026-12-31'));
  assert.deepEqual(run({ days: 7 }), [1, 2]);
  assert.deepEqual(run({ from: '2026-12-24', to: '2026-12-25' }), [2, 3]);
  assert.deepEqual(run({ days: 0 }), [1, 2, 3, 4]);
});

test('a parent and its children stay together when any of them matches', () => {
  const groups = [{ issue: row(1).issue, children: [row(2, { labels: ['bug'] }).issue] }, row(3)];
  assert.deepEqual(ids(logic.applyView(groups, { filters: { labels: { values: ['bug'] } } }, valuesOf)), [1]);
});

test('sort: ascending, descending, rows without a value stay last, original order is the tie breaker', () => {
  const groups = [row(10, { labels: ['ui'] }), row(2), row(3, { labels: ['bug'] }), row(4, { labels: ['bug'] })];
  const run = (key, dir) => ids(logic.applyView(groups, { sort: { key, dir } }, valuesOf));
  assert.deepEqual(run('labels', 'asc'), [3, 4, 10, 2]);
  assert.deepEqual(run('labels', 'desc'), [10, 3, 4, 2]);
  assert.deepEqual(run('id', 'asc'), [2, 3, 4, 10]);
  assert.deepEqual(ids(groups), [10, 2, 3, 4]);
});

test('header click cycles asc, desc, original order', () => {
  const asc = logic.nextSort(null, 'title');
  const desc = logic.nextSort(asc, 'title');
  assert.deepEqual([asc, desc, logic.nextSort(desc, 'title')], [{ key: 'title', dir: 'asc' }, { key: 'title', dir: 'desc' }, null]);
  assert.deepEqual(logic.nextSort(desc, 'id'), { key: 'id', dir: 'asc' });
});

test('set options count each row once, keep selected values, and put the empty value last', () => {
  const options = logic.setOptions([{ labels: ['b', 'a'] }, { labels: [] }, { labels: ['a'] }], 'labels', ['gone']);
  assert.deepEqual(options, [{ value: 'a', count: 2 }, { value: 'b', count: 1 }, { value: 'gone', count: 0 }, { value: '', count: 1 }]);
});

test('listLabels normalizes GitHub and GitLab colors and drops the link label', () => {
  assert.deepEqual(listLabels({ labels: [{ name: 'bug', color: 'D73A4A' }, { name: 'backlog-todo', color: '000000' }, { name: 'ui', color: '#428BCA' }, 'plain'] }), [
    { name: 'bug', color: '#d73a4a' }, { name: 'ui', color: '#428bca' }, { name: 'plain', color: null },
  ]);
});
