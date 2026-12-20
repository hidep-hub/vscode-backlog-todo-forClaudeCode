'use strict';

// タスクへの画像添付(BT-513)のリポジトリ層。task_attachmentsはschema.jsで定義。
// 実体は<attachmentsDir>/<task_id>/<uuid>.<ext>に保存し、DBにはメタ情報だけを持つ。
// コメント(BM-136)と同じく履歴(task_events)には記録せず、tasks.updated_at / updated_byも更新しない(サイレント)。
// フォルダ名・URLは表示IDではなく内部ID(tasks.id)で組み立てる(move-taskで表示IDが変わっても壊れない)。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const tasksRepo = require('./tasks-repo');
const { fail } = require('./name-normalizer');

const MAX_BYTES = 10 * 1024 * 1024; // 1枚あたりの上限(10MB)
const MAX_NAME_LENGTH = 200; // 元ファイル名の保存上限(文字数)

/**
 * 画像の種類を先頭バイト(マジックナンバー)で判定する。ヘッダのContent-Typeや拡張子は信用しない。
 * SVGは対象外(スクリプトを含められるため)。
 * @returns {{mime: string, ext: string} | null}
 */
function sniffImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  const head6 = buf.subarray(0, 6).toString('latin1');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return { mime: 'image/gif', ext: 'gif' };
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}

/** 元ファイル名を表示用に整える。パス区切り以前・制御文字を除き、長すぎれば切る。空なら既定名。 */
function cleanOriginalName(name) {
  let s = typeof name === 'string' ? name : '';
  s = s.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const chars = [...s];
  if (chars.length > MAX_NAME_LENGTH) s = chars.slice(0, MAX_NAME_LENGTH).join('');
  return s || 'image';
}

function imageUrl(taskId, storedName) {
  return `/api/task-image/${taskId}/${storedName}`;
}

function toAttachmentItem(row) {
  return {
    id: row.id,
    name: row.original_name,
    mime: row.mime,
    sizeBytes: row.size_bytes,
    url: imageUrl(row.task_id, row.stored_name),
    createdAt: row.created_at,
    createdBy: row.created_by,
  };
}

function countFor(db, taskId) {
  return db.prepare('SELECT COUNT(*) AS n FROM task_attachments WHERE task_id = ?').get(taskId).n;
}

/**
 * 画像を1枚添付する。サイズ超過はtoo_large、画像以外はunsupported_type、タスク無しはnot_found。
 * DBへの記録に失敗した場合は、書き込んだファイルを消して例外を投げ直す。
 * @returns {{attachment: object, attachmentCount: number}}
 */
function addAttachment(db, attachmentsDir, displayId, { buffer, filename, actor = 'user' }) {
  const task = tasksRepo.getByDisplayId(db, displayId);
  if (!task) throw fail('not_found', `Task not found: ${displayId}`);
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw fail('invalid_body', '画像データが空です');
  if (buffer.length > MAX_BYTES) throw fail('too_large', `画像は${MAX_BYTES / 1024 / 1024}MB以内にしてください`);
  const kind = sniffImage(buffer);
  if (!kind) throw fail('unsupported_type', '添付できるのはpng/jpeg/gif/webpの画像だけです');

  const storedName = `${crypto.randomUUID()}.${kind.ext}`;
  const dir = path.join(attachmentsDir, String(task.id));
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, storedName);
  fs.writeFileSync(filePath, buffer);
  try {
    const result = db.prepare(`INSERT INTO task_attachments
      (task_id, stored_name, original_name, mime, size_bytes, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(task.id, storedName, cleanOriginalName(filename), kind.mime, buffer.length, new Date().toISOString(), actor);
    const row = db.prepare('SELECT * FROM task_attachments WHERE id = ?').get(result.lastInsertRowid);
    return { attachment: toAttachmentItem(row), attachmentCount: countFor(db, task.id) };
  } catch (e) {
    try { fs.unlinkSync(filePath); } catch { /* 残っても参照されないだけ */ }
    throw e;
  }
}

/**
 * 添付を削除する(DBの行とファイル)。ファイルが既に無くてもDBの行は消す。
 * @returns {{taskId: string, attachmentCount: number}} 対象タスクの表示IDと削除後の件数
 */
function deleteAttachment(db, attachmentsDir, attachmentId) {
  const row = db.prepare(`SELECT a.*, k.display_id AS display_id FROM task_attachments a
    JOIN tasks k ON k.id = a.task_id WHERE a.id = ?`).get(attachmentId);
  if (!row) throw fail('attachment_not_found', `添付が見つかりません: ${attachmentId}`);
  db.prepare('DELETE FROM task_attachments WHERE id = ?').run(row.id);
  try { fs.unlinkSync(path.join(attachmentsDir, String(row.task_id), row.stored_name)); } catch { /* 既に無ければ何もしない */ }
  return { taskId: row.display_id, attachmentCount: countFor(db, row.task_id) };
}

/** タスク1件の添付全件(古い順＝貼った順)。taskIdは内部ID(tasks.id)。 */
function listAttachmentsForTaskId(db, taskId) {
  return db.prepare('SELECT * FROM task_attachments WHERE task_id = ? ORDER BY id').all(taskId).map(toAttachmentItem);
}

/**
 * 表示IDでタスクを引いて、添付全件を返す。タスクが無ければnot_found。
 * @returns {{taskId: string, attachments: Array}}
 */
function listAttachments(db, displayId) {
  const task = tasksRepo.getByDisplayId(db, displayId);
  if (!task) throw fail('not_found', `Task not found: ${displayId}`);
  return { taskId: displayId, attachments: listAttachmentsForTaskId(db, task.id) };
}

/**
 * board配信用の件数。全件(URL等)はboardに載せず、詳細取得(GET /api/task/:id)に任せる。
 * taskIdsを省略/nullにすると全タスク分、配列を渡すとそのタスクだけ。
 * @returns {Object<number, number>} 内部task_idをキーとする件数(添付が無いタスクは含まない)
 */
function countsForTasks(db, taskIds = null) {
  const scoped = Array.isArray(taskIds);
  if (scoped && taskIds.length === 0) return {};
  const where = scoped ? `WHERE task_id IN (${taskIds.map(() => '?').join(',')})` : '';
  const rows = db.prepare(`SELECT task_id, COUNT(*) AS cnt FROM task_attachments ${where} GROUP BY task_id`)
    .all(...(scoped ? taskIds : []));
  const byTaskId = {};
  for (const r of rows) byTaskId[r.task_id] = r.cnt;
  return byTaskId;
}

/**
 * 画像配信用に、登録済みの添付だけをファイルパスに解決する。
 * DBに無い名前は引けないので、パストラバーサルや未登録ファイルの配信はここで止まる。
 * @returns {{filePath: string, mime: string} | null}
 */
function resolveImage(db, attachmentsDir, taskId, storedName) {
  if (!/^\d+$/.test(String(taskId)) || typeof storedName !== 'string') return null;
  const row = db.prepare('SELECT mime, task_id, stored_name FROM task_attachments WHERE task_id = ? AND stored_name = ?')
    .get(Number(taskId), storedName);
  if (!row) return null;
  return { filePath: path.join(attachmentsDir, String(row.task_id), row.stored_name), mime: row.mime };
}

module.exports = {
  MAX_BYTES, sniffImage, cleanOriginalName, imageUrl,
  addAttachment, deleteAttachment, listAttachments, listAttachmentsForTaskId, countsForTasks, resolveImage,
};
