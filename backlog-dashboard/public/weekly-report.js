// 週報(BT-291)。履歴画面の「タイムライン/グラフ/週報」タブの1つとして、履歴ダイアログの中に埋め込む。
// 左: 期間・ワークスペース・ステータス・列・書式(編集可) / 右: Markdownのプレビューと、編集できる生Markdown。
// 集計とMarkdown生成はサーバー(/api/weekly-report-*)側。ここは入力の収集と表示だけを行う。

let weeklyPaneEl = null; // 週報ペインのルート要素(履歴ダイアログ内)
let weeklyMeta = null; // GET /api/weekly-report-template の応答(placeholders, columnDefs, workspaces, defaults)
let weeklyLastMarkdown = '';
let weeklyManualEdit = false; // 生Markdownを手で編集したか(trueの間は設定を変えても自動で再生成しない)
let weeklyPreviewTimer = null;
let weeklyPreviewSeq = 0;
let weeklyMarked = null;

const WEEKLY_STATUSES = [['todo', 'TODO'], ['ready', 'READY'], ['do', 'DO'], ['done', 'DONE']];

// 件名などに含まれるHTML・危険なリンクを無効化するMarkdownレンダラ(同梱のmarkedを使う)
function getWeeklyMarked() {
  if (weeklyMarked) return weeklyMarked;
  if (typeof marked === 'undefined') return null;
  weeklyMarked = new marked.Marked({
    gfm: true,
    breaks: false,
    renderer: {
      // 子タスクの件名セルで使う<small>と<br>だけは通し、それ以外のHTMLは文字として表示する
      html(token) { return /^\s*(<\/?small>|<br\s*\/?>)\s*$/i.test(token.text) ? token.text.trim() : escapeHtml(token.text); },
      image(token) { return escapeHtml(token.text || ''); },
      link(token) {
        const inner = this.parser.parseInline(token.tokens);
        return /^https?:\/\//i.test(token.href) ? `<a href="${escapeHtml(token.href)}" target="_blank" rel="noopener noreferrer">${inner}</a>` : inner;
      },
    },
  });
  return weeklyMarked;
}

