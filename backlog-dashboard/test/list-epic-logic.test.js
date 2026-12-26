const test = require('node:test');
const assert = require('node:assert');
const { openChildren, loadCollapsed, toggleCollapsed } = require('../public/list-epic-logic');

function fakeStorage(initial) {
  let value = initial;
  return { getItem: () => value ?? null, setItem: (_, v) => { value = v; } };
}

test('completed children are not listed', () => {
  const children = [{ id: 'A', statusCode: 'done' }, { id: 'B', statusCode: 'do' }, { id: 'C', statusCode: 'todo' }];
  assert.deepStrictEqual(openChildren(children).map((c) => c.id), ['B', 'C']);
  assert.deepStrictEqual(openChildren(undefined), []);
});

test('collapsed EPICs are remembered and can be reopened', () => {
  const storage = fakeStorage();
  const collapsed = loadCollapsed(storage);
  toggleCollapsed(storage, collapsed, 'BT-1');
  assert.ok(loadCollapsed(storage).has('BT-1'));
  toggleCollapsed(storage, collapsed, 'BT-1');
  assert.strictEqual(loadCollapsed(storage).size, 0);
});

test('a broken saved value is treated as nothing collapsed', () => {
  assert.strictEqual(loadCollapsed(fakeStorage('{')).size, 0);
  assert.strictEqual(loadCollapsed(fakeStorage('{"a":1}')).size, 0);
});
