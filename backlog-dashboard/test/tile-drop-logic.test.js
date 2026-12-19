const test = require('node:test');
const assert = require('node:assert/strict');
const { pickDropTarget } = require('../public/tile-drop-logic.js');

// 縦1列(従来): 高さ40のカードが縦に3枚
const column = [
  { top: 0, bottom: 40, left: 0, right: 200 },
  { top: 48, bottom: 88, left: 0, right: 200 },
  { top: 96, bottom: 136, left: 0, right: 200 },
];

// グリッド: 3列×2行(タイルは幅90・高さ90、間隔6)
const grid = [
  { top: 0, bottom: 90, left: 0, right: 90 },
  { top: 0, bottom: 90, left: 96, right: 186 },
  { top: 0, bottom: 90, left: 192, right: 282 },
  { top: 96, bottom: 186, left: 0, right: 90 },
  { top: 96, bottom: 186, left: 96, right: 186 },
];

test('returns null when there are no cards', () => {
  assert.equal(pickDropTarget([], 10, 10, true), null);
  assert.equal(pickDropTarget(null, 10, 10, false), null);
});

test('single column: uses only the vertical midpoint (x is ignored)', () => {
  assert.deepEqual(pickDropTarget(column, 190, 10, false), { index: 0, position: 'above' });
  assert.deepEqual(pickDropTarget(column, 5, 30, false), { index: 1, position: 'above' });
  assert.deepEqual(pickDropTarget(column, 5, 200, false), { index: 2, position: 'below' });
});

test('grid: pointer in the left half of a tile inserts before that tile', () => {
  assert.deepEqual(pickDropTarget(grid, 100, 40, true), { index: 1, position: 'above' });
  assert.deepEqual(pickDropTarget(grid, 10, 150, true), { index: 3, position: 'above' });
});

test('grid: pointer in the right half of a tile inserts before the next tile in reading order', () => {
  assert.deepEqual(pickDropTarget(grid, 80, 40, true), { index: 1, position: 'above' });
  // 1行目の右端タイルの右半分 → 2行目の先頭タイルの前
  assert.deepEqual(pickDropTarget(grid, 280, 40, true), { index: 3, position: 'above' });
});

test('grid: pointer in the gap between rows inserts before the first tile of the lower row', () => {
  assert.deepEqual(pickDropTarget(grid, 150, 93, true), { index: 3, position: 'above' });
});

test('grid: pointer after the last tile appends after it', () => {
  assert.deepEqual(pickDropTarget(grid, 180, 150, true), { index: 4, position: 'below' });
  assert.deepEqual(pickDropTarget(grid, 10, 300, true), { index: 4, position: 'below' });
});

test('grid: pointer above the first row inserts before the first tile', () => {
  assert.deepEqual(pickDropTarget(grid, 250, -5, true), { index: 0, position: 'above' });
});