function weeklyIsoDate(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function weeklyIsoDateWithDow(d) {
  return `${weeklyIsoDate(d)}（${'日月火水木金土'[d.getDay()]}）`;
}

function getOrCreateWeeklyPane(container) {
  if (weeklyPaneEl === container) return weeklyPaneEl;
  weeklyPaneEl = container;
  container.innerHTML = `
    <div class="weekly-left" id="weekly-left">
      <section class="weekly-section">
        <h4>期間</h4>
        <div class="weekly-radio-row" id="weekly-range">
          <label><input type="radio" name="weekly-range" value="this" checked> 今週</label>
          <label><input type="radio" name="weekly-range" value="last"> 先週</label>
          <label><input type="radio" name="weekly-range" value="custom"> 任意</label>
        </div>
        <div class="weekly-custom-range" id="weekly-custom-range" hidden>
          ${renderDateFieldHtml('weekly-from', '', { title: '開始日（クリックでカレンダー）' })}
          <span>〜</span>
          ${renderDateFieldHtml('weekly-to', '', { title: '終了日（任意。クリックでカレンダー）' })}
          <button type="button" class="weekly-small-btn" id="weekly-to-clear" title="終了日を指定しない">×</button>
        </div>
        <div class="weekly-hint" id="weekly-range-label"></div>
      </section>
      <section class="weekly-section" id="weekly-excluded-section" hidden>
        <h4><span>外したタスク <span id="weekly-excluded-count"></span></span>
          <span class="weekly-format-actions"><button type="button" class="weekly-small-btn" id="weekly-excluded-restore-all">すべて戻す</button></span>
        </h4>
        <div class="weekly-excluded-list" id="weekly-excluded-list"></div>
        <div class="weekly-hint">この期間の週報から外したタスクです（このブラウザだけの設定で、期間ごとに覚えます）。</div>
      </section>
      <section class="weekly-section">
        <h4>グルーピング</h4>
        <div class="weekly-radio-row" id="weekly-group-by">
          <label><input type="radio" name="weekly-group-by" value="workspace" checked> ワークスペース</label>
          <label><input type="radio" name="weekly-group-by" value="category"> カテゴリ</label>
        </div>
        <div class="weekly-check-list weekly-inline" id="weekly-sub-group"><label><input type="checkbox" id="weekly-group-category"> カテゴリで章を分ける</label></div>
        <div class="weekly-hint" id="weekly-group-hint"></div>
        <div class="weekly-check-list weekly-inline" id="weekly-show-counts-box"><label><input type="checkbox" id="weekly-show-counts" checked> 件数情報を出力する</label></div>
        <div class="weekly-hint">グループの見出し横のステータス別バッジと、見出し下の「完了 N件 / 対応中 N件」を出します（書式に {{statusCounts}}・{{summary}} がある場合に効きます）。</div>
      </section>
      <div class="weekly-select-group">
        <h4 class="weekly-select-title">項目選択</h4>
        <section class="weekly-section">
          <h4>ワークスペース選択</h4>
          <div class="weekly-check-list" id="weekly-workspaces"></div>
        </section>
        <section class="weekly-section">
          <h4>カテゴリ選択</h4>
          <div class="weekly-check-list weekly-inline" id="weekly-categories"></div>
          <div class="weekly-hint">チェックしたカテゴリのタスクだけを出力します。</div>
        </section>
        <section class="weekly-section">
          <h4>出力ステータス</h4>
          <div class="weekly-check-list weekly-inline" id="weekly-statuses"></div>
          <div class="weekly-hint">期日や開始日が期間内のタスク、期日を過ぎた未完了タスク、期間をまたいで進行中のタスク、期間内に担当・タグ・カテゴリ・実行中などを触った未完了のタスクは、ステータスに関わらず出力します。DOを選ぶと、現在DOのタスクは期間に関係なく出力します。完了日が期間内のタスクは、DONEを選んだ時に出力します。</div>
        </section>
        <section class="weekly-section">
          <h4>表の列</h4>
          <div class="weekly-check-list weekly-inline" id="weekly-columns"></div>
        </section>
      </div>
      <section class="weekly-section weekly-format-section">
        <h4>出力フォーマット
          <span class="weekly-format-actions">
            <button type="button" class="weekly-small-btn" id="weekly-save-format">保存</button>
            <button type="button" class="weekly-small-btn" id="weekly-reset-format" title="既定の書式に戻して保存済みの書式を消します">既定に戻す</button>
          </span>
        </h4>
        <textarea id="weekly-template" class="weekly-template" spellcheck="false" aria-label="出力フォーマット"></textarea>
        <div class="weekly-hint">編集すると、少し待ってから自動でプレビューに反映されます（反映の操作は不要です）。「保存」すると次回以降もこの書式を使います。</div>
        <div class="weekly-hint" id="weekly-format-status"></div>
        <details class="weekly-placeholders">
          <summary>使えるプレースホルダー</summary>
          <table class="weekly-ph-table" id="weekly-ph-table"></table>
        </details>
      </section>
    </div>
    <div class="weekly-resizer" id="weekly-resizer" role="separator" aria-orientation="vertical" tabindex="0" title="ドラッグで左右の幅を調整（ダブルクリックで元に戻す）"></div>
    <div class="weekly-right">
      <div class="weekly-right-bar">
        <div class="weekly-tabs" id="weekly-tabs">
          <button type="button" class="weekly-tab active" data-view="preview">プレビュー</button>
          <button type="button" class="weekly-tab" data-view="source">Markdown（編集可）</button>
        </div>
        <span class="weekly-status" id="weekly-status"></span>
        <span class="weekly-zoom" role="group" aria-label="プレビューの拡大縮小">
          <button type="button" class="weekly-small-btn" id="weekly-zoom-out" title="縮小">−</button>
          <button type="button" class="weekly-small-btn" id="weekly-zoom-reset" title="100%に戻す">100%</button>
          <button type="button" class="weekly-small-btn" id="weekly-zoom-in" title="拡大">＋</button>
        </span>
        <button type="button" class="weekly-primary-btn" id="weekly-copy" title="今の内容(手編集を含む)をクリップボードへコピー">コピー</button>
        <button type="button" class="weekly-primary-btn" id="weekly-download" title="今の内容(手編集を含む)を.mdファイルとして保存">mdをダウンロード</button>
      </div>
      <div class="weekly-edit-banner" id="weekly-edit-banner" hidden>
        <span><b>この編集は保存されません</b>（この画面を開いている間だけ有効。他のタブへ移ると消えます）。残すには右上の<b>「コピー」</b>か<b>「mdをダウンロード」</b>を押してください。左の設定を変えても、自動では上書きしません。</span>
        <button type="button" class="weekly-small-btn" id="weekly-regenerate">設定から再生成（編集を破棄）</button>
      </div>
      <div class="weekly-warnings" id="weekly-warnings" hidden></div>
      <div class="weekly-preview" id="weekly-preview"></div>
      <div class="weekly-source-note" id="weekly-source-note" hidden>ここは自由に書き換えられますが、編集内容は保存されません。残したいときは「コピー」か「mdをダウンロード」を使ってください。</div>
      <textarea class="weekly-source" id="weekly-source" spellcheck="false" aria-label="生Markdown(編集できます)" hidden></textarea>
    </div>`;

  initWeeklyResizer(container);
  setupWeeklyTaskIdClicks(container.querySelector('#weekly-preview'));

  const $ = sel => container.querySelector(sel);
  // 設定が変わったら少し待ってプレビューを更新する(日付はカレンダーで選ぶと change が飛ぶ)
  // 期間(今週/先週/任意と日付)が変わった時は、ワークスペース横の件数も取り直す
  const schedule = e => {
    renderWeeklyRangeLabel();
    if (e && e.target.closest('input[name="weekly-range"], #weekly-from, #weekly-to, #weekly-workspaces, #weekly-statuses')) refreshWeeklyCounts();
    clearTimeout(weeklyPreviewTimer);
    weeklyPreviewTimer = setTimeout(refreshWeeklyPreview, 250);
  };
  $('#weekly-to-clear').addEventListener('click', () => {
    const field = $('#weekly-to');
    if (!field.value) return;
    field.value = '';
    field.dispatchEvent(new Event('change', { bubbles: true }));
  });
  $('#weekly-zoom-out').addEventListener('click', () => setWeeklyZoom(weeklyZoom - WEEKLY_ZOOM_STEP));
  $('#weekly-zoom-in').addEventListener('click', () => setWeeklyZoom(weeklyZoom + WEEKLY_ZOOM_STEP));
  $('#weekly-zoom-reset').addEventListener('click', () => setWeeklyZoom(100));
  setWeeklyZoom(Number(localStorage.getItem(WEEKLY_ZOOM_KEY)) || 100);
  $('#weekly-left').addEventListener('input', schedule);
  $('#weekly-left').addEventListener('change', e => {
    if (e.target.name === 'weekly-range') $('#weekly-custom-range').hidden = e.target.value !== 'custom';
    if (e.target.name === 'weekly-group-by') applyWeeklyGroupByUi();
    if (e.target.closest('#weekly-workspaces, #weekly-statuses, #weekly-group-by, #weekly-group-category, #weekly-show-counts-box, #weekly-categories, #weekly-columns')) saveWeeklySettings();
    schedule(e);
  });
  $('#weekly-tabs').addEventListener('click', e => {
    const btn = e.target.closest('.weekly-tab');
    if (btn) showWeeklyView(btn.dataset.view);
  });
  // 生Markdownの手編集: そのままプレビュー・コピー・ダウンロードに反映する
  $('#weekly-source').addEventListener('input', e => {
    weeklyLastMarkdown = e.target.value;
    weeklyManualEdit = true;
    $('#weekly-edit-banner').hidden = false;
    weeklyPaneEl.classList.add('weekly-edited'); // コピー/ダウンロードを目立たせる
    renderWeeklyPreviewHtml(weeklyLastMarkdown);
  });
  $('#weekly-excluded-list').addEventListener('click', e => {
    const b = e.target.closest('[data-restore]');
    if (b) restoreWeeklyTasks(b.dataset.restore);
  });
  $('#weekly-excluded-restore-all').addEventListener('click', () => restoreWeeklyTasks(null));
  $('#weekly-regenerate').addEventListener('click', () => {
    weeklyManualEdit = false;
    weeklyPaneEl.classList.remove('weekly-edited');
    $('#weekly-edit-banner').hidden = true;
    refreshWeeklyPreview();
  });
  $('#weekly-copy').addEventListener('click', copyWeeklyMarkdown);
  $('#weekly-download').addEventListener('click', downloadWeeklyMarkdown);
  $('#weekly-save-format').addEventListener('click', saveWeeklyFormat);
  $('#weekly-reset-format').addEventListener('click', resetWeeklyFormat);
  return weeklyPaneEl;
}

// --- 選択の記憶(BT-438, BM-123で列を追加) ---
// 対象ワークスペース・出力ステータス・表の列・グルーピング(BM-138)・件数情報の出力(BM-155)はこのブラウザだけの便宜として保存し、次に開いた時に復元する。
// 期間は開くたびに今週へ戻す。書式(テンプレート文字列)は「保存」ボタン(サーバー側、チーム共有)の担当。
// 列はテンプレートと違い「このブラウザで直前に選んだ表示列」の記憶なので、サーバー側の保存済み書式より
// こちらを優先する(showWeeklyPaneの初期化を参照)。
const WEEKLY_SETTINGS_KEY = 'weeklySettings';

function loadWeeklySettings() {
  try {
    const v = JSON.parse(localStorage.getItem(WEEKLY_SETTINGS_KEY) || '{}');
    return {
      workspaces: Array.isArray(v.workspaces) ? v.workspaces.filter(x => typeof x === 'string') : [],
      statuses: Array.isArray(v.statuses) ? v.statuses.filter(x => typeof x === 'string') : [],
      groupBy: v.groupBy === 'category' ? 'category' : 'workspace', // 未保存・不正値はワークスペース(従来の形)
      groupByCategory: v.groupByCategory === true,
      showCounts: v.showCounts !== false, // 未保存・不正値はON(従来どおり件数情報を出す。BM-155)
      categories: Array.isArray(v.categories) ? v.categories.filter(x => typeof x === 'string') : null, // null=未保存(全部選択)
      columns: Array.isArray(v.columns) ? v.columns.filter(x => typeof x === 'string') : null, // null=未保存(サーバー側の書式に従う)
    };
  } catch { return { workspaces: [], statuses: [], groupBy: 'workspace', groupByCategory: false, showCounts: true, categories: null, columns: null }; }
}

function saveWeeklySettings() {
  const sel = weeklySelection();
  try {
    // 何も選んでいない状態は復元しても意味がないので、その時は前回の保存を残す
    const prev = loadWeeklySettings();
    localStorage.setItem(WEEKLY_SETTINGS_KEY, JSON.stringify({
      workspaces: sel.workspaces.length ? sel.workspaces : prev.workspaces,
      statuses: sel.statuses.length ? sel.statuses : prev.statuses,
      groupBy: sel.groupBy,
      groupByCategory: sel.groupByCategory,
      showCounts: sel.showCounts,
      categories: sel.allCategories.filter(c => sel.checkedCategories.includes(c)),
      columns: sel.columns.length ? sel.columns : prev.columns,
    }));
  } catch { /* localStorageが使えなくても動作に支障はない */ }
}

// --- 左右ペインの仕切り(BT-437) ---
// 幅の上下限はCSS(.weekly-leftのmin-width/max-width)が守る。ここは値の更新と保存だけを行う。
const WEEKLY_LEFT_WIDTH_KEY = 'weeklyLeftWidth';
const WEEKLY_LEFT_MIN = 260;
const WEEKLY_RIGHT_MIN = 367; // 右ペイン360px＋仕切り7px。style.cssのmax-width: calc(100% - 367px)と合わせる

function setWeeklyLeftWidth(container, px) {
  if (px === null) container.style.removeProperty('--weekly-left-w');
  else container.style.setProperty('--weekly-left-w', `${Math.round(px)}px`);
}

function initWeeklyResizer(container) {
  try {
    const saved = Number(localStorage.getItem(WEEKLY_LEFT_WIDTH_KEY));
    if (saved >= WEEKLY_LEFT_MIN) setWeeklyLeftWidth(container, saved);
  } catch { /* localStorageが使えなくても幅調整自体は動く */ }

  const handle = container.querySelector('#weekly-resizer');
  const left = container.querySelector('#weekly-left');
  const persist = () => {
    try { localStorage.setItem(WEEKLY_LEFT_WIDTH_KEY, String(Math.round(left.getBoundingClientRect().width))); } catch { /* 保存できなくても続行 */ }
  };
  const clamp = px => Math.max(WEEKLY_LEFT_MIN, Math.min(px, container.getBoundingClientRect().width - WEEKLY_RIGHT_MIN));

  handle.addEventListener('pointerdown', e => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('dragging');
    document.body.classList.add('weekly-resizing'); // ドラッグ中はテキスト選択を止める
  });
  handle.addEventListener('pointermove', e => {
    if (!handle.hasPointerCapture(e.pointerId)) return;
    setWeeklyLeftWidth(container, clamp(e.clientX - container.getBoundingClientRect().left));
  });
  const end = e => {
    if (!handle.classList.contains('dragging')) return;
    handle.classList.remove('dragging');
    document.body.classList.remove('weekly-resizing');
    if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
    persist();
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
  handle.addEventListener('dblclick', () => {
    setWeeklyLeftWidth(container, null);
    try { localStorage.removeItem(WEEKLY_LEFT_WIDTH_KEY); } catch { /* 無視 */ }
  });
  // キーボードでも調整できるようにする(左右キー、Shiftで大きく)
  handle.addEventListener('keydown', e => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const step = (e.shiftKey ? 80 : 20) * (e.key === 'ArrowLeft' ? -1 : 1);
    setWeeklyLeftWidth(container, clamp(left.getBoundingClientRect().width + step));
    persist();
  });
}

