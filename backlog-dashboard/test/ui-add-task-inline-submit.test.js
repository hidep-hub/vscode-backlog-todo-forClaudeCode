'use strict';

// BT-526: 登録フォームのタイトル欄の横にある追加ボタンの画面配線を固定する静的テスト。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const publicDir = path.join(__dirname, '..', 'public');
const read = (name) => fs.readFileSync(path.join(publicDir, name), 'utf8').replace(/\r\n/g, '\n');
const app = read('app.js');
const css = read('style.css');

test('inline submit button follows the title input so Tab reaches it', () => {
  assert.match(app, /<input type="text" id="add-task-title"[^>]*>\n\s+<button type="button" class="add-task-submit" id="add-task-submit-inline">追加<\/button>/);
  assert.match(app, /#add-task-submit-inline'\)\.addEventListener\('click', submitAddTask\)/);
});

test('both submit buttons share the disabled and sending state', () => {
  assert.match(app, /querySelectorAll\('#add-task-submit, #add-task-submit-inline'\)/);
  assert.match(app, /addSubmitButtons\(form\)\.forEach\(\(btn\) => \{ btn\.disabled = true; btn\.textContent = '追加中\.\.\.'; \}\)/);
});

test('Enter on the title ignores IME composition', () => {
  assert.match(app, /if \(e\.key === 'Enter' && !e\.isComposing && isSmartAddEnabled\(\)\) submitAddTask\(\)/);
});

test('inline button stretches to the input height', () => {
  assert.match(css, /\.add-task-title-row \{[^}]*align-items: stretch/);
});

test('edit form has the same inline button and Enter behaviour', () => {
  assert.match(app, /<input type="text" id="edit-task-title"[^>]*>\n\s+<button type="button" class="add-task-submit" id="edit-task-save-inline">保存<\/button>/);
  assert.match(app, /inlineSaveBtn\.addEventListener\('click', \(\) => saveBtn\.click\(\)\)/);
  assert.match(app, /if \(e\.key === 'Enter' && !e\.isComposing && isSmartAddEnabled\(\)\) saveBtn\.click\(\)/);
  assert.match(app, /inlineSaveBtn\.disabled = saveBtn\.disabled/);
});

test('smart add is a global setting that defaults to on', () => {
  assert.match(read('index.html'), /id="settings-tab-global"[\s\S]*?<input type="checkbox" id="settings-smart-add">/);
  assert.match(app, /return loadSettings\(\)\.smartAdd !== false;/);
  assert.match(app, /settings\.smartAdd = settingsSmartAddEl\.checked;/);
});
