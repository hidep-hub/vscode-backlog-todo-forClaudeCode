'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { parseWeights, resizePair, weightsFromWidths } = require('../public/column-width-logic.js');

const columns = () => [
  { id: 'todo', width: 400, compact: false },
  { id: 'ready', width: 300, compact: false },
  { id: 'do', width: 350, compact: false },
  { id: 'done', width: 240, compact: true },
];

test('BT-565: 保存値が壊れていても空の比率になる', () => {
  for (const raw of [null, '', 'x', '[]', '1']) assert.deepEqual(parseWeights(raw), {});
  assert.deepEqual(parseWeights('{"todo":120,"do":0,"done":"x"}'), { todo: 120 });
});

test('BT-565: 境界の移動は左右の合計を変えず、最小幅を割らない', () => {
  assert.deepEqual(resizePair(350, 350, 50, 220, 220), { left: 400, right: 300 });
  assert.deepEqual(resizePair(350, 350, 500, 220, 220), { left: 480, right: 220 });
  assert.deepEqual(resizePair(350, 350, -500, 220, 220), { left: 220, right: 480 });
  assert.deepEqual(resizePair(200, 200, 50, 220, 220), { left: 200, right: 200 });
});

test('BT-565: 完了列を動かさなければ、完了列は比率を持たず他の列の平均が100になる', () => {
  const weights = weightsFromWidths(columns(), {}, ['todo', 'ready']);
  assert.equal(weights.done, undefined);
  assert.deepEqual(weights, { todo: 114.3, ready: 85.7, do: 100 });
});

test('BT-565: 完了列の境界を動かすと完了列も比率を持ち、以後も保たれる', () => {
  const weights = weightsFromWidths(columns(), {}, ['do', 'done']);
  assert.ok(weights.done < weights.do);
  assert.ok(weightsFromWidths(columns(), weights, ['todo', 'ready']).done !== undefined);
});

test('BT-565: 非表示の列の比率は残す', () => {
  const weights = weightsFromWidths(columns().slice(0, 2), { do: 130 }, ['todo', 'ready']);
  assert.equal(weights.do, 130);
});
