'use strict';

// BT-502: 「backlogでは未完了だが、紐づく外部issueがclose済み」のタスクを知らせる。
// ボード表示と着手(DOへの変更)の後に非同期で確認するだけで、状態はユーザーが選ぶまで変えない。

const EXTERNAL_CLOSE_INTERVAL_MS = 5 * 60 * 1000;
const EXTERNAL_CLOSE_ACK_KEY = 'externalCloseAck';
const EXTERNAL_CLOSE_SOURCE_LABELS = { github: 'GitHub', gitlab: 'GitLab', redmine: 'Redmine' };

const externalCloseState = { scope: null, checkedAt: 0, items: new Map() };
// 画面を開き直した直後の確認は、サーバーのキャッシュを使わずに取り直す(再読み込みですぐ反映する)
let externalCloseRefreshNext = true;

function externalCloseDescribe(link) {
  const date = link.closedAt ? `（${new Date(link.closedAt).toLocaleDateString('ja-JP')}）` : '';
  const reason = link.reason === 'not_planned' ? ' 対応しないでclose' : '';
  return `${EXTERNAL_CLOSE_SOURCE_LABELS[link.source]} #${link.key} はclose済み${date}${reason}`;
}

async function externalCloseFetch(params) {
  const res = await fetch(`/api/external-close-check?${new URLSearchParams(params)}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// ボードを描くたびに呼ぶ。同じ範囲は一定時間に1回だけ確認する
function externalCloseOnBoard(scope) {
  if (scope == null) return;
  const changed = scope !== externalCloseState.scope;
  if (!changed && Date.now() - externalCloseState.checkedAt < EXTERNAL_CLOSE_INTERVAL_MS) {
    externalCloseRenderBanner();
    return;
  }
  externalCloseState.scope = scope;
  externalCloseState.checkedAt = Date.now();
  if (changed) externalCloseState.items = new Map();
  externalCloseRenderBanner();
  const params = scope === '*' ? {} : { workspace: scope };
  if (externalCloseRefreshNext) params.refresh = '1';
  externalCloseRefreshNext = false;
  externalCloseFetch(params).then((data) => {
    if (externalCloseState.scope !== scope) return; // 待っている間に切り替えた
    const before = [...externalCloseState.items.keys()].join();
    externalCloseState.items = new Map(data.items.map((i) => [i.taskId, i]));
    if (before !== [...externalCloseState.items.keys()].join()) renderBoard(lastBoardData);
    else externalCloseRenderBanner();
  }).catch((e) => console.error('[external-close] check failed:', e));
}

// 設定を切り替えた時は、次の描画で確認し直す
function externalCloseReset() {
  externalCloseState.scope = null;
  externalCloseState.items = new Map();
  if (lastBoardData) renderBoard(lastBoardData);
}

function externalCloseOpenItems() {
  return [...externalCloseState.items.values()].filter((i) => findItemById(i.taskId)?.statusCode !== 'done');
}

// カード(または子の行)の件名に目印を付ける
function externalCloseDecorate(el, task) {
  const item = externalCloseState.items.get(task.id);
  if (!item || task.statusCode === 'done') return;
  const title = el.querySelector('.card-title, .list-child-title');
  if (!title) return;
  title.insertAdjacentHTML('afterbegin',
    `<span class="external-close-mark" title="${escapeHtml(item.links.map(externalCloseDescribe).join('\n'))}">close済</span>`);
}

function externalCloseRenderBanner() {
  let banner = document.getElementById('external-close-banner');
  if (!banner) {
    banner = document.createElement('button');
    banner.type = 'button';
    banner.id = 'external-close-banner';
    banner.className = 'external-close-banner';
    banner.addEventListener('click', externalCloseOpenList);
    document.getElementById('board').before(banner);
  }
  const count = externalCloseOpenItems().length;
  banner.hidden = count === 0 || viewMode !== 'board';
  banner.textContent = `外部でclose済みのタスクが ${count} 件あります（クリックで確認）`;
}

// close済みと分かったタスクをDONEにする。完了日は外部のclose日時にし、完了コメントは重ねて投稿しない
async function externalCloseMarkDone(item) {
  const post = async (url, body) => {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
  };
  await post('/api/update-status', { taskId: item.taskId, newStatus: 'done', skipCommentIfClosed: true });
  externalCloseState.items.delete(item.taskId);
  const closedAt = item.links.map((l) => l.closedAt).find(Boolean);
  if (closedAt && Date.parse(closedAt) <= Date.now()) {
    await post('/api/update-task', { taskId: item.taskId, completedAt: new Date(closedAt).toISOString() });
  }
  if (lastBoardData) renderBoard(lastBoardData);
}

function externalCloseDialog(title) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay modal-front modal-visible';
  overlay.innerHTML = `
    <div class="modal-content ui-dialog-modal external-close-modal" role="dialog" aria-modal="true">
      <p class="delete-confirm-text">${escapeHtml(title)}</p>
      <div class="external-close-list"></div>
      <div class="edit-form-actions"></div>
    </div>`;
  const close = () => overlay.remove();
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  closeOnEscape(overlay, 'modal-visible', close);
  document.body.appendChild(overlay);
  return { list: overlay.querySelector('.external-close-list'), actions: overlay.querySelector('.edit-form-actions'), close };
}

function externalCloseButton(label, className, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = label;
  button.addEventListener('click', () => onClick(button));
  return button;
}

function externalCloseRow(item, onDone) {
  const row = document.createElement('div');
  row.className = 'external-close-row';
  const links = item.links.map((l) => {
    const text = escapeHtml(externalCloseDescribe(l));
    return /^https?:\/\//.test(l.url || '') ? `<a href="${escapeHtml(l.url)}" target="_blank" rel="noopener">${text}</a>` : text;
  }).join('<br>');
  row.innerHTML = `<div class="external-close-info"><strong>${escapeHtml(item.taskId)}</strong> ${escapeHtml(item.title)}<br><small>${links}</small></div>`;
  row.appendChild(externalCloseButton('DONEにする', 'add-task-submit', async (button) => {
    button.disabled = true;
    try {
      await externalCloseMarkDone(item);
      onDone(row);
    } catch (e) {
      button.disabled = false;
      showAlert(`DONEにできなかったよ: ${e.message}`);
    }
  }));
  return row;
}

function externalCloseOpenList() {
  const dialog = externalCloseDialog('backlogでは未完了ですが、外部ではclose済みです');
  for (const item of externalCloseOpenItems()) {
    dialog.list.appendChild(externalCloseRow(item, (row) => {
      row.remove();
      if (!dialog.list.children.length) dialog.close();
    }));
  }
  dialog.actions.appendChild(externalCloseButton('閉じる', 'add-child-btn', dialog.close));
}

// 「このまま続ける」を選んだ組み合わせは、着手時に繰り返し聞かない
function externalCloseAckId(item) {
  return `${item.taskId}:${item.links.map((l) => `${l.source}#${l.key}`).join(',')}`;
}

// 画面でDOにした後に呼ぶ。確認の失敗は操作を止めない
async function externalCloseOnStart(taskId, newStatus) {
  if (newStatus !== 'do') return;
  try {
    const data = await externalCloseFetch({ taskId, refresh: '1' });
    const item = data.items[0];
    if (!item) return;
    externalCloseState.items.set(item.taskId, item);
    if (lastBoardData) renderBoard(lastBoardData);
    const acked = JSON.parse(localStorage.getItem(EXTERNAL_CLOSE_ACK_KEY) || '[]');
    if (acked.includes(externalCloseAckId(item))) return;
    const dialog = externalCloseDialog('このタスクは、外部ではclose済みです');
    dialog.list.appendChild(externalCloseRow(item, dialog.close));
    dialog.actions.appendChild(externalCloseButton('このまま続ける', 'add-child-btn', () => {
      localStorage.setItem(EXTERNAL_CLOSE_ACK_KEY, JSON.stringify([...acked, externalCloseAckId(item)].slice(-200)));
      dialog.close();
    }));
  } catch (e) {
    console.error('[external-close] check failed:', e);
  }
}

// --- 設定画面(ワークスペースごとの有効・無効) ---
const externalCloseToggleEl = document.getElementById('settings-external-close');

async function externalCloseLoadSetting(prefix) {
  externalCloseToggleEl.checked = false;
  externalCloseToggleEl.disabled = true;
  externalCloseToggleEl.dataset.prefix = prefix || '';
  if (!prefix) return;
  try {
    const res = await fetch(`/api/external-close-check-setting?prefix=${encodeURIComponent(prefix)}`);
    const data = await res.json();
    if (!res.ok || externalCloseToggleEl.dataset.prefix !== prefix) return;
    externalCloseToggleEl.checked = data.enabled;
    externalCloseToggleEl.disabled = false;
  } catch (e) {
    console.error('[external-close] setting load failed:', e);
  }
}

externalCloseToggleEl.addEventListener('change', async () => {
  const enabled = externalCloseToggleEl.checked;
  try {
    const res = await fetch('/api/external-close-check-setting', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefix: externalCloseToggleEl.dataset.prefix, enabled }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    externalCloseReset();
  } catch (e) {
    externalCloseToggleEl.checked = !enabled;
    showAlert(`設定を保存できなかったよ: ${e.message}`);
  }
});
