'use strict';

// BT-504: 詳細モーダル右上の2ボタン(2ペイン切替・閉じる)が、縦積み時のタイトル部(sticky)に隠れないことを固定する静的テスト。
// 原因: 900px以下の縦積み(BT-494)で .detail-split-fixed が position:sticky; z-index:2 になり、z-index未指定のボタンが下に潜った。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// 改行をそろえ、コメント(中に { } や セレクタ風の文字が入る)を除いてから解析する
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8')
  .replace(/\r\n/g, '\n')
  .replace(/\/\*[\s\S]*?\*\//g, '');

// セレクタ(完全一致)に対応する宣言ブロックの本文を全て返す
function blocksOf(selector) {
  const bodies = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css)) !== null) {
    const selectors = m[1].split(',').map((s) => s.trim());
    if (selectors.includes(selector)) bodies.push(m[2]);
  }
  return bodies;
}

function zIndexOf(bodies) {
  const values = [];
  for (const body of bodies) {
    const z = body.match(/(?:^|[;\s])z-index:\s*(-?\d+)/);
    if (z) values.push(Number(z[1]));
  }
  return values;
}

test('BT-504: 縦積み時のタイトル部は sticky で z-index を持つ(前提の確認)', () => {
  const bodies = blocksOf('.detail-split-left > .detail-split-fixed').filter((b) => /position:\s*sticky/.test(b));
  assert.ok(bodies.length >= 1, '縦積み時のsticky定義が見つからない');
  assert.ok(zIndexOf(bodies).length >= 1);
});

test('BT-504: 2ペイン切替ボタンはタイトル部(sticky)より前面に置く', () => {
  const stickyMax = Math.max(...zIndexOf(blocksOf('.detail-split-left > .detail-split-fixed')));
  const btn = zIndexOf(blocksOf('.detail-layout-btn'));
  assert.ok(btn.length >= 1, '.detail-layout-btn に z-index がない');
  assert.ok(Math.max(...btn) > stickyMax, `切替ボタン(${btn})は sticky(${stickyMax})より大きい必要がある`);
});

test('BT-504: 縦積み時はスクロール領域を右上ボタン(上から12〜44px)の下から始め、スクロールバーの▲と被らせない', () => {
  // 900px以下の@media内で、詳細モーダルの上の余白をボタンの下端(44px)より広げている
  const media = css.match(/@media \(max-width: 900px\) \{([\s\S]*?)\n\}\n/);
  assert.ok(media, '900px以下の@mediaが見つからない');
  const pad = media[1].match(/\.modal-content\.detail-modal-content\s*\{[^}]*padding-top:\s*(\d+)px/);
  assert.ok(pad, '縦積み時の詳細モーダルに padding-top がない');
  assert.ok(Number(pad[1]) > 44, `padding-top(${pad[1]}px)がボタンの下端(44px)より大きい必要がある`);
  // 前提: ボタンは上から12px・高さ32px(=下端44px)
  assert.match(css, /\.detail-layout-btn\s*\{[^}]*top:\s*12px;[^}]*height:\s*32px/);
});

test('BT-504: 閉じるボタンも詳細モーダル内ではタイトル部(sticky)より前面に置く(共通クラスのため詳細モーダルに限定)', () => {
  const stickyMax = Math.max(...zIndexOf(blocksOf('.detail-split-left > .detail-split-fixed')));
  const close = zIndexOf(blocksOf('.modal-content.detail-modal-content > .modal-close'));
  assert.ok(close.length >= 1, '詳細モーダル内の .modal-close に z-index がない');
  assert.ok(Math.max(...close) > stickyMax);
  // 他のモーダルの×には影響させない
  assert.equal(zIndexOf(blocksOf('.modal-close')).length, 0, '.modal-close 自体には z-index を付けない');
});
