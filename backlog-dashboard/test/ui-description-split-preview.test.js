'use strict';

// BT-496: 説明欄の分割表示(編集 | ◫ | プレビュー)。ブラウザ実機で確認した挙動を、実装の要点で固定する静的テスト。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const publicDir = path.join(__dirname, '..', 'public');
const app = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8').replace(/\r\n/g, '\n'); // 作業ツリーがCRLFでも同じ判定になるよう正規化
const css = fs.readFileSync(path.join(publicDir, 'style.css'), 'utf8').replace(/\r\n/g, '\n');

// wireDescriptionPreview の本体だけを切り出す(次のトップレベル定義の手前まで)
function wireFunctionSource() {
  const start = app.indexOf('function wireDescriptionPreview(');
  assert.ok(start >= 0, 'wireDescriptionPreview が見つからない');
  const end = app.indexOf('\n}\n', start);
  assert.ok(end > start);
  return app.slice(start, end);
}

test('BT-496: 分割ボタンは split:true の入力欄(詳細編集・タスク追加)だけに出し、TIP編集には出さない', () => {
  assert.match(app, /wireDescriptionPreview\(descInput, \{ split: true \}\)/);
  assert.match(app, /wireDescriptionPreview\(addDescInput, \{ split: true \}\)/);
  assert.match(app, /wireDescriptionPreview\(descInput\); \/\/ BT-462\n/, 'TIPの編集は従来どおり分割なし');
  const src = wireFunctionSource();
  assert.match(src, /\$\{split \? `<button[^`]*data-mode="split"/);
  // タブの並びは 編集 → 分割 → プレビュー
  assert.ok(src.indexOf('data-mode="edit"') < src.indexOf('data-mode="split"'));
  assert.ok(src.indexOf('data-mode="split"') < src.indexOf('data-mode="preview"'));
});

test('BT-496: 分割モードの記憶はlocalStorageに「分割かどうか」だけ保存し、開き直しで復元する', () => {
  assert.match(app, /const DESC_SPLIT_MODE_KEY = 'descriptionSplitMode';/);
  const src = wireFunctionSource();
  assert.match(src, /saveDescriptionSplitPreferred\(wanted === 'split'\)/);
  assert.match(src, /textarea\.resetDescriptionPreview = \(\) => \{[\s\S]*?loadDescriptionSplitPreferred\(\)[\s\S]*?apply\(\{ force: true \}\)/);
});

test('BT-496: 幅が足りない(2ペイン・900px以下)間は分割を無効にして編集表示へ落とし、記憶は書き換えない', () => {
  assert.match(app, /const DESC_SPLIT_MIN_WIDTH = 760;/);
  assert.match(app, /const DESC_SPLIT_NARROW_QUERY = '\(max-width: 900px\)';/);
  const src = wireFunctionSource();
  assert.match(src, /splitBtn\.disabled = !splitOk/);
  assert.match(src, /const mode = \(wanted === 'split' && !splitOk\) \? 'edit' : wanted;/);
  assert.match(src, /new ResizeObserver\(/);
});

test('BT-496: 分割中は入力でプレビューを更新し、編集とプレビューのスクロールを比率で同期する', () => {
  const src = wireFunctionSource();
  assert.match(src, /textarea\.addEventListener\('input'/);
  assert.match(src, /\/```\\s\*mermaid\/i\.test\(textarea\.value\) \? 400 : 0/, 'mermaid図は入力が止まってから描く');
  assert.match(src, /textarea\.addEventListener\('scroll', \(\) => syncScroll\(textarea, pane\)\)/);
  assert.match(src, /pane\.addEventListener\('scroll', \(\) => syncScroll\(pane, textarea\)\)/);
  assert.match(src, /ignoreScrollOf/, '同期で動かした側のscrollイベントは無視して往復の揺れを防ぐ');
});

test('BT-496: プレビュー単独へ切り替える時は、pane を隠してから入力欄の高さを測る(分割からの切替で伸びない)', () => {
  const src = wireFunctionSource();
  const hideAndMeasure = src.indexOf('pane.hidden = true;\n      previewHeight = textarea.offsetHeight;');
  const hideTextarea = src.indexOf('textarea.hidden = isPreview;');
  assert.ok(hideAndMeasure > 0, 'pane を隠してから offsetHeight を測る');
  assert.ok(hideAndMeasure < hideTextarea, 'textarea を隠す前に測る(隠すと高さ0になる)');
});

test('BT-496: 分割中だけフォーム全体にクラスを付け、モーダル幅の拡張と右カラムの組み替えをCSSで行う', () => {
  const src = wireFunctionSource();
  assert.match(src, /group\.classList\.toggle\('desc-split-on', isSplit\)/);
  assert.match(src, /layout\.classList\.toggle\('desc-split-layout', isSplit\)/);
  // 右カラムは説明欄の下で4列
  assert.match(css, /\.detail-layout\.desc-split-layout > \.detail-side\s*\{[\s\S]*?grid-template-columns: repeat\(4, minmax\(0, 1fr\)\);/);
  assert.match(css, /\.detail-layout\.desc-split-layout\s*\{[^}]*flex-direction: column;/);
  // 説明欄は左右1:1で、どちらも同じ固定高(スクロール同期の前提)
  assert.match(css, /\.settings-group\.desc-split-on:has\(#edit-task-description\)[\s\S]*?grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(css, /\.settings-group\.desc-split-on > \.desc-preview-pane\s*\{[\s\S]*?height: var\(--desc-split-h\);[\s\S]*?resize: none;/);
});

test('BT-496: モーダル幅は分割中だけ広げ、EPIC編集(.modal-wide)と2ペイン表示(.detail-docked)は対象外', () => {
  assert.match(css, /\.modal-overlay:not\(\.detail-docked\) \.modal-content\.detail-modal-content:not\(\.modal-wide\):has\(\.desc-split-layout\)\s*\{\s*max-width: 1180px;/);
  assert.match(css, /\.add-task-modal\.add-task-form-wide:has\(\.desc-split-layout\)\s*\{\s*max-width: 1100px;/);
});
