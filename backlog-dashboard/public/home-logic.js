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
    const runningAvatar = ctx.runningAvatar || (() => ''); // BT-564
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
          + runningAvatar(r.agentId || 'user')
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

  // --- リスト(表)表示 (BT-512) ---
  // 対象はピン留めを含む全ワークスペース(カード表示の通常区画はピン留め以外)。列の定義・絞り込み・並べ替え・行HTMLをここに置く。
  const LIST_COLUMNS = [
    { key: 'name', label: '名前', type: 'text' },
    { key: 'prefix', label: 'prefix', type: 'text' },
    { key: 'category', label: 'カテゴリ', type: 'text' },
    ...STATUS_CHIPS.map(({ code, label }) => ({ key: code, label, type: 'number' })),
    { key: 'running', label: '実行中', type: 'number' },
    { key: 'updated', label: '最終更新', type: 'date' },
  ];
  const DEFAULT_SORT = { key: 'updated', dir: 'desc' };

  /** 保存された並び順を検証する。不正なら既定(最終更新の新しい順)。 */
  function normalizeSort(sort) {
    const valid = !!sort && LIST_COLUMNS.some(c => c.key === sort.key) && (sort.dir === 'asc' || sort.dir === 'desc');
    return valid ? { key: sort.key, dir: sort.dir } : { ...DEFAULT_SORT };
  }

  /** 列見出しを押した後の並び順。同じ列なら昇順/降順を反転し、別の列なら文字は昇順、件数と日時は降順から始める。 */
  function nextSort(current, key) {
    if (current && current.key === key) return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' };
    const column = LIST_COLUMNS.find(c => c.key === key);
    return { key, dir: column && column.type === 'text' ? 'asc' : 'desc' };
  }

  function sortValue(ws, key) {
    if (key === 'name') return ws.name || '';
    if (key === 'prefix') return ws.prefix || '';
    if (key === 'category') return (ws.categories && ws.categories[0] && ws.categories[0].name) || '';
    if (key === 'running') return ws.runningTotal || 0;
    if (key === 'updated') return ws.updatedAt || '';
    return (ws.counts && ws.counts[key]) || 0;
  }

  /** 値の無いもの(カテゴリなし・更新なし)は昇順/降順のどちらでも最後。同じ値は名前順。 */
  function sortWorkspaces(list, sort) {
    const { key, dir } = normalizeSort(sort);
    const sign = dir === 'asc' ? 1 : -1;
    const compareText = (a, b) => a.localeCompare(b, 'ja', { sensitivity: 'base', numeric: true });
    return [...(list || [])].sort((a, b) => {
      const x = sortValue(a, key);
      const y = sortValue(b, key);
      if ((x === '') !== (y === '')) return x === '' ? 1 : -1;
      const diff = typeof x === 'number' ? x - y : compareText(x, y);
      return diff !== 0 ? diff * sign : compareText(a.name, b.name);
    });
  }

  /**
   * @param {object[]} list
   * @param {{text?: string, category?: string, days?: number|string}} [filter]
   *   text: 名前・prefix・概要の部分一致 / category: そのカテゴリを使っている / days: 最終更新がN日以内(0は指定なし)
   */
  function filterWorkspaces(list, filter = {}, now = Date.now()) {
    const fold = (value) => String(value || '').normalize('NFKC').toLowerCase();
    const text = fold(filter.text).trim();
    const days = Number(filter.days) || 0;
    return (list || []).filter(ws => {
      if (text && ![ws.name, ws.prefix, ws.summary].some(v => fold(v).includes(text))) return false;
      if (filter.category && !(ws.categories || []).some(c => c.name === filter.category)) return false;
      if (days > 0 && !(ws.updatedAt && now - Date.parse(ws.updatedAt) <= days * 86400 * 1000)) return false;
      return true;
    });
  }

  /** 絞り込みの選択肢: 一覧で使われているカテゴリ名(重複なし・名前順)。 */
  function collectCategoryNames(list) {
    const names = new Set();
    for (const ws of list || []) for (const c of ws.categories || []) names.add(c.name);
    return [...names].sort((a, b) => a.localeCompare(b, 'ja'));
  }

  function buildListHtml(list, sort, ctx = {}) {
    const esc = ctx.escapeHtml || defaultEscape;
    const categoryBadge = ctx.categoryBadge || ((name) => `<span class="tag-chip">${esc(name)}</span>`);
    const now = ctx.now || Date.now();
    const current = normalizeSort(sort);
    const runningAvatar = ctx.runningAvatar || (() => ''); // BT-564

    const headHtml = LIST_COLUMNS.map(({ key, label, type }) => {
      const active = current.key === key;
      const ariaSort = active ? (current.dir === 'asc' ? 'ascending' : 'descending') : 'none';
      const mark = active ? (current.dir === 'asc' ? '▲' : '▼') : '';
      return `<th scope="col" class="home-col-${key}${type === 'number' ? ' is-number' : ''}" aria-sort="${ariaSort}">`
        + `<button type="button" class="home-sort-btn" data-sort="${key}">${label}<span class="home-sort-mark" aria-hidden="true">${mark}</span></button></th>`;
    }).join('');

    const rowsHtml = sortWorkspaces(list, current).map(ws => {
      const counts = STATUS_CHIPS.map(({ code }) => {
        const n = (ws.counts && ws.counts[code]) || 0;
        return `<td class="is-number home-count home-count-${code}${n === 0 ? ' is-zero' : ''}"><b>${n}</b></td>`;
      }).join('');
      const categories = (ws.categories || [])
        .map(c => `<span class="home-cat">${categoryBadge(c.name, c.color, { small: true })}<span class="home-cat-count">${c.count}</span></span>`).join('');
      const runningTitle = (ws.running || []).map(r => `${r.id} ${r.title}`).join('\n');
      const running = ws.runningTotal
        ? `<span class="home-list-running" title="${esc(runningTitle)}">${runningAvatar(((ws.running || [])[0] || {}).agentId || 'user')}${esc(ws.runningTotal)}</span>`
        : '';
      return `<tr class="home-row" data-project="${esc(ws.name)}" tabindex="0" title="${esc(ws.summary || `${ws.name} のボードを開く`)}">`
        + `<td class="home-col-pin"><button type="button" class="home-card-pin${ws.pinned ? ' is-pinned' : ''}" data-pin-file="${esc(ws.file)}" aria-pressed="${ws.pinned ? 'true' : 'false'}" title="${ws.pinned ? 'ピン留めを外す' : 'ピン留めする'}"><span class="material-icon icon-keep"></span></button></td>`
        + `<td class="home-col-name"><span class="home-name-text">${esc(ws.name)}</span><span class="home-card-badge home-name-prefix">${esc(ws.prefix)}</span></td>`
        + `<td class="home-col-prefix"><span class="home-card-badge">${esc(ws.prefix)}</span></td>`
        + `<td class="home-col-category"><div class="home-card-cats">${categories}</div></td>`
        + counts
        + `<td class="is-number">${running}</td>`
        + `<td class="home-col-updated" title="${esc(ws.updatedAt || '')}">${esc(formatRelativeTime(ws.updatedAt, now) || '更新なし')}</td>`
        + `</tr>`;
    }).join('');

    return `<table class="home-table"><thead><tr><th scope="col" class="home-col-pin" aria-label="ピン留め"></th>${headHtml}</tr></thead>`
      + `<tbody>${rowsHtml}</tbody></table>`
      + (rowsHtml ? '' : `<p class="home-list-empty">条件に合うワークスペースはありません</p>`);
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

  return {
    splitWorkspaces, formatRelativeTime, buildCardHtml, buildStatsHtml, makeNavState, isSameNavState, resolveNavState, STATUS_CHIPS,
    normalizeSort, nextSort, sortWorkspaces, filterWorkspaces, collectCategoryNames, buildListHtml, LIST_COLUMNS,
  };
});
