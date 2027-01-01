'use strict';

// BT-498: ホーム画面(ワークスペースカード)の純粋ロジック(並び順・相対時間・カードHTML)の検証。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const homeLogic = require('../public/home-logic');

const ws = (file, updatedAt, extra = {}) => ({
  file, name: file.toUpperCase(), prefix: file.slice(0, 2).toUpperCase(), path: `C:\\work\\${file}`, summary: '',
  repoUrl: '', counts: { do: 0, ready: 0, todo: 0, done: 0 }, total: 0, updatedAt, pinned: false,
  running: [], runningTotal: 0, categories: [], ...extra,
});

test('splitWorkspaces: ピン行はピンした順、通常行は最終更新が新しい順(更新なしは最後)', () => {
  const overview = {
    workspaces: [ws('a', '2026-12-01T00:00:00Z'), ws('b', '2026-12-19T00:00:00Z'), ws('c', null), ws('d', '2026-12-10T00:00:00Z'), ws('e', null)],
    pinned: ['d', 'a', 'gone'],
  };
  const { pinned, others } = homeLogic.splitWorkspaces(overview);
  assert.deepEqual(pinned.map(w => w.file), ['d', 'a'], '存在しないピンは無視し、ピンした順');
  assert.deepEqual(others.map(w => w.file), ['b', 'c', 'e'], 'ピン留め分は通常行に重ねない。更新なしは名前順で最後');
});

test('formatRelativeTime: 相対表記と、1週間以上前の日付(JST)', () => {
  const now = Date.parse('2026-12-19T12:00:00Z');
  assert.equal(homeLogic.formatRelativeTime('2026-12-19T11:59:40Z', now), 'たった今');
  assert.equal(homeLogic.formatRelativeTime('2026-12-19T11:30:00Z', now), '30分前');
  assert.equal(homeLogic.formatRelativeTime('2026-12-19T09:00:00Z', now), '3時間前');
  assert.equal(homeLogic.formatRelativeTime('2026-12-17T12:00:00Z', now), '2日前');
  assert.equal(homeLogic.formatRelativeTime('2026-11-30T20:00:00Z', now), '2026-12-01', 'JSTでは翌日');
  assert.equal(homeLogic.formatRelativeTime(null, now), '');
});

test('buildCardHtml: 名前・prefix・概要・パス・件数・実行中・カテゴリ・最終更新を出し、HTMLをエスケープする', () => {
  const html = homeLogic.buildCardHtml(ws('alpha', '2026-12-19T11:00:00Z', {
    name: 'Al<pha>', summary: '概要&説明', repoUrl: 'https://example.com/repo', pinned: true,
    counts: { do: 2, ready: 0, todo: 5, done: 100 },
    running: [{ id: 'AL-001', title: 'タスク<1>', agentId: 'claude-code', parentId: null }], runningTotal: 7,
    categories: [{ name: '機能追加', color: '#3366cc', count: 4 }],
  }), {
    now: Date.parse('2026-12-19T12:00:00Z'),
    agentMeta: (id) => ({ label: id === 'claude-code' ? 'Claude Code' : id, icon: 'claude-icon.png' }),
    runningAvatar: (id) => `<span class="running-avatar" data-agent="${id}"></span>`,
    categoryBadge: (name, color) => `<span class="cat" data-color="${color}">${name}</span>`,
  });
  assert.match(html, /data-project="Al&lt;pha&gt;"/);
  assert.match(html, /class="home-card is-pinned"/);
  assert.match(html, />AL<\/span>/, 'prefix');
  assert.match(html, /概要&amp;説明/);
  assert.match(html, /C:\\work\\alpha/);
  assert.match(html, /<b>2<\/b><span>DO<\/span>/);
  assert.match(html, /home-count-ready is-zero/, '0件は薄く');
  assert.match(html, /AL-001/);
  assert.match(html, /タスク&lt;1&gt;/);
  assert.match(html, /class="running-avatar" data-agent="claude-code"/, '実行中のアクター');
  assert.match(html, /他 6 件が実行中/, '表示分を除いた件数');
  assert.match(html, /data-color="#3366cc">機能追加<\/span><span class="home-cat-count">4</);
  assert.match(html, /最終更新 1時間前/);
  assert.match(html, /href="https:\/\/example.com\/repo"/);
  assert.match(html, /data-pin-file="alpha" aria-pressed="true"/);
});