// グルーピングに合わせて、2段目のチェック(カテゴリで章を分ける)の表示と説明文を切り替える(BM-138)。
// カテゴリ軸ではカテゴリが1段目になり、ワークスペースでは分けないので、章分けのチェックは隠す。
function applyWeeklyGroupByUi() {
  const byCategory = weeklyPaneEl.querySelector('input[name="weekly-group-by"]:checked').value === 'category';
  weeklyPaneEl.querySelector('#weekly-sub-group').hidden = byCategory;
  weeklyPaneEl.querySelector('#weekly-group-hint').textContent = byCategory
    ? 'カテゴリ＞表の順に出力します。ワークスペースは分けず、IDの接頭辞で見分けられます（期間内にタスクがあるカテゴリだけ章になります）。'
    : 'ワークスペース＞表の順に出力します。「カテゴリで章を分ける」をオンにすると、ワークスペース＞カテゴリ＞表の順になります。';
}

function showWeeklyView(view) {
  for (const t of weeklyPaneEl.querySelectorAll('.weekly-tab')) t.classList.toggle('active', t.dataset.view === view);
  weeklyPaneEl.querySelector('#weekly-preview').hidden = view !== 'preview';
  weeklyPaneEl.querySelector('#weekly-source').hidden = view !== 'source';
  weeklyPaneEl.querySelector('#weekly-source-note').hidden = view !== 'source';
}

