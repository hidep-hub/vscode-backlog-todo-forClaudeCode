'use strict';

// BT-548: 設定画面の「アバター」タブ。一覧・画像の差し替え(位置と拡大の調整)・初期画像に戻す。
(function () {
  const STAGE = 200; // 調整用の枠(px)
  const OUTPUT = 256; // 保存するPNGの一辺(px)
  const tabEl = document.getElementById('settings-tab-avatar');
  const listEl = document.getElementById('avatar-settings-list');
  const editorEl = document.getElementById('avatar-editor');
  const canvas = document.getElementById('avatar-editor-canvas');
  const zoomEl = document.getElementById('avatar-editor-zoom');
  const titleEl = document.getElementById('avatar-editor-title');
  const saveBtn = document.getElementById('avatar-editor-save');
  const statusEl = document.getElementById('avatar-settings-status');
  const fileEl = document.getElementById('avatar-file');
  let edit = null; // {agent, image, zoom, dx, dy}
  let pickingAgent = null;

  function setStatus(text) {
    statusEl.textContent = text;
  }

  function renderList() {
    listEl.innerHTML = avatarLogic.AGENT_IDS.map(id => {
      const meta = avatarLogic.agentMeta(id);
      // 初期画像はコメント欄と同じAIごとの色の丸にする(BT-563)
      const color = meta.custom ? ' is-custom' : ` ${commentLogic.commentAgentMeta(id).avatarClass || ''}`;
      const image = id === 'user' && !meta.custom
        ? '<span class="material-icon icon-person" aria-hidden="true"></span>'
        : `<img src="${meta.icon}" alt="">`;
      return `<li class="avatar-row" data-agent="${id}">`
        + `<span class="avatar-preview${color}">${image}</span>`
        + `<span class="avatar-name">${meta.label}</span>`
        + '<button type="button" class="avatar-change-btn">画像を変更</button>'
        + `<button type="button" class="avatar-reset-btn"${meta.custom ? '' : ' disabled'}>初期画像に戻す</button></li>`;
    }).join('');
  }

  function closeEditor() {
    edit = null;
    editorEl.hidden = true;
    tabEl.classList.remove('is-editing');
  }

  function draw(target, size) {
    const p = avatarLogic.computePlacement({ w: edit.image.naturalWidth, h: edit.image.naturalHeight, stage: STAGE, zoom: edit.zoom, dx: edit.dx, dy: edit.dy });
    Object.assign(edit, { zoom: p.zoom, dx: p.dx, dy: p.dy });
    const ctx = target.getContext('2d');
    const k = size / STAGE;
    ctx.clearRect(0, 0, size, size);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(edit.image, p.x * k, p.y * k, p.width * k, p.height * k);
  }

  function openEditor(agent, file) {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      edit = { agent, image, zoom: 1, dx: 0, dy: 0 };
      zoomEl.min = String(avatarLogic.minZoom(image.naturalWidth, image.naturalHeight));
      zoomEl.max = String(avatarLogic.MAX_ZOOM);
      zoomEl.value = '1';
      titleEl.textContent = `${avatarLogic.agentMeta(agent).label} の画像を調整`;
      editorEl.hidden = false;
      tabEl.classList.add('is-editing'); // 画面の高さを抑えるため、調整中は一覧とサンプルを隠す
      setStatus('');
      draw(canvas, STAGE);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      setStatus('画像を読み込めなかったよ');
    };
    image.src = url;
  }

  async function apply(request, doneMessage) {
    try {
      const res = await request();
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setStatus(data.message || (res.status === 404 ? 'サーバーを再起動すると使えるようになるよ' : '保存に失敗したよ'));
        return false;
      }
      avatarLogic.setCustomAvatars(data.avatars);
      renderList();
      populateCardAvatarSettings();
      setStatus(doneMessage);
      return true;
    } catch {
      setStatus('サーバーに接続できなかったよ');
      return false;
    }
  }

  listEl.addEventListener('click', (e) => {
    const row = e.target.closest('.avatar-row');
    if (!row) return;
    const agent = row.dataset.agent;
    if (e.target.closest('.avatar-change-btn')) {
      pickingAgent = agent;
      fileEl.value = '';
      fileEl.click();
    } else if (e.target.closest('.avatar-reset-btn')) {
      closeEditor();
      apply(() => fetch('/api/delete-avatar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent }),
      }), '初期画像に戻したよ');
    }
  });

  fileEl.addEventListener('change', () => {
    const file = fileEl.files && fileEl.files[0];
    if (file && pickingAgent) openEditor(pickingAgent, file);
  });

  zoomEl.addEventListener('input', () => {
    if (!edit) return;
    edit.zoom = Number(zoomEl.value);
    draw(canvas, STAGE);
  });

  canvas.addEventListener('pointerdown', (e) => {
    if (!edit) return;
    canvas.setPointerCapture(e.pointerId);
    let last = { x: e.clientX, y: e.clientY };
    const move = (ev) => {
      edit.dx += ev.clientX - last.x;
      edit.dy += ev.clientY - last.y;
      last = { x: ev.clientX, y: ev.clientY };
      draw(canvas, STAGE);
    };
    const end = () => {
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerup', end);
      canvas.removeEventListener('pointercancel', end);
    };
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
  });

  document.getElementById('avatar-editor-cancel').addEventListener('click', closeEditor);

  saveBtn.addEventListener('click', () => {
    if (!edit) return;
    const agent = edit.agent;
    const output = document.createElement('canvas');
    output.width = OUTPUT;
    output.height = OUTPUT;
    draw(output, OUTPUT);
    saveBtn.disabled = true;
    output.toBlob(async (blob) => {
      const ok = await apply(() => fetch(`/api/upload-avatar?agent=${encodeURIComponent(agent)}`, { method: 'POST', body: blob }), '保存したよ');
      saveBtn.disabled = false;
      if (ok) closeEditor();
    }, 'image/png');
  });

  window.renderAvatarSettings = () => {
    closeEditor();
    setStatus('');
    renderList();
  };
})();