test('buildCardHtml: 概要・実行中・カテゴリが無いカードは、その枠を出さない', () => {
  const html = homeLogic.buildCardHtml(ws('beta', null));
  assert.match(html, /概要は未設定です/);
  assert.match(html, /更新なし/);
  assert.doesNotMatch(html, /home-card-running|home-card-cats|home-card-repo/);
});

test('buildCardHtml: http(s)以外のリポジトリURLはリンクにしない', () => {
  const html = homeLogic.buildCardHtml(ws('gamma', null, { repoUrl: 'javascript:alert(1)' }));
  assert.doesNotMatch(html, /home-card-repo|javascript:/);
});

test('buildStatsHtml: 全体の件数', () => {
  const html = homeLogic.buildStatsHtml({ do: 3, ready: 2, todo: 10, done: 500, total: 515, workspaces: 9, running: 1 });
  assert.match(html, /home-stat-do"><span class="home-stat-num">3</);
  assert.match(html, /<dt>ワークスペース<\/dt><dd>9<\/dd>/);
  assert.match(html, /<dt>実行中ワークスペース<\/dt><dd>1<\/dd>/);
  assert.match(html, /<dt>合計タスク数<\/dt><dd>515<\/dd>/);
});

test('件数の並びはTODO→READY→DO→DONE(全体の件数もワークスペースカードも同じ)', () => {
  const stats = homeLogic.buildStatsHtml({ do: 3, ready: 2, todo: 10, done: 500 });
  const statOrder = [...stats.matchAll(/home-stat home-stat-(\w+)/g)].map(m => m[1]);
  assert.deepEqual(statOrder, ['todo', 'ready', 'do', 'done']);

  const card = homeLogic.buildCardHtml({ file: 'a', name: 'A', prefix: 'A', counts: { do: 1, ready: 2, todo: 3, done: 4 } });
  const cardOrder = [...card.matchAll(/home-count home-count-(\w+)/g)].map(m => m[1]);
  assert.deepEqual(cardOrder, ['todo', 'ready', 'do', 'done']);
});

// --- BT-500: ブラウザの戻る/進む(履歴)対応 ---

test('makeNavState / isSameNavState: ホームのfilterは常に空で、同じ状態は同一とみなす', () => {
  assert.deepEqual(homeLogic.makeNavState('home', 'Alpha'), { bt: 'nav', mode: 'home', filter: '' });
  assert.deepEqual(homeLogic.makeNavState('board', 'Alpha'), { bt: 'nav', mode: 'board', filter: 'Alpha' });
  assert.equal(homeLogic.isSameNavState(homeLogic.makeNavState('board', 'Alpha'), homeLogic.makeNavState('board', 'Alpha')), true);
  assert.equal(homeLogic.isSameNavState(homeLogic.makeNavState('board', 'Alpha'), homeLogic.makeNavState('board', 'Beta')), false);
  assert.equal(homeLogic.isSameNavState(homeLogic.makeNavState('board', ''), homeLogic.makeNavState('home', '')), false, '全体ボードとホームは別');
  assert.equal(homeLogic.isSameNavState(null, homeLogic.makeNavState('home', '')), false, '状態の無いエントリは別');
});

test('resolveNavState: 本アプリの状態だけを復元し、存在しないワークスペースはホームにする', () => {
  const projects = ['Alpha', 'Beta'];
  assert.deepEqual(homeLogic.resolveNavState(homeLogic.makeNavState('home', ''), projects), { mode: 'home', filter: '' });
  assert.deepEqual(homeLogic.resolveNavState(homeLogic.makeNavState('board', 'Alpha'), projects), { mode: 'board', filter: 'Alpha' });
  assert.deepEqual(homeLogic.resolveNavState(homeLogic.makeNavState('board', ''), projects), { mode: 'board', filter: '' }, '全体ボード');
  assert.deepEqual(homeLogic.resolveNavState(homeLogic.makeNavState('board', 'Gone'), projects), { mode: 'home', filter: '' }, '削除されたワークスペース');
  assert.equal(homeLogic.resolveNavState(null, projects), null);
  assert.equal(homeLogic.resolveNavState({ foo: 1 }, projects), null, '他のコードが積んだ状態は無視');
  assert.equal(homeLogic.resolveNavState({ bt: 'nav', mode: 'board', filter: 1 }, projects), null, '壊れた状態');
});

// BT-512: リスト(表)表示の並び順・絞り込み・行HTML
const listFixtures = () => [
  ws('beta', '2026-12-10T00:00:00Z', { summary: '社内ツール', counts: { do: 1, ready: 0, todo: 2, done: 3 }, categories: [{ name: '調査', count: 1 }] }),
  ws('alpha', '2026-12-25T00:00:00Z', { counts: { do: 0, ready: 0, todo: 9, done: 0 }, categories: [{ name: '機能追加', count: 2 }] }),
  ws('gamma', null),
];
const files = (list) => list.map(w => w.file);

test('sortWorkspaces: 既定は最終更新の新しい順。値の無いものは昇順でも最後', () => {
  assert.deepEqual(files(homeLogic.sortWorkspaces(listFixtures())), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(files(homeLogic.sortWorkspaces(listFixtures(), { key: 'updated', dir: 'asc' })), ['beta', 'alpha', 'gamma']);
  assert.deepEqual(files(homeLogic.sortWorkspaces(listFixtures(), { key: 'todo', dir: 'desc' })), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(files(homeLogic.sortWorkspaces(listFixtures(), { key: 'name', dir: 'desc' })), ['gamma', 'beta', 'alpha']);
});

test('nextSort / normalizeSort: 同じ列は反転、不正な保存値は既定に戻す', () => {
  assert.deepEqual(homeLogic.nextSort({ key: 'name', dir: 'asc' }, 'name'), { key: 'name', dir: 'desc' });
  assert.deepEqual(homeLogic.nextSort({ key: 'name', dir: 'asc' }, 'done'), { key: 'done', dir: 'desc' });
  assert.deepEqual(homeLogic.nextSort({ key: 'done', dir: 'desc' }, 'prefix'), { key: 'prefix', dir: 'asc' });
  assert.deepEqual(homeLogic.normalizeSort({ key: 'x', dir: 'asc' }), { key: 'updated', dir: 'desc' });
});

test('filterWorkspaces: 名前・prefix・概要(全角半角を無視)、カテゴリ、最終更新の日数', () => {
  const now = Date.parse('2026-12-26T00:00:00Z');
  const run = (filter) => files(homeLogic.filterWorkspaces(listFixtures(), filter, now));
  assert.deepEqual(run({}), ['beta', 'alpha', 'gamma']);
  assert.deepEqual(run({ text: 'ＡＬ' }), ['alpha']);
  assert.deepEqual(run({ text: '社内' }), ['beta']);
  assert.deepEqual(run({ category: '機能追加' }), ['alpha']);
  assert.deepEqual(run({ days: 7 }), ['alpha']);
  assert.deepEqual(run({ days: 30 }), ['beta', 'alpha']);
  assert.deepEqual(homeLogic.collectCategoryNames(listFixtures()).sort(), ['機能追加', '調査'].sort());
});

test('buildListHtml: 行・並び順の表示・エスケープ・0件の案内', () => {
  const html = homeLogic.buildListHtml([ws('a', null, { name: 'A<b>' })], { key: 'name', dir: 'asc' });
  assert.match(html, /data-project="A&lt;b&gt;"/);
  assert.match(html, /home-col-name" aria-sort="ascending"/);
  assert.match(html, /data-pin-file="a" aria-pressed="false"/);
  const pinned = homeLogic.buildListHtml([ws('p', null, { pinned: true })], null);
  assert.match(pinned, /home-card-pin is-pinned" data-pin-file="p" aria-pressed="true"/, 'ピン留めも一覧に出し、状態を示す');
  assert.match(homeLogic.buildListHtml([], null), /条件に合うワークスペースはありません/);
});
