'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const publicDir = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(publicDir, 'style.css'), 'utf8');
const icon = fs.readFileSync(path.join(publicDir, 'icons', 'visibility.svg'), 'utf8');

test('BM-173: 表示設定はワークスペース側、列順は全体設定側に分かれている', () => {
  assert.match(html, /settings-column-visibility-group/);
  assert.match(html, /settings-column-visibility/);
  assert.match(html, /このワークスペースのみ保存/);
  assert.match(html, /メインボードの列の並び（全体共通）/);
  assert.match(app, /dashboard\.statusVisibility\./);
  assert.match(app, /projectFileMap/);
  assert.match(app, /if \(active === 'global'\) populateGlobalSettings\(\);\s*else populateColumnVisibility\(\);/);
});

test('BM-173: 目のアイコンで表示を切り替え、非表示列を設定から復活できる', () => {
  assert.match(html, /settings-columns-show-all/);
  assert.match(html, /settings-columns-reset-visibility/);
  assert.match(app, /column-visibility-btn/);
  assert.match(app, /data-visibility-toggle/);
  assert.match(app, /is-hidden/);
  assert.match(app, /hiddenIds\.has\(columnId\)\) hiddenIds\.delete\(columnId\);/);
  assert.match(app, /hiddenIds\.add\(columnId\);/);
  assert.match(css, /column-visibility-btn\.is-hidden::after/);
  assert.match(icon, /viewBox="0 -960 960 960"/);
});

test('BM-173: メインボードのステータスタイトルからも表示を切り替えられる', () => {
  assert.match(app, /board-column-visibility-btn/);
  assert.match(app, /columnVisibilityWorkspace = laneKey !== null \? laneKey : currentFilter/);
  assert.match(app, /toggleStatusColumnVisibility\(btn\.dataset\.workspace, btn\.dataset\.colId\)/);
  assert.match(css, /\.board-column-visibility-btn\s*\{/);
});

test('BM-173: 3列表示は狭幅でも横並びを維持し、560px未満で縦積みに戻る', () => {
  assert.match(app, /THREE_COLUMN_STACK_WIDTH = 560/);
  assert.match(app, /board-three-columns-narrow/);
  assert.match(app, /board-lane-three-columns-narrow/);
  assert.match(css, /\.board\.board-three-columns-narrow[\s\S]*?min-width: 160px/);
  assert.match(css, /\.column-compact[\s\S]*?min-width: 150px/);
  assert.match(css, /カードの文字が折り返して縦に伸びることは許容する/);
});

test('BM-173: 4列表示も700px超まで横並びを維持する', () => {
  assert.match(app, /FOUR_COLUMN_STACK_WIDTH = 700/);
  assert.match(app, /board-four-columns-narrow/);
  assert.match(app, /board-lane-four-columns-narrow/);
  assert.match(css, /\.board\.board-four-columns-narrow[\s\S]*?min-width: 160px/);
  assert.match(css, /\.board\.board-four-columns-narrow[\s\S]*?min-width: 140px/);
});

test('BM-173: 最低1列を表示し、ボード表示にも設定を反映する', () => {
  assert.match(app, /visibleCount <= 1/);
  assert.match(app, /visibleColumnsForBoard\(data, laneKey\)/);
  assert.match(app, /visibleColumnsForBoard\(data, null\)/);
  assert.match(app, /return visible\.length > 0 \? visible : data\.columns\.slice\(0, 1\)/);
});

test('BT-501: 非表示にした列は右端の帯として残り、クリックで設定画面なしに復活できる', () => {
  assert.match(app, /function hiddenColumnsForBoard\(data, laneKey\)/);
  assert.match(app, /function buildHiddenColumnDock\(data, laneKey\)/);
  // 一枚ボードとレーン表示の両方に帯を付ける
  assert.match(app, /buildHiddenColumnDock\(data, laneKey\)/);
  assert.match(app, /buildHiddenColumnDock\(data, null\)/);
  // クリックは既存のトグルを使う（保存先・最低1列の制約を共有する）
  assert.match(app, /hidden-column-strip/);
  assert.match(app, /toggleStatusColumnVisibility\(btn\.dataset\.workspace, btn\.dataset\.colId\)/);
  // ワークスペースが特定できないAll Projects横断では何も出さない
  assert.match(app, /if \(!workspace\) return \[\];/);
  assert.match(css, /\.hidden-column-dock\s*\{/);
  assert.match(css, /\.hidden-column-strip-label\s*\{[^}]*writing-mode: vertical-rl/);
});

test('BT-501: 帯は列数に数えず、縦積みでは横長バーに切り替わる', () => {
  assert.match(app, /querySelectorAll\(':scope > \.column'\)\.length/);
  assert.doesNotMatch(app, /directColumns\.children\.length/);
  assert.match(css, /html\[data-board-compact\] \.hidden-column-dock\s*\{/);
  assert.match(css, /\.board\.board-four-columns-narrow \.hidden-column-dock/);
});

test('BT-501: ヘッダーとレーンの目ボタンから「列の表示」メニューを開ける', () => {
  assert.match(html, /id="column-visibility-menu-btn"/);
  assert.match(html, /data-column-visibility-menu-trigger/);
  assert.match(app, /function openColumnVisibilityMenu\(anchorEl, workspace\)/);
  assert.match(app, /function renderColumnVisibilityMenu\(\)/);
  // ヘッダーはワークスペース選択中だけ出す(All Projectsではレーンのヘッダーに置く)
  assert.match(app, /btn\.hidden = !enabled;/);
  assert.match(app, /board-lane-colvis-btn/);
  assert.match(app, /openColumnVisibilityMenu\(colVisBtn, laneKey\)/);
  // ボードの再描画のたびにバッジ(非表示の数)を更新する
  assert.match(app, /updateColumnVisibilityMenuBtn\(data\);/);
  assert.match(css, /\.column-visibility-menu\s*\{[^}]*position: fixed/);
});

test('BT-501: メニューは既存のトグルを共有し、すべて表示・最低1列・Esc閉じに対応する', () => {
  assert.match(app, /toggleStatusColumnVisibility\(columnVisibilityMenuWorkspace, input\.dataset\.colId\)/);
  assert.match(app, /column-visibility-menu-all/);
  assert.match(app, /saveHiddenColumnIdsForWorkspace\(columnVisibilityMenuWorkspace, new Set\(\)\)/);
  assert.match(app, /const lastOne = visible && visibleCount <= 1;/);
  assert.match(app, /e\.key === 'Escape' && columnVisibilityMenuEl/);
});

test('BT-501: 1〜2列表示も、列の最小幅で収まる幅(400px超)まで横並びを維持する', () => {
  assert.match(app, /FEW_COLUMN_STACK_WIDTH = 400/);
  assert.match(app, /keepFewColumns = width > FEW_COLUMN_STACK_WIDTH && width <= 800/);
  assert.match(app, /\(flatColumnCount === 1 \|\| flatColumnCount === 2\) && keepFewColumns/);
  assert.match(app, /board-few-columns-narrow/);
  assert.match(app, /board-lane-few-columns-narrow/);
  assert.match(css, /html\.board-few-columns-narrow \.narrow-rail\s*\{\s*display: none;/);
  assert.match(css, /\.board\.board-few-columns-narrow[\s\S]*?min-width: 160px/);
  assert.match(css, /\.board\.lane-mode-active \.board-lane\.board-lane-few-columns-narrow \.board-columns/);
  // 横並びを維持する間は、非表示列の帯も縦帯のままにする
  assert.match(css, /\.board\.board-few-columns-narrow \.hidden-column-dock/);
});
