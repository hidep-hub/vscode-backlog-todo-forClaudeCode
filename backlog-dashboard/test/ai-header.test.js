// BT-560: AIの追記ヘッダの組み立てと、外部へ送る時の短縮を検証する。

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { AI_LABELS, buildAiHeader, shortenAiHeaders } = require('../db/ai-header');
const { DEFAULT_ICONS } = require('../avatars-api');
const avatarLogic = require('../public/avatar-logic');
const attachmentLogic = require('../public/attachment-logic');

const now = new Date('2026-12-31T14:50:05.000Z');

test('builds the header in JST with session and location', () => {
  assert.equal(
    buildAiHeader({ actor: 'claude-code', session: { name: 'fix_bug', id: 'abc-1' }, location: 'c:\\dev\\.wt', now }),
    ['---', '> ![Claude Code](/api/avatar/claude-code) Claude Code', '> セッション: fix\\_bug : `abc-1`',
      '> 日付: 2026-12-31-23:50:05', '> 場所: `c:\\dev\\.wt`'].join('\n'),
  );
});

test('omits unknown lines and rejects invalid values', () => {
  const header = buildAiHeader({ actor: 'codex', now });
  assert.ok(!header.includes('セッション') && !header.includes('場所'));
  assert.ok(buildAiHeader({ actor: 'codex', session: { id: 'x\ny' }, now }).includes('> セッション: `x y`'));
  for (const bad of [{ session: 'abc' }, { session: { id: 1 } }, { location: 'a'.repeat(501) }]) {
    assert.throws(() => buildAiHeader({ actor: 'codex', now, ...bad }), e => e.code === 'invalid_header');
  }
});

test('shortens headers to the AI name and date for external services', () => {
  const header = buildAiHeader({ actor: 'kiro', session: { name: 'n', id: 'secret-id' }, location: 'c:\\secret', now });
  const text = `前の説明\n\n${header}\n\n本文\n> 引用はそのまま\n\n${header}\n\n続き`;
  assert.equal(
    shortenAiHeaders(text.replace(/\n/g, '\r\n')),
    '前の説明\n\n---\n> Kiro (2026-12-31)\n\n本文\n> 引用はそのまま\n\n---\n> Kiro (2026-12-31)\n\n続き',
  );
  assert.equal(shortenAiHeaders(null), '');
});

test('labels, default icons and renderable URLs match the UI definitions', () => {
  for (const id of avatarLogic.AGENT_IDS) {
    assert.equal(DEFAULT_ICONS[id], avatarLogic.agentMeta(id).icon);
    assert.ok(attachmentLogic.isAvatarImageUrl(`/api/avatar/${id}`));
    if (id !== 'user') assert.equal(AI_LABELS[id], avatarLogic.agentMeta(id).label);
  }
  assert.ok(!attachmentLogic.isAvatarImageUrl('https://example.com/api/avatar/kiro'));
});
