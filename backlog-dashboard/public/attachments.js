// タスクの画像添付(BT-514)の画面配線。純粋ロジックはattachment-logic.js、帯を置く側・説明欄の
// 描画はapp.js(詳細モーダル・編集フォーム・登録フォーム)。ここでは取得・アップロード・削除・拡大表示と、
// 説明欄への貼り付け/ドロップを持つ。
//
// 画像は貼った時点でサーバーへ保存される(説明欄の保存を待たない)。説明欄に参照を差し込むのは
// カーソル位置への挿入(A)、詳細モーダルの説明欄の上にある帯(B)は添付全件の一覧で、削除もそこから行う。
// 登録フォームはタスクがまだ無いため、画像はブラウザで仮保持し、タスク追加後にアップロードして参照を差し替える。

// タスクID -> 添付配列(貼った順)。アップロード・削除の直後に更新し、WS再描画後も帯を即座に出せるようにする
const attachmentCache = new Map();
const attachmentFetching = new Set();

function attachmentStripsFor(taskId, root = document) {
  return [...root.querySelectorAll('.attachment-strip')].filter(el => el.dataset.taskId === taskId);
}

function resolveItemAttachments(item) {
  const resolved = attachmentLogic.resolveAttachments(item, attachmentCache.get(item.id));
  // キャッシュがまだ無い時だけ、詳細取得の結果を初期値にする(あるキャッシュは古い詳細で上書きしない)
  if (!attachmentCache.has(item.id) && Array.isArray(resolved.attachments)) attachmentCache.set(item.id, resolved.attachments);
  return resolved;
}

// app.jsから呼ぶ: 説明欄の上に置く帯のHTML
function buildTaskAttachmentStripHtml(item) {
  if (!item || !item.id || item.id === '-') return '';
  return attachmentLogic.buildStripHtml(item.id, resolveItemAttachments(item).attachments);
}

// app.jsから呼ぶ: 帯を描画した直後に呼び、キャッシュが無い・古い時だけ取得する
function hydrateAttachmentStrips(root, item) {
  if (!root || !item || !item.id) return;
  if (attachmentStripsFor(item.id, root).length === 0) return;
  if (resolveItemAttachments(item).needsFetch) loadTaskAttachments(item.id);
}

function renderAttachmentStrips(taskId) {
  const attachments = attachmentCache.has(taskId) ? attachmentCache.get(taskId) : null;
  for (const strip of attachmentStripsFor(taskId)) {
    strip.innerHTML = attachmentLogic.buildStripInnerHtml(attachments);
  }
}