function weeklySelection() {
  const $ = sel => weeklyPaneEl.querySelector(sel);
  const allCats = () => [...weeklyPaneEl.querySelectorAll('#weekly-categories input')].map(i => i.value);
  const range = weeklyPaneEl.querySelector('input[name="weekly-range"]:checked').value;
  const checked = sel => [...weeklyPaneEl.querySelectorAll(`${sel} input:checked`)].map(i => i.value);
  return {
    range, // 'this' | 'last' | 'custom'
    from: $('#weekly-from').value,
    to: $('#weekly-to').value,
    workspaces: checked('#weekly-workspaces'),
    statuses: checked('#weekly-statuses'),
    columns: checked('#weekly-columns'),
    template: $('#weekly-template').value,
    groupBy: $('input[name="weekly-group-by"]:checked').value, // 'workspace' | 'category'(BM-138)
    groupByCategory: $('#weekly-group-category').checked,
    showCounts: $('#weekly-show-counts').checked, // 件数情報({{statusCounts}}・{{summary}})を出すか(BM-155)
    // すべて選択中はnull(絞り込まない。マスタに無い旧値のカテゴリも出す)。''はカテゴリなし
    categories: (() => {
      const all = allCats();
      const on = checked('#weekly-categories');
      return all.every(c => on.includes(c)) ? null : on;
    })(),
    allCategories: allCats(),
    checkedCategories: checked('#weekly-categories'),
  };
}

// サーバーに渡す期間指定: 今週/先週はrange、任意はfrom/to
function weeklyPeriodParams(sel) {
  return sel.range === 'custom' ? { from: sel.from, ...(sel.to ? { to: sel.to } : {}) } : { range: sel.range };
}

function renderWeeklyRangeLabel() {
  const sel = weeklySelection();
  const el = weeklyPaneEl.querySelector('#weekly-range-label');
  if (sel.range === 'custom') {
    if (!sel.from) el.textContent = '開始日をカレンダーから選ぶと、自動で反映されます（終了日は任意）';
    else el.textContent = sel.to ? '' : '終了日は指定なし（開始日以降すべて）';
    return;
  }
  const { monday, sunday } = weeklyPresetRange(sel.range);
  el.textContent = `${weeklyIsoDateWithDow(monday)} 〜 ${weeklyIsoDateWithDow(sunday)}`;
}

// 今週/先週の月曜〜日曜(ローカル日付)
function weeklyPresetRange(range) {
  const today = new Date();
  const dow = (today.getDay() + 6) % 7; // 月=0
  const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - dow - (range === 'last' ? 7 : 0));
  const sunday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6);
  return { monday, sunday };
}

// BT-480: 履歴ダイアログの「更新」から呼ぶ。手編集中は内容を守って再生成せず、その旨を知らせる。
function reloadWeeklyReport() {
  if (!weeklyPaneEl) return;
  if (weeklyManualEdit) {
    setWeeklyStatus('手編集中のため更新していません(「設定から再生成」で最新にできます)', true);
    return;
  }
  refreshWeeklyPreview();
}

// BT-554: プレビューの拡大縮小。見た目だけで、コピー・ダウンロードするMarkdownは変わらない
const WEEKLY_ZOOM_KEY = 'weeklyPreviewZoom';
const WEEKLY_ZOOM_MIN = 40;
const WEEKLY_ZOOM_MAX = 150;
const WEEKLY_ZOOM_STEP = 10;
let weeklyZoom = 100;

