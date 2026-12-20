'use strict';

// タスクへの画像添付(BT-513)のHTTP API。comments-api.jsと同じく、DB取得・body読み取り・
// 変更通知(broadcast)は依存注入で受け取る。
//   POST /api/upload-task-image?taskId=XX-001&filename=a.png&actor=claude-code
//                                      画像のバイナリを本文にそのまま送る(10MBまで、png/jpeg/gif/webp)。追加(履歴には記録しない)
//   GET  /api/task-attachments?taskId=XX-001   添付全件(貼った順)
//   POST /api/delete-task-attachment {attachmentId}   削除(DBの行とファイル)
//   GET  /api/task-image/<内部ID>/<保存名>      登録済みの画像の配信(UIの<img>用)

const fs = require('node:fs');
const attachmentsRepo = require('./db/attachments-repo');
const tasksRepo = require('./db/tasks-repo');

const STATUS_BY_CODE = {
  invalid_request: 400,
  invalid_body: 400,
  not_found: 404,
  attachment_not_found: 404,
  too_large: 413,
  unsupported_type: 415,
};

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(body));
}

function sendError(res, e, extraHeaders) {
  sendJson(res, STATUS_BY_CODE[e.code] || 500, { error: e.code || 'internal_error', message: e.message }, extraHeaders);
}

function invalidRequest(message) {
  const err = new Error(message);
  err.code = 'invalid_request';
  return err;
}

function tooLarge() {
  const err = new Error(`画像は${attachmentsRepo.MAX_BYTES / 1024 / 1024}MB以内にしてください`);
  err.code = 'too_large';
  return err;
}

/** リクエスト本文をBufferで読む。上限を超えたら、残りは捨てつつtoo_largeで失敗する。 */
function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      reject(tooLarge());
      return;
    }
    const chunks = [];
    let total = 0;
    let exceeded = false;
    req.on('data', chunk => {
      if (exceeded) return;
      total += chunk.length;
      if (total > maxBytes) { exceeded = true; chunks.length = 0; return; }
      chunks.push(chunk);
    });
    req.on('end', () => (exceeded ? reject(tooLarge()) : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

/**
 * @param {{getDb: () => object, attachmentsDir: string, readRequestBody: (req) => Promise<object>, onChange: () => void}} deps
 * @returns {(req, res) => boolean} 処理した場合true(未処理ならfalseを返し呼び出し側が続行する)
 */
function createAttachmentsApi({ getDb, attachmentsDir, readRequestBody, onChange }) {
  function handleUpload(req, res) {
    let params;
    try {
      params = new URL(req.url, 'http://localhost').searchParams;
    } catch {
      sendError(res, invalidRequest('invalid url'));
      req.resume();
      return;
    }
    const taskId = params.get('taskId');
    if (!taskId) {
      sendError(res, invalidRequest('taskId is required'));
      req.resume();
      return;
    }
    readRawBody(req, attachmentsRepo.MAX_BYTES).then(buffer => {
      try {
        const result = attachmentsRepo.addAttachment(getDb(), attachmentsDir, taskId, {
          buffer,
          filename: params.get('filename'),
          actor: tasksRepo.normalizeActor(params.get('actor')),
        });
        sendJson(res, 200, { ok: true, taskId, ...result });
        onChange();
      } catch (e) {
        sendError(res, e);
      }
    }).catch(e => {
      // 本文を読み切れなかった(上限超過・通信エラー)。接続は使い回さず閉じる。
      sendError(res, e.code ? e : invalidRequest('failed to read request body'), { Connection: 'close' });
    });
  }

  function handleImage(req, res) {
    const m = /^\/api\/task-image\/(\d+)\/([^/?#]+)(?:\?.*)?$/.exec(req.url);
    if (!m) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    let storedName;
    try { storedName = decodeURIComponent(m[2]); } catch { storedName = ''; }
    const found = attachmentsRepo.resolveImage(getDb(), attachmentsDir, m[1], storedName);
    if (!found) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    fs.readFile(found.filePath, (err, data) => {
      if (err) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      // 保存名はUUIDで内容が変わらないため、長めにキャッシュしてよい。画像以外として解釈させない。
      res.writeHead(200, {
        'Content-Type': found.mime,
        'Content-Length': data.length,
        'Cache-Control': 'private, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(data);
    });
  }

  return function handle(req, res) {
    if (req.method === 'POST' && (req.url === '/api/upload-task-image' || req.url.startsWith('/api/upload-task-image?'))) {
      handleUpload(req, res);
      return true;
    }

    if (req.method === 'GET' && req.url.startsWith('/api/task-image/')) {
      handleImage(req, res);
      return true;
    }

    if (req.method === 'GET' && (req.url === '/api/task-attachments' || req.url.startsWith('/api/task-attachments?'))) {
      try {
        const taskId = new URL(req.url, 'http://localhost').searchParams.get('taskId');
        if (!taskId) throw invalidRequest('taskId is required');
        sendJson(res, 200, attachmentsRepo.listAttachments(getDb(), taskId));
      } catch (e) {
        sendError(res, e);
      }
      return true;
    }

    if (req.method === 'POST' && req.url === '/api/delete-task-attachment') {
      readRequestBody(req).then(body => {
        try {
          const b = body || {};
          if (!Number.isInteger(b.attachmentId)) throw invalidRequest('attachmentId must be an integer');
          sendJson(res, 200, { ok: true, ...attachmentsRepo.deleteAttachment(getDb(), attachmentsDir, b.attachmentId) });
          onChange();
        } catch (e) {
          sendError(res, e);
        }
      }).catch(() => {
        sendJson(res, 400, { error: 'Invalid JSON body' });
      });
      return true;
    }

    return false;
  };
}

module.exports = { createAttachmentsApi };
