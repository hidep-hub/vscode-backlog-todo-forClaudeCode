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

test('BT-549: 担当は最後に実行した人、無ければ作成者。完了と設定では出さない', () => {
  const mine = { origin: 'user', statusCode: 'todo' };
  assert.equal(logic.cardAvatarAgent(mine), 'user');
  assert.equal(logic.cardAvatarAgent(mine, { hideOwn: true }), null);
  assert.equal(logic.cardAvatarAgent(mine, { show: false }), null);
  assert.equal(logic.cardAvatarAgent({ ...mine, statusCode: 'done' }), null);
  assert.equal(logic.cardAvatarAgent({ ...mine, origin: 'claude' }, { hideOwn: true }), 'claude-code');
  const epic = { ...mine, children: [
    { lastAgentId: 'codex', lastRunAt: '2026-01-02T00:00:00Z' },
    { lastAgentId: 'kiro', lastRunAt: '2026-01-01T00:00:00Z' },
  ] };
  assert.equal(logic.cardAvatarAgent(epic, { hideOwn: true }), 'codex');
});

test('BT-549: 実行中はコメント行に日時と実行中を出し、コメントはツールチップに残す', () => {
  const info = logic.runningInfo({ running: true, children: [{ running: true, runningSince: '2026-01-02T03:04:00Z', agentId: 'codex' }] });
  assert.deepEqual(info, { since: '2026-01-02T03:04:00Z', agentId: 'codex' });
  const html = commentLogic.buildCardCommentHtml({ body: '前のコメント', createdAt: '2026-01-01T00:00:00Z', createdBy: 'user' }, new Date(), info);
  assert.ok(html.includes('01/02 12:04') && html.includes('>実行中<'));
  assert.ok(html.includes('前のコメント') && html.includes('comment-avatar-codex'));
});

test('BT-563: 表示形式ごとの設定。以前の全体オフは3形式へ引き継ぐ', () => {
  assert.deepEqual(logic.cardAvatarOptions({}), { card: true, mini: true, list: true, hideOwn: false });
  assert.deepEqual(logic.cardAvatarOptions({ cardAvatar: false }), { card: false, mini: false, list: false, hideOwn: false });
  assert.deepEqual(logic.cardAvatarOptions({ cardAvatarViews: { mini: false }, cardAvatarHideOwn: true }), { card: true, mini: false, list: true, hideOwn: true });
});