function setWeeklyZoom(percent) {
  weeklyZoom = Math.min(WEEKLY_ZOOM_MAX, Math.max(WEEKLY_ZOOM_MIN, percent));
  localStorage.setItem(WEEKLY_ZOOM_KEY, String(weeklyZoom));
  weeklyPaneEl.querySelector('#weekly-preview').style.setProperty('--weekly-zoom', weeklyZoom / 100);
  weeklyPaneEl.querySelector('#weekly-zoom-reset').textContent = `${weeklyZoom}%`;
}

// BT-553: コメント列は折り返す。列の位置は選んだ列で変わるので、見出しの文字で探して印を付ける
function markWeeklyCommentColumn(root) {
  for (const table of root.querySelectorAll('table')) {
    const index = [...table.querySelectorAll('thead th')].findIndex(th => th.textContent.trim() === 'コメント');
    if (index < 0) continue;
    for (const row of table.rows) if (row.cells[index]) row.cells[index].classList.add('weekly-col-comment');
  }
}

function setWeeklyStatus(text, isError = false) {
  const el = weeklyPaneEl.querySelector('#weekly-status');
  el.textContent = text;
  el.classList.toggle('weekly-error', isError);
}

async function refreshWeeklyPreview() {
  syncWeeklyExcluded();
  if (weeklyManualEdit) return; // 手編集を守る。再生成ボタンで明示的に戻す
  const sel = weeklySelection();
  const seq = ++weeklyPreviewSeq;
  if (sel.workspaces.length === 0) { renderWeeklyResult({ markdown: '', warnings: ['対象ワークスペースを1つ以上選んでください'] }); setWeeklyStatus(''); return; }
  if (sel.categories && sel.categories.length === 0) { renderWeeklyResult({ markdown: '', warnings: ['出力カテゴリを1つ以上選んでください'] }); setWeeklyStatus(''); return; }
  if (sel.statuses.length === 0) { renderWeeklyResult({ markdown: '', warnings: ['出力ステータスを1つ以上選んでください'] }); setWeeklyStatus(''); return; }
  if (sel.range === 'custom' && !sel.from) { renderWeeklyResult({ markdown: '', warnings: ['任意期間は、開始日を選んでください'] }); setWeeklyStatus(''); return; }
  setWeeklyStatus('生成中...');
  try {
    const res = await fetch('/api/weekly-report-preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...weeklyPeriodParams(sel), workspaces: sel.workspaces, statuses: sel.statuses, columns: sel.columns, template: sel.template,
        groupBy: sel.groupBy, groupByCategory: sel.groupByCategory, showCounts: sel.showCounts, ...(sel.categories ? { categories: sel.categories } : {}),
        ...(weeklyExcluded.length ? { excludeTaskIds: weeklyExcluded.map(x => x.id) } : {}),
      }),
    });
    const data = await res.json();
    if (seq !== weeklyPreviewSeq || weeklyManualEdit) return; // 古い応答・手編集後の応答は捨てる
    if (!res.ok) {
      renderWeeklyResult({ markdown: '', warnings: [data.message || data.error || '生成に失敗しました'] });
      setWeeklyStatus('エラー', true);
      return;
    }
    renderWeeklyResult(data);
    setWeeklyStatus(`${data.totalCount}件`);
  } catch (e) {
    if (seq !== weeklyPreviewSeq) return;
    setWeeklyStatus(`通信エラー: ${e.message}`, true);
  }
}

function renderWeeklyPreviewHtml(markdown) {
  const m = getWeeklyMarked();
  const el = weeklyPaneEl.querySelector('#weekly-preview');
  el.innerHTML = m ? m.parse(markdown) : `<pre>${escapeHtml(markdown)}</pre>`;
  decorateWeeklyTaskIds(el);
  markWeeklyCommentColumn(el);
}

// BT-480: プレビュー(DOMだけ)のタスクIDを、詳細モーダルを開くクリック対象にし、💬でコメント入力を開けるようにする。
// コピー/ダウンロードは元のMarkdown文字列(weeklyLastMarkdown)を使うので、ここで足した要素は出力に入らない。
// 画面を選択してコピーした場合に備え、リンク(<a>)にはせず、ボタンは user-select:none にする。
const WEEKLY_TASK_ID_RE = /^[A-Z][A-Z0-9]*-\d+$/;

function makeWeeklyTaskIdNodes(id, title = '') {
  const frag = document.createDocumentFragment();
  const span = document.createElement('span');
  span.className = 'weekly-task-id';
  span.dataset.taskId = id;
  span.title = 'タスクの詳細を開く';
  span.textContent = id;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'weekly-task-comment-btn';
  btn.dataset.taskId = id;
  btn.title = 'コメントを追加する';
  btn.textContent = '💬';
  const ex = document.createElement('button');
  ex.type = 'button';
  ex.className = 'weekly-task-exclude-btn';
  ex.dataset.taskId = id;
  ex.dataset.taskTitle = title;
  ex.title = 'この週報から外す';
  ex.textContent = '🚫';
  frag.append(span, btn, ex);
  return frag;
}

// 件名セルからタイトルだけを取り出す(EPIC行は「⧉ 」の記号と、下に並ぶ子タスクの一覧を除く)
function weeklyRowTitle(td) {
  if (!td) return '';
  const clone = td.cloneNode(true);
  clone.querySelectorAll('small').forEach(el => el.remove());
  return clone.textContent.replace(/^\s*⧉\s*/, '').trim();
}

// --- 週報から外すタスク(BT-488) ---
// 外したタスクはこのブラウザだけの設定として、期間ごとに localStorage へ持つ(サーバーには保存しない)。
// 「今週」「先週」は実際の日付範囲(月曜〜日曜)に直したキーで持つので、週が変わっても前の週の除外は引き継がない。
const WEEKLY_EXCLUDED_KEY = 'weeklyExcluded';
const WEEKLY_EXCLUDED_KEEP_PERIODS = 12;
let weeklyExcluded = []; // 現在の期間で外しているタスク [{id, title}]
let weeklyExcludedKey = null;

