'use strict';

// BT-514: 画像添付の画面配線。ブラウザ実機(貼り付け・保存・拡大・削除・登録フォーム)で確認した挙動を、
// 実装の要点で固定する静的テスト。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const publicDir = path.join(__dirname, '..', 'public');
const read = (name) => fs.readFileSync(path.join(publicDir, name), 'utf8').replace(/\r\n/g, '\n'); // 作業ツリーがCRLFでも同じ判定になるよう正規化
const app = read('app.js');
const html = read('index.html');
const css = read('style.css');
const attachments = read('attachments.js');

test('index.html loads attachment-logic.js before app.js and attachments.js after it', () => {
  const logic = html.indexOf('<script src="attachment-logic.js"></script>');
  const appAt = html.indexOf('<script src="app.js"></script>');
  const dom = html.indexOf('<script src="attachments.js"></script>');
  assert.ok(logic >= 0 && appAt >= 0 && dom >= 0);
  assert.ok(logic < appAt, '純粋ロジックはapp.jsより前');
  assert.ok(appAt < dom, '画面配線はapp.jsの後(comments.jsと同じ並び)');
});

test('markdown renderer draws only attachment/pending images; external images stay text', () => {
  const start = app.indexOf('image(token) {');
  assert.ok(start >= 0, 'image renderer is customized');
  const src = app.slice(start, app.indexOf('},', start));
  assert.match(src, /attachmentLogic\.isRenderableImageUrl\(token\.href\)/);
  assert.match(src, /<img class="desc-image"/);
  assert.match(src, /loading="lazy"/);
  assert.match(src, /return escapeHtml\(token\.text \|\| ''\);/, '許可されないURLは従来どおり文字にする');
});

test('both detail modals and the edit form show the attachment strip above the description area', () => {
  // 帯は左の固定部(説明のスクロールの外)に置く
  assert.match(app, /function buildDetailSplitHtml\(\{[^}]*attachmentsHtml = ''[^}]*\}\)/);
  assert.match(app, /<div class="detail-split-fixed">\$\{headerHtml\}\$\{attachmentsHtml\}<\/div>/);
  assert.equal((app.match(/attachmentsHtml: buildTaskAttachmentStripHtml\(item\)/g) || []).length, 2, '子タスクの詳細と、親/単発の詳細の2か所');
  assert.equal((app.match(/hydrateAttachmentStrips\(body, item\)/g) || []).length, 3, '2つの詳細と編集フォーム');
  assert.match(app, /\$\{isArchivedSingle \? '' : buildTaskAttachmentStripHtml\(item\)\}\n\s+<div class="edit-task-scroll">/, '編集フォームでは固定ヘッダーの下、スクロール領域の外');
});

test('description textareas accept pasted/dropped images: edit form, quick tip edit and add form (pending mode)', () => {
  assert.match(app, /wireDescriptionImages\(descInput, \(\) => item\.id\); \/\/ BT-514: 画像の貼り付け・ドロップ/);
  assert.match(app, /wireDescriptionImages\(descInput, \(\) => item\.id\); \/\/ BT-514\n/);
  assert.match(app, /wireDescriptionImages\(addDescInput, \(\) => null, \{ strip: form\.querySelector\('\.attachment-strip\[data-pending\]'\) \}\);\n\s+clearPendingImages\(addDescInput\);/, '登録フォームはタスクIDが無い=仮保持モード。帯と結び付けてから、開くたびに前回の仮画像を捨てる');
});

test('add form uploads pending images only after the task exists, before closing the form', () => {
  const start = app.indexOf('async function submitAddTask()');
  const src = app.slice(start, app.indexOf('\n}\n', start));
  const created = src.indexOf('const created = await resp.json()');
  const finalize = src.indexOf('finalizePendingImages(');
  const close = src.indexOf('closeAddForm();', finalize);
  assert.ok(created > 0 && finalize > created, 'タスクIDが分かってからアップロードする');
  assert.ok(close > finalize, 'フォームを閉じる前に済ませる(開き直しで仮画像を捨てるため)');
  assert.match(src, /finalizePendingImages\(form\.querySelector\('#add-task-description'\), created\.id, description\)/, '実際に送った(trim後の)説明を渡す');
});