async function loadTaskAttachments(taskId) {
  if (attachmentFetching.has(taskId)) return;
  attachmentFetching.add(taskId);
  try {
    const resp = await fetch(`/api/task-attachments?taskId=${encodeURIComponent(taskId)}`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    attachmentCache.set(taskId, data.attachments || []);
  } catch (e) {
    console.error('[attachments] load failed:', e);
    if (!attachmentCache.has(taskId)) attachmentCache.set(taskId, []);
  } finally {
    attachmentFetching.delete(taskId);
  }
  renderAttachmentStrips(taskId);
}

const UPLOAD_ERROR_MESSAGES = {
  too_large: '画像が大きすぎるよ（1枚10MBまで）',
  unsupported_type: '添付できるのは png / jpeg / gif / webp の画像だけだよ',
  not_found: 'タスクが見つからなかったよ',
  backup_in_progress: 'バックアップ中のため、少し待ってからもう一度試してね',
};

async function uploadTaskImage(taskId, file, name) {
  const resp = await fetch(`/api/upload-task-image?taskId=${encodeURIComponent(taskId)}&filename=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  });
  let data = {};
  try { data = await resp.json(); } catch (e) { /* 本文なし */ }
  if (!resp.ok) {
    const err = new Error(UPLOAD_ERROR_MESSAGES[data.error] || `アップロードに失敗したよ（${data.error || resp.status}）`);
    err.code = data.error;
    throw err;
  }
  const list = attachmentCache.get(taskId) || [];
  attachmentCache.set(taskId, [...list, data.attachment]);
  renderAttachmentStrips(taskId);
  return data.attachment;
}

// 選んだ・貼った・ドロップした画像を順にアップロードし、成功した添付を返す。
// 大きすぎる画像と通信エラーは、まとめて1回だけ知らせる(画像以外は黙って無視)
async function uploadFilesToTask(taskId, files) {
  const { accepted, tooLarge } = attachmentLogic.pickImageFiles(files);
  const problems = tooLarge.map(f => `${f.name || '画像'}: 大きすぎるよ（1枚10MBまで）`);
  const done = [];
  const now = new Date();
  for (let i = 0; i < accepted.length; i += 1) {
    const file = accepted[i];
    const name = attachmentLogic.nameForFile(file, now, i);
    try {
      done.push({ attachment: await uploadTaskImage(taskId, file, name), file });
    } catch (e) {
      problems.push(`${name}: ${e.message}`);
    }
  }
  if (problems.length > 0 && typeof showAlert === 'function') await showAlert(problems.join('\n'));
  return done.map(d => d.attachment);
}

// --- 説明欄(textarea)への貼り付け・ドロップ ---

function insertIntoTextarea(textarea, snippet) {
  const start = Number.isInteger(textarea.selectionStart) ? textarea.selectionStart : textarea.value.length;
  const end = Number.isInteger(textarea.selectionEnd) ? textarea.selectionEnd : start;
  const next = attachmentLogic.insertAtCursor(textarea.value, start, end, snippet);
  textarea.value = next.value;
  textarea.setSelectionRange(next.cursor, next.cursor);
  // 保存ボタンの有効化・分割プレビューの更新は、入力イベントを契機に動いている
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

function pendingImagesOf(textarea) {
  if (!textarea._pendingImages) textarea._pendingImages = new Map();
  return textarea._pendingImages;
}

// 登録フォームを開き直す時などに、アップロード前の仮画像を捨てる
function clearPendingImages(textarea) {
  if (!textarea || !textarea._pendingImages) return;
  for (const url of textarea._pendingImages.keys()) URL.revokeObjectURL(url);
  textarea._pendingImages.clear();
}

async function handleTextareaImageFiles(textarea, files, getTaskId) {
  const taskId = getTaskId();
  const { accepted, tooLarge } = attachmentLogic.pickImageFiles(files);
  if (accepted.length === 0 && tooLarge.length === 0) return;
  if (!taskId) {
    // 登録フォーム: タスクがまだ無いので、ブラウザで仮保持して仮URLで見せる(追加後にアップロードする)
    const now = new Date();
    accepted.forEach((file, i) => {
      const name = attachmentLogic.nameForFile(file, now, i);
      const url = URL.createObjectURL(file);
      pendingImagesOf(textarea).set(url, { file, name });
      insertIntoTextarea(textarea, attachmentLogic.markdownFor(name, url));
    });
    if (tooLarge.length > 0 && typeof showAlert === 'function') {
      await showAlert(tooLarge.map(f => `${f.name || '画像'}: 大きすぎるよ（1枚10MBまで）`).join('\n'));
    }
    return;
  }
  textarea.classList.add('image-uploading');
  try {
    const uploaded = await uploadFilesToTask(taskId, [...accepted, ...tooLarge]);
    for (const att of uploaded) insertIntoTextarea(textarea, attachmentLogic.markdownFor(att.name, att.url));
  } finally {
    textarea.classList.remove('image-uploading');
  }
}

// app.jsから呼ぶ: 説明欄のtextareaに、画像の貼り付け(Ctrl+V)とドロップを被せる。
// getTaskIdが空を返す間(登録フォーム)は仮保持モードで動く。文字の貼り付けには干渉しない
function wireDescriptionImages(textarea, getTaskId) {
  if (!textarea || textarea.dataset.imagesWired) return;
  textarea.dataset.imagesWired = '1';
  textarea.addEventListener('paste', (e) => {
    if (!attachmentLogic.hasImageFiles(e.clipboardData)) return;
    e.preventDefault();
    e.stopPropagation(); // 文書全体の貼り付け(帯への添付)と二重に処理しない
    handleTextareaImageFiles(textarea, e.clipboardData.files, getTaskId);
  });
  const isFileDrag = (e) => !!e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  textarea.addEventListener('dragover', (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    textarea.classList.add('image-drop-over');
  });
  textarea.addEventListener('dragleave', () => textarea.classList.remove('image-drop-over'));
  textarea.addEventListener('drop', (e) => {
    textarea.classList.remove('image-drop-over');
    if (!attachmentLogic.hasImageFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    handleTextareaImageFiles(textarea, e.dataTransfer.files, getTaskId);
  });
}

// app.jsから呼ぶ: 登録フォームでタスクが作られた後に、説明欄に残っている仮画像をアップロードして参照を差し替える。
// sentDescriptionは実際にadd-taskへ送った説明。差し替えた結果が違えばupdate-taskで説明を直す。
async function finalizePendingImages(textarea, taskId, sentDescription) {
  const pending = textarea && textarea._pendingImages;
  if (!pending || pending.size === 0) return;
  const map = {};
  const failed = [];
  const problems = [];
  for (const [blobUrl, { file, name }] of pending) {
    if (!sentDescription.includes(`](${blobUrl})`)) continue; // 参照を消した画像は添付しない
    try {
      map[blobUrl] = (await uploadTaskImage(taskId, file, name)).url;
    } catch (e) {
      failed.push(blobUrl);
      problems.push(`${name}: ${e.message}`);
    }
  }
  const next = attachmentLogic.replaceFailedImages(attachmentLogic.replaceImageUrls(sentDescription, map), failed);
  clearPendingImages(textarea);
  if (next !== sentDescription) {
    try {
      await fetch('/api/update-task', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId, description: next }),
      });
    } catch (e) {
      console.error('[attachments] description update failed:', e);
    }
  }
  if (problems.length > 0 && typeof showAlert === 'function') await showAlert(`一部の画像を添付できなかったよ\n${problems.join('\n')}`);
}

// --- 拡大表示 ---

let imageLightboxEl = null;

function closeImageLightbox() {
  if (imageLightboxEl) imageLightboxEl.classList.remove('image-lightbox-visible');
}

function openImageLightbox(src, name) {
  if (!imageLightboxEl) {
    imageLightboxEl = document.createElement('div');
    imageLightboxEl.className = 'image-lightbox';
    imageLightboxEl.innerHTML = '<img alt=""><div class="image-lightbox-caption"></div>';
    imageLightboxEl.addEventListener('click', closeImageLightbox);
    document.body.appendChild(imageLightboxEl);
  }
  imageLightboxEl.querySelector('img').src = src;
  imageLightboxEl.querySelector('img').alt = name || '';
  imageLightboxEl.querySelector('.image-lightbox-caption').textContent = name || '';
  imageLightboxEl.classList.add('image-lightbox-visible');
}

// 拡大中のEscは、背後のモーダルを閉じずに拡大だけ閉じる(キャプチャ段階で先に受ける)
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !imageLightboxEl || !imageLightboxEl.classList.contains('image-lightbox-visible')) return;
  e.stopPropagation();
  e.preventDefault();
  closeImageLightbox();
}, true);

// --- 帯・本文の画像の操作(イベント委譲。モーダルが作り直されても配線し直さなくてよい) ---

let attachmentFileInput = null;
let attachmentFileInputTaskId = null;

function openAttachmentFilePicker(taskId) {
  if (!attachmentFileInput) {
    attachmentFileInput = document.createElement('input');
    attachmentFileInput.type = 'file';
    attachmentFileInput.multiple = true;
    attachmentFileInput.accept = attachmentLogic.ALLOWED_TYPES.join(',');
    attachmentFileInput.hidden = true;
    attachmentFileInput.addEventListener('change', async () => {
      const files = [...attachmentFileInput.files];
      const taskIdToUse = attachmentFileInputTaskId;
      attachmentFileInput.value = '';
      if (taskIdToUse && files.length > 0) await uploadFilesToTask(taskIdToUse, files);
    });
    document.body.appendChild(attachmentFileInput);
  }
  attachmentFileInputTaskId = taskId;
  attachmentFileInput.click();
}

async function deleteTaskAttachment(taskId, attachmentId) {
  const ok = typeof showConfirm === 'function' ? await showConfirm('この画像を削除してよいかな？\n（説明欄に貼った参照は「削除済みの画像」と表示されるよ）') : true;
  if (!ok) return;
  const deleted = (attachmentCache.get(taskId) || []).find(a => a.id === attachmentId);
  try {
    const resp = await fetch('/api/delete-task-attachment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attachmentId }),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    attachmentCache.set(taskId, (attachmentCache.get(taskId) || []).filter(a => a.id !== attachmentId));
    renderAttachmentStrips(taskId);
    // 本文に残っている参照は、次に表示した時に読み込めずに「削除済み」と出る。今開いている本文も同様にする
    if (deleted) {
      document.querySelectorAll('img.desc-image').forEach(img => {
        if (img.getAttribute('src') === deleted.url) markMissingImage(img);
      });
    }
  } catch (e) {
    console.error('[attachments] delete failed:', e);
    if (typeof showAlert === 'function') showAlert('削除に失敗したよ');
  }
}

function markMissingImage(img) {
  const span = document.createElement('span');
  span.className = 'desc-image-missing';
  span.textContent = '（削除済みの画像）';
  img.replaceWith(span);
}

document.addEventListener('click', (e) => {
  const target = e.target;
  if (!target || !target.closest) return;
  const strip = target.closest('.attachment-strip');
  const deleteBtn = target.closest('.attachment-delete-btn');
  if (strip && deleteBtn) {
    e.preventDefault();
    const thumb = deleteBtn.closest('.attachment-thumb');
    deleteTaskAttachment(strip.dataset.taskId, Number(thumb && thumb.dataset.attachmentId));
    return;
  }
  if (strip && target.closest('.attachment-add-btn')) {
    e.preventDefault();
    openAttachmentFilePicker(strip.dataset.taskId);
    return;
  }
  const thumbImg = strip && target.closest('.attachment-thumb img');
  const bodyImg = target.closest('img.desc-image');
  const img = thumbImg || bodyImg;
  if (img) {
    e.preventDefault();
    openImageLightbox(img.getAttribute('src'), img.getAttribute('alt'));
  }
});

// 読み込めない画像(削除済み・ファイルが無い)は、壊れた画像アイコンではなく文言にする。errorは泡立たないためキャプチャで受ける
document.addEventListener('error', (e) => {
  const img = e.target;
  if (img && img.tagName === 'IMG' && img.classList.contains('desc-image')) markMissingImage(img);
}, true);

// 帯へのドロップ(詳細モーダル・編集フォームの、説明欄の上)
document.addEventListener('dragover', (e) => {
  const strip = e.target && e.target.closest && e.target.closest('.attachment-strip');
  if (!strip || !e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
  e.preventDefault();
  strip.classList.add('attachment-drop-over');
});
document.addEventListener('dragleave', (e) => {
  const strip = e.target && e.target.closest && e.target.closest('.attachment-strip');
  if (strip) strip.classList.remove('attachment-drop-over');
});
document.addEventListener('drop', (e) => {
  const strip = e.target && e.target.closest && e.target.closest('.attachment-strip');
  if (!strip) return;
  strip.classList.remove('attachment-drop-over');
  if (!attachmentLogic.hasImageFiles(e.dataTransfer)) return;
  e.preventDefault();
  uploadFilesToTask(strip.dataset.taskId, e.dataTransfer.files);
});

// 詳細モーダルを開いていて、文字入力欄にフォーカスが無い時のCtrl+Vは、そのタスクの帯へ添付する
// (説明欄での貼り付けは、textarea側が先に受けて本文にも差し込む)
document.addEventListener('paste', (e) => {
  if (e.defaultPrevented || !attachmentLogic.hasImageFiles(e.clipboardData)) return;
  const active = document.activeElement;
  if (active && (active.tagName === 'TEXTAREA' || (active.tagName === 'INPUT' && active.type !== 'checkbox' && active.type !== 'radio') || active.isContentEditable)) return;
  const strips = [...document.querySelectorAll('.attachment-strip')].filter(el => el.offsetParent !== null);
  const strip = strips[strips.length - 1]; // 一番手前(後から開いた)モーダルの帯
  if (!strip) return;
  e.preventDefault();
  uploadFilesToTask(strip.dataset.taskId, e.clipboardData.files);
});