function weeklyPeriodKey(sel) {
  if (sel.range === 'custom') return sel.from ? `${sel.from}_${sel.to}` : null;
  const { monday, sunday } = weeklyPresetRange(sel.range);
  return `${weeklyIsoDate(monday)}_${weeklyIsoDate(sunday)}`;
}

function readWeeklyExcludedStore() {
  try {
    const v = JSON.parse(localStorage.getItem(WEEKLY_EXCLUDED_KEY) || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}

function persistWeeklyExcluded() {
  if (!weeklyExcludedKey) return;
  try {
    const store = readWeeklyExcludedStore();
    if (weeklyExcluded.length) store[weeklyExcludedKey] = weeklyExcluded; else delete store[weeklyExcludedKey];
    const keys = Object.keys(store).sort(); // キーは日付なので文字列順=時系列。古い期間は掃除する
    while (keys.length > WEEKLY_EXCLUDED_KEEP_PERIODS) delete store[keys.shift()];
    localStorage.setItem(WEEKLY_EXCLUDED_KEY, JSON.stringify(store));
  } catch { /* localStorageが使えなくても、この画面を開いている間は有効 */ }
}

// 期間が変わっていたら、その期間の保存を読み直す
function syncWeeklyExcluded() {
  if (!weeklyPaneEl) return;
  const key = weeklyPeriodKey(weeklySelection());
  if (key === weeklyExcludedKey) return;
  weeklyExcludedKey = key;
  const list = key ? readWeeklyExcludedStore()[key] : null;
  weeklyExcluded = Array.isArray(list)
    ? list.filter(x => x && typeof x.id === 'string' && WEEKLY_TASK_ID_RE.test(x.id)).map(x => ({ id: x.id, title: typeof x.title === 'string' ? x.title : '' }))
    : [];
  renderWeeklyExcluded();
}

function renderWeeklyExcluded() {
  const section = weeklyPaneEl.querySelector('#weekly-excluded-section');
  section.hidden = weeklyExcluded.length === 0;
  weeklyPaneEl.querySelector('#weekly-excluded-count').textContent = `（${weeklyExcluded.length}件）`;
  weeklyPaneEl.querySelector('#weekly-excluded-list').innerHTML = weeklyExcluded.map(x => `
    <div class="weekly-excluded-item">
      <span class="weekly-excluded-text" title="${escapeHtml(`${x.id} ${x.title}`)}"><b>${escapeHtml(x.id)}</b> ${escapeHtml(x.title)}</span>
      <button type="button" class="weekly-small-btn" data-restore="${escapeHtml(x.id)}">戻す</button>
    </div>`).join('');
}

function onWeeklyExcludedChanged() {
  persistWeeklyExcluded();
  renderWeeklyExcluded();
  refreshWeeklyCounts();
  if (weeklyManualEdit) { setWeeklyStatus('手編集中のため反映していません(「設定から再生成」で反映できます)', true); return; }
  refreshWeeklyPreview();
}

function excludeWeeklyTask(id, title) {
  syncWeeklyExcluded();
  if (!weeklyExcludedKey || weeklyExcluded.some(x => x.id === id)) return;
  weeklyExcluded = [...weeklyExcluded, { id, title }];
  onWeeklyExcludedChanged();
}

function restoreWeeklyTasks(id) { // idなしは全部戻す
  weeklyExcluded = id ? weeklyExcluded.filter(x => x.id !== id) : [];
  onWeeklyExcludedChanged();
}

function decorateWeeklyTaskIds(root) {
  // 表のID列(ヘッダーが「ID」の列)
  for (const table of root.querySelectorAll('table')) {
    const heads = [...table.querySelectorAll('thead th')];
    const col = heads.findIndex(th => th.textContent.trim() === 'ID');
    if (col < 0) continue;
    const titleCol = heads.findIndex(th => th.textContent.trim() === '件名');
    for (const tr of table.querySelectorAll('tbody tr')) {
      const td = tr.children[col];
      const id = td && td.textContent.trim();
      if (id && WEEKLY_TASK_ID_RE.test(id)) td.replaceChildren(makeWeeklyTaskIdNodes(id, weeklyRowTitle(tr.children[titleCol])));
    }
  }
}

async function openWeeklyTask(id, { comment = false, anchor = null } = {}) {
  try {
    const full = await fetchTaskDetail(id);
    if (!full) { setWeeklyStatus(`${id} を取得できませんでした`, true); return; }
    if (comment) {
      const rect = anchor.getBoundingClientRect();
      openTaskQuickTip(full, rect.left, rect.bottom + 6, { focusComment: true });
    } else {
      openCardDetail(full);
    }
    watchWeeklyTaskClose();
  } catch {
    setWeeklyStatus(`${id} を開けませんでした`, true);
  }
}

// BT-480: 週報から開いた詳細/TIPを閉じたら、週報を自動で再生成する(コメントや編集の結果をすぐ見られるように)。
// 詳細・子詳細・確認ダイアログ・TIPがすべて閉じた時点で1回だけ。手編集中は reloadWeeklyReport が守る。
let weeklyCloseObserver = null;
let weeklyCloseTimer = null;

function weeklyTaskDialogsOpen() {
  if (document.querySelector('.task-quick-tip-visible')) return true;
  return !!document.querySelector('.modal-overlay.modal-visible:not(.detail-docked)');
}

function watchWeeklyTaskClose() {
  if (weeklyCloseObserver) return;
  weeklyCloseObserver = new MutationObserver(() => {
    clearTimeout(weeklyCloseTimer);
    weeklyCloseTimer = setTimeout(() => {
      if (weeklyTaskDialogsOpen()) return; // まだ何か開いている(別の変更でも再判定される)
      weeklyCloseObserver.disconnect();
      weeklyCloseObserver = null;
      if (weeklyPaneEl && weeklyPaneEl.offsetParent !== null) reloadWeeklyReport();
    }, 250);
  });
  weeklyCloseObserver.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] });
}

