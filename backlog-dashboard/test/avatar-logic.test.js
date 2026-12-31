// BT-548: アバターの定義と、位置・拡大の計算(public/avatar-logic.js)を検証する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const logic = require('../public/avatar-logic');
const commentLogic = require('../public/comment-logic');

test('差し替え画像は初期画像より優先し、未登録アクターはユーザーの画像になる', () => {
  logic.setCustomAvatars({});
  assert.deepEqual(logic.agentMeta('codex'), { label: 'Codex', icon: 'codex-icon.svg', custom: false });
  assert.equal(commentLogic.commentAgentMeta('user').icon, null);

  assert.equal(logic.setCustomAvatars({ codex: '/api/avatar/codex?v=1', user: '/api/avatar/user?v=2', x: 'y' }), true);
  assert.equal(logic.setCustomAvatars({ codex: '/api/avatar/codex?v=1', user: '/api/avatar/user?v=2' }), false);
  assert.equal(logic.agentMeta('codex').icon, '/api/avatar/codex?v=1');
  assert.deepEqual(logic.agentMeta('someone'), { label: 'someone', icon: '/api/avatar/user?v=2', custom: true });
  const html = commentLogic.buildCommentAuthorHtml('codex');
  assert.ok(html.includes('comment-avatar-custom') && !html.includes('comment-avatar-codex'), '差し替え画像にはAIの背景色を付けない');
  assert.ok(commentLogic.buildCommentAuthorHtml('user').includes('/api/avatar/user?v=2'));
  logic.setCustomAvatars({});
});

test('computePlacementは枠を覆う倍率を1とし、範囲外の移動と倍率を丸める', () => {
  const cover = logic.computePlacement({ w: 400, h: 200, stage: 200, zoom: 1, dx: 999, dy: 999 });
  assert.deepEqual([cover.width, cover.height, cover.dx, cover.dy, cover.x, cover.y], [400, 200, 100, 0, 0, 0]);
  const contain = logic.computePlacement({ w: 400, h: 200, stage: 200, zoom: 0.1 });
  assert.deepEqual([contain.zoom, contain.width, contain.height, contain.y], [0.5, 200, 100, 50]);
  assert.equal(logic.computePlacement({ w: 100, h: 100, stage: 200, zoom: 99 }).zoom, logic.MAX_ZOOM);
});
