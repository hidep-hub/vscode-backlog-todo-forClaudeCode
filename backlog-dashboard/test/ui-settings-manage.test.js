'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const publicDir = path.join(__dirname, '..', 'public');
const read = (name) => fs.readFileSync(path.join(publicDir, name), 'utf8');
const html = read('index.html');
const app = read('app.js');
const tags = read('tags.js');
const categories = read('categories.js');

test('BT-558 設定画面にタグ管理(ワークスペース)とカテゴリ管理(全体設定)の置き場がある', () => {
  const globalTab = html.indexOf('id="settings-tab-global"');
  assert.ok(html.indexOf('id="settings-tag-manager"') < globalTab);
  assert.ok(html.indexOf('id="settings-category-manager"') > globalTab);
  assert.match(app, /renderSettingsTagManager\(settingsWorkspace\)/);
  assert.match(app, /active === 'global' && typeof renderSettingsCategoryManager === 'function'/);
});

test('BT-558 管理の中身はモーダルと設定画面で共用する', () => {
  for (const [source, Kind] of [[tags, 'Tag'], [categories, 'Category']]) {
    assert.match(source, new RegExp(`\\.tag-modal-content'\\)\\.appendChild\\(getOrCreate${Kind}Panel\\(\\)\\)`));
    assert.match(source, new RegExp(`\\.settings-manager-host'\\)\\.appendChild\\(getOrCreate${Kind}Panel\\(\\)\\)`));
  }
});

test('BT-558 描き直しで消えたボタンには位置を合わせず、詳細画面のボタンを探し直す', () => {
  assert.match(tags, /if \(!anchor\.isConnected\) return;/);
  assert.match(tags, /reanchor: \(\) => document\.querySelector\(`\.detail-tag-list\[data-task-id="\$\{taskId\}"\] \.detail-tag-add-btn`\)/);
  assert.match(categories, /reanchor: \(\) => document\.querySelector\(`\.detail-category-row\[data-task-id="\$\{taskId\}"\] \.detail-category-change-btn`\)/);
});