function setupWeeklyTaskIdClicks(preview) {
  preview.addEventListener('click', (e) => {
    const exBtn = e.target.closest('.weekly-task-exclude-btn');
    if (exBtn) { excludeWeeklyTask(exBtn.dataset.taskId, exBtn.dataset.taskTitle || ''); return; }
    const btn = e.target.closest('.weekly-task-comment-btn');
    if (btn) { openWeeklyTask(btn.dataset.taskId, { comment: true, anchor: btn }); return; }
    const idEl = e.target.closest('.weekly-task-id');
    if (idEl) openWeeklyTask(idEl.dataset.taskId);
  });
}

function renderWeeklyResult({ markdown, warnings = [] }) {
  weeklyLastMarkdown = markdown;
  renderWeeklyPreviewHtml(markdown);
  weeklyPaneEl.querySelector('#weekly-source').value = markdown;
  const warn = weeklyPaneEl.querySelector('#weekly-warnings');
  warn.hidden = warnings.length === 0;
  warn.innerHTML = warnings.map(w => `<div>⚠ ${escapeHtml(w)}</div>`).join('');
}

async function copyWeeklyMarkdown() {
  try {
    await navigator.clipboard.writeText(weeklyLastMarkdown);
    setWeeklyStatus('コピーしました');
  } catch {
    setWeeklyStatus('コピーできませんでした(Markdownタブから手動でコピーしてください)', true);
  }
}

