(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.homeLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // BT-498: ホーム画面(ワークスペースカード)の純粋ロジック。DOM操作はapp.js側に置き、ここは
  // node --testで単体テストできるよう「データ → 並び順 / HTML文字列」の関数だけにする(tag-logic.jsと同じ構成)。

  // BT-510: 件数の並びはTODO→READY→DO→DONE(ボードの列と同じ流れ)。ワークスペースカードと「全体の件数」で共有する
  const STATUS_CHIPS = [
    { code: 'todo', label: 'TODO' },
    { code: 'ready', label: 'READY' },
    { code: 'do', label: 'DO' },
    { code: 'done', label: 'DONE' },
  ];

  function defaultEscape(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /**
   * ピン留め行(overview.pinnedの順)と、通常行(最終更新が新しい順。更新日時の無いものは最後、同点は名前順)に分ける。
   * ピン留めしたものは通常行に重ねて出さない。
   * @param {{workspaces: object[], pinned?: string[]}} overview
   */
  function splitWorkspaces(overview) {
    const workspaces = (overview && overview.workspaces) || [];
    const pinnedFiles = (overview && overview.pinned) || [];
    const byFile = new Map(workspaces.map(w => [w.file, w]));
    const pinned = pinnedFiles.map(file => byFile.get(file)).filter(Boolean);
    const pinnedSet = new Set(pinned.map(w => w.file));
    const others = workspaces.filter(w => !pinnedSet.has(w.file)).sort((a, b) => {
      if (a.updatedAt && b.updatedAt && a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
      if (!!a.updatedAt !== !!b.updatedAt) return a.updatedAt ? -1 : 1;
      return a.name.localeCompare(b.name, 'ja', { sensitivity: 'base' });
    });
    return { pinned, others };
  }

  /** 「3時間前」のような相対表記。1週間以上前は日付(YYYY-MM-DD)にする。 */
  function formatRelativeTime(iso, now = Date.now()) {
    if (!iso) return '';
    const then = Date.parse(iso);
    if (Number.isNaN(then)) return '';
    const sec = Math.max(0, Math.floor((now - then) / 1000));
    if (sec < 60) return 'たった今';
    if (sec < 3600) return `${Math.floor(sec / 60)}分前`;
    if (sec < 86400) return `${Math.floor(sec / 3600)}時間前`;
    if (sec < 7 * 86400) return `${Math.floor(sec / 86400)}日前`;
    return new Date(then + 9 * 3600 * 1000).toISOString().slice(0, 10); // JSTの日付
  }

  /**
   * ワークスペース1枚分のカードHTML。
   * @param {object} ws - overview.workspaces[]の1件
   * @param {{escapeHtml?: Function, agentMeta?: Function, categoryBadge?: Function, now?: number}} [ctx]
   */
  function buildCardHtml(ws, ctx = {}) {
    const esc = ctx.escapeHtml || defaultEscape;
    const agentMeta = ctx.agentMeta || ((id) => ({ label: id || 'User', icon: 'icons/person.svg' }));
    const categoryBadge = ctx.categoryBadge || ((name) => `<span class="tag-chip">${esc(name)}</span>`);
    const now = ctx.now || Date.now();

    const countsHtml = STATUS_CHIPS.map(({ code, label }) => {
      const n = ws.counts ? ws.counts[code] || 0 : 0;
      return `<span class="home-count home-count-${code}${n === 0 ? ' is-zero' : ''}" title="${label} ${n}件"><b>${n}</b><span>${label}</span></span>`;
    }).join('');

    const running = ws.running || [];
    const hiddenRunning = Math.max(0, (ws.runningTotal || 0) - running.length);
    const runningHtml = running.length === 0 ? '' : `<ul class="home-card-running" aria-label="実行中のタスク">${
      running.map(r => {
        const meta = agentMeta(r.agentId || 'user');
        return `<li class="home-running-item" title="${esc(r.id)} ${esc(r.title)}（${esc(meta.label)}）">`
          + `<span class="running-spinner"></span>`
          + `<img class="home-running-agent" src="${esc(meta.icon)}" alt="${esc(meta.label)}">`
          + `<span class="home-running-id">${esc(r.id)}</span><span class="home-running-title">${esc(r.title)}</span></li>`;
      }).join('')
    }${hiddenRunning > 0 ? `<li class="home-running-more">他 ${hiddenRunning} 件が実行中</li>` : ''}</ul>`;

    const categoriesHtml = (ws.categories || []).length === 0 ? '' : `<div class="home-card-cats">${
      ws.categories.map(c => `<span class="home-cat">${categoryBadge(c.name, c.color, { small: true })}<span class="home-cat-count">${c.count}</span></span>`).join('')
    }</div>`;

    const updated = formatRelativeTime(ws.updatedAt, now);
    const repoHtml = ws.repoUrl && /^https?:\/\//i.test(ws.repoUrl)
      ? `<a class="home-card-repo" href="${esc(ws.repoUrl)}" target="_blank" rel="noopener noreferrer" title="リポジトリを開く: ${esc(ws.repoUrl)}"><span class="material-icon icon-link"></span></a>`
      : '';

    return `<article class="home-card${ws.pinned ? ' is-pinned' : ''}" data-file="${esc(ws.file)}" data-project="${esc(ws.name)}" tabindex="0" role="link" title="${esc(ws.name)} のボードを開く">`
      + `<header class="home-card-head"><span class="home-card-name">${esc(ws.name)}</span>`
      + `<span class="home-card-badge" title="タスクIDの接頭辞">${esc(ws.prefix)}</span>`
      + `<button type="button" class="home-card-pin${ws.pinned ? ' is-pinned' : ''}" data-pin-file="${esc(ws.file)}" aria-pressed="${ws.pinned ? 'true' : 'false'}" title="${ws.pinned ? 'ピン留めを外す' : 'ピン留めする'}"><span class="material-icon icon-keep"></span></button></header>`
      + (ws.summary
        ? `<p class="home-card-summary">${esc(ws.summary)}</p>`
        : `<p class="home-card-summary is-empty">概要は未設定です</p>`)
      + (ws.path ? `<div class="home-card-path" title="${esc(ws.path)}">${esc(ws.path)}</div>` : '')
      + `<div class="home-card-counts">${countsHtml}</div>`
      + runningHtml + categoriesHtml
      + `<footer class="home-card-foot"><span class="home-card-updated" title="${esc(ws.updatedAt || '')}">${updated ? `最終更新 ${esc(updated)}` : '更新なし'}</span>${repoHtml}</footer>`
      + `</article>`;
  }

  /** 左ペインの「全体の件数」。 */
  function buildStatsHtml(totals, escapeHtml) {
    const esc = escapeHtml || defaultEscape;
    const t = totals || {};
    const rows = STATUS_CHIPS.map(({ code, label }) =>
      `<div class="home-stat home-stat-${code}"><span class="home-stat-num">${esc(t[code] || 0)}</span><span class="home-stat-label">${label}</span></div>`).join('');
    return `<div class="home-stats-grid">${rows}</div>`
      + `<dl class="home-stats-meta"><div><dt>ワークスペース</dt><dd>${esc(t.workspaces || 0)}</dd></div>`
      + `<div><dt>実行中ワークスペース</dt><dd>${esc(t.running || 0)}</dd></div>`
      + `<div><dt>合計タスク数</dt><dd>${esc(t.total || 0)}</dd></div></dl>`;
  }

  // --- 戻る/進む(ブラウザの履歴)対応 (BT-500) ---
  // ホームとボードの切り替えは画面内の状態だけで行うため、切り替えのたびに履歴へ状態(表示モードとワークスペース)を積み、
  // 戻る/進むでその状態へ復元する。URLは変えない(?workspace=はVS Codeなどから開く時の指定のため)。

  /** 履歴エントリに持たせる表示状態。ホームのfilterは常に''。 */
  function makeNavState(mode, filter) {
    return { bt: 'nav', mode, filter: mode === 'home' ? '' : (filter || '') };
  }

  /** 同じ表示状態か(同じ状態を二重に積まないため)。 */
  function isSameNavState(a, b) {
    return !!a && !!b && a.bt === 'nav' && b.bt === 'nav' && a.mode === b.mode && (a.filter || '') === (b.filter || '');
  }

  /**
   * 履歴エントリの状態を検証して、復元する表示を返す。
   * 本アプリの状態でなければnull(復元しない)。存在しないワークスペースを指す場合はホームにする。
   * @returns {{mode: 'home'|'board', filter: string}|null}
   */
  function resolveNavState(state, projects) {
    if (!state || state.bt !== 'nav') return null;
    if (state.mode === 'home') return { mode: 'home', filter: '' };
    if (state.mode !== 'board' || typeof state.filter !== 'string') return null;
    if (state.filter && !(projects || []).includes(state.filter)) return { mode: 'home', filter: '' };
    return { mode: 'board', filter: state.filter };
  }

  return { splitWorkspaces, formatRelativeTime, buildCardHtml, buildStatsHtml, makeNavState, isSameNavState, resolveNavState, STATUS_CHIPS };
});
