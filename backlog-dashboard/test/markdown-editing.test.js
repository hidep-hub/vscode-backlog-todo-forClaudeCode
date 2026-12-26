'use strict';
// BT-536: 説明欄のスマートインデントと自動箇条書き(public/markdown-editing.js)を検証する。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { enterEdit, tabEdit } = require('../public/markdown-editing');

// '|' がカーソル。2つあれば選択範囲
function parse(marked) {
  const selStart = marked.indexOf('|');
  const rest = marked.slice(0, selStart) + marked.slice(selStart + 1);
  const second = rest.indexOf('|');
  if (second < 0) return [rest, selStart, selStart];
  return [rest.slice(0, second) + rest.slice(second + 1), selStart, second];
}
function show(value, edit) {
  if (!edit) return null;
  const next = value.slice(0, edit.start) + edit.text + value.slice(edit.end);
  const head = next.slice(0, edit.selStart);
  if (edit.selStart === edit.selEnd) return `${head}|${next.slice(edit.selStart)}`;
  return `${head}|${next.slice(edit.selStart, edit.selEnd)}|${next.slice(edit.selEnd)}`;
}
const enter = (marked) => { const [v, s, e] = parse(marked); return show(v, enterEdit(v, s, e)); };
const tab = (marked, shift = false) => { const [v, s, e] = parse(marked); return show(v, tabEdit(v, s, e, shift)); };

test('Enter continues bullet, ordered and checkbox items at the same depth', () => {
  assert.strictEqual(enter('- a|'), '- a\n- |');
  assert.strictEqual(enter('  * a|'), '  * a\n  * |');
  assert.strictEqual(enter('+ a|'), '+ a\n+ |');
  assert.strictEqual(enter('9. a|'), '9. a\n10. |');
  assert.strictEqual(enter('1) a|'), '1) a\n2) |');
  assert.strictEqual(enter('- [x] a|'), '- [x] a\n- [ ] |');
  assert.strictEqual(enter('- ab|cd\n- e'), '- ab\n- |cd\n- e');
});

test('Enter on an empty item goes up one level, then leaves the list', () => {
  assert.strictEqual(enter('- a\n  - |'), '- a\n- |');
  assert.strictEqual(enter('1. a\n   - |'), '1. a\n2. |');
  assert.strictEqual(enter('- a\n- |'), '- a\n|');
  assert.strictEqual(enter('- [ ] |'), '|');
});

test('Enter keeps indentation on plain lines and inside code fences', () => {
  assert.strictEqual(enter('  abc|'), '  abc\n  |');
  assert.strictEqual(enter('```\n  - a|\n```'), '```\n  - a\n  |\n```');
  assert.strictEqual(enter('```\nx\n```\n- a|'), '```\nx\n```\n- a\n- |');
});

test('an unclosed or inline ``` above does not stop list editing', () => {
  assert.strictEqual(enter('```\n1. a\n5. ss|'), '```\n1. a\n5. ss\n6. |');
  assert.strictEqual(enter('```code```\n- a|'), '```code```\n- a\n- |');
  assert.strictEqual(enter('```\nx\n```js\n  - a|'), '```\nx\n```js\n  - a\n  - |');
  assert.strictEqual(tab('```\n- a\n- b|'), '```\n- a\n  - b|');
});

test('Enter is left to the browser when there is nothing to continue', () => {
  assert.strictEqual(enter('abc|'), null);
  assert.strictEqual(enter('|'), null);
  assert.strictEqual(enter('\n|'), null);
  assert.strictEqual(enter('|\n- a'), null);
  assert.strictEqual(enter('|- a'), null);
  assert.strictEqual(enter('- - -|'), null);
  assert.strictEqual(enter('-a|'), null);
  assert.strictEqual(enter('- |a|'), null);
});

test('Tab indents a list item to the content column of its previous sibling', () => {
  assert.strictEqual(tab('- a\n- b|'), '- a\n  - b|');
  assert.strictEqual(tab('1. a\n2. b|'), '1. a\n   1. b|');
  assert.strictEqual(tab('1. a\n   1. b\n2. c|'), '1. a\n   1. b\n   2. c|');
  assert.strictEqual(tab('|- a'), '  |- a');
});

test('Shift+Tab returns to the parent level and continues its numbering', () => {
  assert.strictEqual(tab('- a\n  - b|', true), '- a\n- b|');
  assert.strictEqual(tab('1. a\n   1. b|', true), '1. a\n2. b|');
  assert.strictEqual(tab('- a|', true), '- a|'); // 浅くできない時も、フォーカスは動かさない
});

test('Tab moves every selected line and keeps their relative depth', () => {
  assert.strictEqual(tab('- a\n|- b\n  - c|\n- d'), '- a\n|  - b\n    - c|\n- d');
  assert.strictEqual(tab('- a\n|  - b\n    - c|', true), '- a\n|- b\n  - c|');
  assert.strictEqual(tab('- a\n|- b\n|- c'), '- a\n|  - b\n|- c');
});

test('Tab is left to the browser outside lists so focus can still move', () => {
  assert.strictEqual(tab('abc|'), null);
  assert.strictEqual(tab('|'), null);
  assert.strictEqual(tab('```\n- a|\n```'), null);
});

test('the module is loaded before app.js and wired to every description textarea', () => {
  const publicDir = path.join(__dirname, '..', 'public');
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
  const at = html.indexOf('<script src="markdown-editing.js"></script>');
  assert.ok(at >= 0 && at < html.indexOf('<script src="app.js">'));
  assert.match(app, /markdownEditing\.wire\(textarea\); \/\/ BT-536/);
});