// 画面の内容(手編集を含む)をそのままブラウザ側でファイルとして保存する
function downloadWeeklyMarkdown() {
  const sel = weeklySelection();
  let stamp = `${sel.from}_${sel.to || 'open'}`;
  if (sel.range !== 'custom') {
    const { monday, sunday } = weeklyPresetRange(sel.range);
    stamp = `${weeklyIsoDate(monday)}_${weeklyIsoDate(sunday)}`;
  }
  const blob = new Blob([weeklyLastMarkdown], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `weekly-report-${stamp || 'report'}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function saveWeeklyFormat() {
  const sel = weeklySelection();
  const statusEl = weeklyPaneEl.querySelector('#weekly-format-status');
  try {
    const res = await fetch('/api/weekly-report-template', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ template: sel.template, columns: sel.columns }),
    });
    const data = await res.json();
    statusEl.textContent = res.ok ? '書式を保存しました' : (data.message || data.error || '保存に失敗しました');
    statusEl.classList.toggle('weekly-error', !res.ok);
  } catch (e) {
    statusEl.textContent = `保存に失敗しました: ${e.message}`;
    statusEl.classList.add('weekly-error');
  }
}

async function resetWeeklyFormat() {
  const statusEl = weeklyPaneEl.querySelector('#weekly-format-status');
  try {
    const res = await fetch('/api/weekly-report-template', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reset: true }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    weeklyPaneEl.querySelector('#weekly-template').value = weeklyMeta.defaults.template;
    setWeeklyColumns(weeklyMeta.defaults.columns);
    saveWeeklySettings(); // このブラウザの列の記憶も既定へ揃える(古い記憶が残って復元されるのを防ぐ)
    statusEl.textContent = '既定の書式に戻しました';
    statusEl.classList.remove('weekly-error');
    refreshWeeklyPreview();
  } catch (e) {
    statusEl.textContent = `リセットに失敗しました: ${e.message}`;
    statusEl.classList.add('weekly-error');
  }
}

function setWeeklyColumns(selected) {
  const box = weeklyPaneEl.querySelector('#weekly-columns');
  // 必須列(disabled)もcheckedのままなので :checked で拾える
  box.innerHTML = weeklyMeta.columnDefs.map(c => `
    <label><input type="checkbox" value="${escapeHtml(c.key)}"${selected.includes(c.key) || c.required ? ' checked' : ''}${c.required ? ' disabled' : ''}> ${escapeHtml(c.label)}</label>`).join('');
}

// 説明の表示だけ(書式への挿入はしない。選択してコピーして使う)
function renderWeeklyPlaceholders() {
  const table = weeklyPaneEl.querySelector('#weekly-ph-table');
  table.innerHTML = `<thead><tr><th>プレースホルダー</th><th>使える場所</th><th>説明</th><th>例</th></tr></thead><tbody>${
    weeklyMeta.placeholders.map(p => {
      const label = p.name.startsWith('#') ? '{{#group}} … {{/group}}' : `{{${p.name}}}`;
      return `<tr><td><code class="weekly-ph-name">${escapeHtml(label)}</code></td><td>${escapeHtml(p.scope)}</td><td>${escapeHtml(p.description)}</td><td>${escapeHtml(p.example)}</td></tr>`;
    }).join('')}</tbody>`;
}

// 対象ワークスペース横の、期間内ステータス別の件数バッジ(BT-438)。動きがあった数字は太字、0件は薄く。
let weeklyCountsSeq = 0;
async function refreshWeeklyCounts() {
  syncWeeklyExcluded();
  const sel = weeklySelection();
  const seq = ++weeklyCountsSeq;
  const boxes = weeklyPaneEl.querySelectorAll('.weekly-ws-badges');
  if (sel.range === 'custom' && !sel.from) { for (const b of boxes) b.innerHTML = ''; return; }
  try {
    const q = new URLSearchParams(weeklyPeriodParams(sel));
    if (sel.statuses.length) q.set('statuses', sel.statuses.join(','));
    if (weeklyExcluded.length) q.set('excludeTaskIds', weeklyExcluded.map(x => x.id).join(','));
    const res = await fetch(`/api/weekly-report-counts?${q}`);
    const data = await res.json();
    if (seq !== weeklyCountsSeq) return; // 古い応答は捨てる
    const byFile = new Map((data.workspaces || []).map(w => [w.file, w]));
    // カテゴリ別の件数: 選択中のワークスペース・ステータスで出力対象になる数(期間内)
    const catTotals = {};
    for (const w of data.workspaces || []) {
      if (!sel.workspaces.includes(w.file)) continue;
      for (const [name, n] of Object.entries(w.categories || {})) catTotals[name] = (catTotals[name] || 0) + n;
    }
    for (const el of weeklyPaneEl.querySelectorAll('.weekly-cat-count')) el.textContent = `(${catTotals[el.dataset.cat] || 0})`;
    for (const box of boxes) {
      const w = byFile.get(box.dataset.ws);
      box.innerHTML = w ? WEEKLY_STATUSES.map(([code, label]) => {
        const n = w.counts[code];
        return `<code class="weekly-badge${n === 0 ? ' zero' : ''}${w.active[code] ? ' active' : ''}">${label} ${n}</code>`;
      }).join('') : '';
    }
  } catch {
    if (seq === weeklyCountsSeq) for (const b of boxes) b.innerHTML = '';
  }
}

// 履歴ダイアログの「週報」タブを開いた時に呼ぶ(タブに入るたびに設定を読み直して今週に戻す)
async function showWeeklyPane(container) {
  const pane = getOrCreateWeeklyPane(container);
  const $ = sel => pane.querySelector(sel);
  weeklyManualEdit = false;
  pane.classList.remove('weekly-edited');
  $('#weekly-edit-banner').hidden = true;
  setWeeklyStatus('読み込み中...');
  try {
    weeklyMeta = await (await fetch('/api/weekly-report-template')).json();
  } catch (e) {
    setWeeklyStatus(`読み込みに失敗しました: ${e.message}`, true);
    return;
  }
  // 履歴画面・メイン画面で絞り込み中のワークスペースがあればそれを初期選択、無ければ全ワークスペース
  const preferred = (typeof activityProjectFilter === 'string' && activityProjectFilter) || (typeof currentFilter === 'string' && currentFilter) || '';
  const files = weeklyMeta.workspaces.map(w => w.file);
  const saved = loadWeeklySettings();
  const savedWorkspaces = saved.workspaces.filter(f => files.includes(f));
  const initial = savedWorkspaces.length ? savedWorkspaces : (files.includes(preferred) ? [preferred] : files);
  const savedStatuses = saved.statuses.filter(c => WEEKLY_STATUSES.some(([code]) => code === c));
  const initialStatuses = savedStatuses.length ? savedStatuses : ['done', 'do'];
  $('#weekly-workspaces').innerHTML = weeklyMeta.workspaces.map(w => `
    <div class="weekly-ws-item">
      <label title="${escapeHtml(`${w.name}${w.prefix ? ` (${w.prefix})` : ''}`)}"><input type="checkbox" value="${escapeHtml(w.file)}"${initial.includes(w.file) ? ' checked' : ''}><span class="weekly-ws-name">${escapeHtml(w.name)}${escapeHtml(w.prefix ? ` (${w.prefix})` : '')}</span></label>
      <div class="weekly-ws-badges" data-ws="${escapeHtml(w.file)}"></div>
    </div>`).join('');
  $('#weekly-statuses').innerHTML = WEEKLY_STATUSES.map(([code, label]) => `
    <label><input type="checkbox" value="${code}"${initialStatuses.includes(code) ? ' checked' : ''}> ${label}</label>`).join('');
  // カテゴリ: マスタ全件＋カテゴリなし(値''。チェックボックスのvalueは空文字のまま)。保存が無ければ全選択
  const catNames = [...weeklyMeta.categories.map(c => c.name), ''];
  const checkedCats = saved.categories ? catNames.filter(c => saved.categories.includes(c)) : catNames;
  $('#weekly-categories').innerHTML = catNames.map(name => `
    <label><input type="checkbox" value="${escapeHtml(name)}"${(checkedCats.length ? checkedCats : catNames).includes(name) ? ' checked' : ''}> ${name ? escapeHtml(name) : 'カテゴリなし'} <span class="weekly-cat-count" data-cat="${escapeHtml(name)}"></span></label>`).join('');
  $('#weekly-group-category').checked = saved.groupByCategory;
  $('#weekly-show-counts').checked = saved.showCounts;
  pane.querySelector(`input[name="weekly-group-by"][value="${saved.groupBy}"]`).checked = true;
  applyWeeklyGroupByUi();
  // 列はこのブラウザでの保存があれば優先する。無ければサーバー側の書式(保存済み/既定)に従う(BM-123)。
  const validKeys = weeklyMeta.columnDefs.map(c => c.key);
  const savedColumns = saved.columns ? saved.columns.filter(k => validKeys.includes(k)) : null;
  setWeeklyColumns(savedColumns && savedColumns.length ? savedColumns : weeklyMeta.columns);
  $('#weekly-template').value = weeklyMeta.template;
  $('#weekly-format-status').textContent = weeklyMeta.saved ? '保存済みの書式を使っています' : '既定の書式です(編集して「保存」できます)';
  $('#weekly-format-status').classList.remove('weekly-error');
  renderWeeklyPlaceholders();
  pane.querySelector('input[name="weekly-range"][value="this"]').checked = true;
  $('#weekly-custom-range').hidden = true;
  renderWeeklyRangeLabel();
  showWeeklyView('preview');
  refreshWeeklyCounts();
  refreshWeeklyPreview();
}