test('cards show an attachment indicator with the count, for top-level cards and mini-board children', () => {
  assert.match(app, /item\.attachmentCount > 0 \? `<span class="card-tag attachment-indicator"/);
  assert.match(app, /child\.attachmentCount > 0/);
  assert.match(app, /const metaParts = \[projectTag, category, artifactIndicator, attachmentIndicator,/);
});

test('attachments.js: paste and drop only react to image files, never to text', () => {
  assert.match(attachments, /if \(!attachmentLogic\.hasImageFiles\(e\.clipboardData\)\) return;/);
  assert.match(attachments, /if \(!attachmentLogic\.hasImageFiles\(e\.dataTransfer\)\) return;/);
  // 文字入力欄にフォーカスがある時の文書全体の貼り付けは帯へ添付しない(説明欄はtextarea側が先に受ける)
  assert.match(attachments, /active\.tagName === 'TEXTAREA'/);
});

test('attachments.js: the cache is only seeded from a detail item, so a stale detail cannot roll back the strip', () => {
  assert.match(attachments, /if \(!attachmentCache\.has\(item\.id\) && Array\.isArray\(resolved\.attachments\)\) attachmentCache\.set/);
  assert.ok(!/if \(Array\.isArray\(item\.attachments\)\) attachmentCache\.set/.test(attachments));
});

test('attachments.js: Escape closes only the lightbox (capture phase) and unreadable images become a note', () => {
  assert.match(attachments, /e\.key !== 'Escape' \|\| !imageLightboxEl[\s\S]*?e\.stopPropagation\(\);[\s\S]*?\}, true\);/);
  assert.match(attachments, /（削除済みの画像）/);
  assert.match(attachments, /img\.classList\.contains\('desc-image'\)\) markMissingImage\(img\);\n\}, true\);/, 'errorは泡立たないのでキャプチャで受ける');
});

test('upload sends the raw file as the body with an encoded filename (no base64/JSON)', () => {
  assert.match(attachments, /\/api\/upload-task-image\?taskId=\$\{encodeURIComponent\(taskId\)\}&filename=\$\{encodeURIComponent\(name\)\}/);
  assert.match(attachments, /'Content-Type': 'application\/octet-stream'/);
  assert.match(attachments, /body: file,/);
});

test('style.css defines the strip, inline image limits, lightbox above dialogs, and the image icon', () => {
  for (const selector of ['.attachment-strip', '.attachment-thumb img', '.attachment-delete-btn', '.attachment-add-btn',
    'img.desc-image', '.desc-image-missing', '.image-lightbox', '.attachment-indicator']) {
    assert.ok(css.includes(selector), `${selector} が無い`);
  }
  assert.match(css, /\.material-icon\.icon-image\s*\{[^}]*icons\/image\.svg/);
  assert.ok(fs.existsSync(path.join(publicDir, 'icons', 'image.svg')), 'アイコンのファイルがある');
  // 拡大表示は確認ダイアログ(1260)・ピッカー(1300)より前面、バックアップ進捗(2500。最前面であるべき)より後ろ
  const z = Number(/\.image-lightbox \{[^}]*z-index:\s*(\d+)/.exec(css)[1]);
  const backupZ = Number(/\.backup-progress-overlay\s*\{[^}]*z-index:\s*(\d+)/.exec(css)[1]);
  assert.ok(z > 1300 && z < backupZ, `lightbox z-index(${z})`);
  // 帯は説明の上で縮まない(説明が長くても潰れない)
  assert.match(css, /\.attachment-strip \{[^}]*flex-shrink:\s*0/);
});

test('BT-517: add form shows the same attachment strip above its description, in pending mode', () => {
  assert.match(app, /<label>説明（任意）<\/label>\n\s+\$\{attachmentLogic\.buildPendingStripHtml\(\)\}\n\s+<textarea id="add-task-description"/);
  // 帯の操作は、仮保持の帯(data-pending)なら説明欄(textarea)側の処理へ回す: ×・追加ボタン・ドロップ・文書全体の貼り付け
  assert.match(attachments, /strip\.dataset\.pending\) removePendingImage\(strip\._pendingTextarea,/);
  assert.match(attachments, /openAttachmentFilePicker\(strip\.dataset\.pending \? \{ textarea: strip\._pendingTextarea \} : \{ taskId: strip\.dataset\.taskId \}\)/);
  assert.equal((attachments.match(/if \(strip\.dataset\.pending\) handleTextareaImageFiles\(strip\._pendingTextarea,/g) || []).length, 2, 'ドロップと文書全体の貼り付け');
  // ファイル選択で足した画像も、貼り付けと同じ経路(カーソル位置に挿入)に入る
  assert.match(attachments, /if \(targetToUse\.textarea\) await handleTextareaImageFiles\(targetToUse\.textarea, files, \(\) => null\);/);
});

test('BT-517: every pending image in the strip is uploaded after the task is added, even if its reference was removed from the text', () => {
  const start = attachments.indexOf('async function finalizePendingImages(');
  const src = attachments.slice(start, attachments.indexOf('\n}\n', start));
  assert.ok(!/sentDescription\.includes\(/.test(src), '参照の有無で添付を絞らない(帯が添付全件)');
  assert.match(src, /for \(const \[blobUrl, \{ file, name \}\] of pending\)/);
});

test('BT-517: removing a pending image also removes its reference from the text and revokes the blob URL', () => {
  const start = attachments.indexOf('function removePendingImage(');
  const src = attachments.slice(start, attachments.indexOf('\n}\n', start));
  assert.match(src, /URL\.revokeObjectURL\(url\)/);
  assert.match(src, /attachmentLogic\.removeImageReference\(textarea\.value, url\)/);
  assert.match(src, /dispatchEvent\(new Event\('input'/);
});
