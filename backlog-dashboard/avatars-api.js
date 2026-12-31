'use strict';

// アバター画像の差し替え(BT-548)のHTTP API。DBは使わず、<backlogDir>/avatars/<agent>.png の有無だけで持つ。
// 画像は画面側で256x256のPNGに整えてから送る(丸抜きはせず、表示側のCSSで丸くする)。
//   GET  /api/avatars                     差し替え済みの一覧 {avatars: {agent: url}}
//   GET  /api/avatar/<agent>?v=...        画像の配信(差し替えが無ければ初期画像。BT-560)
//   POST /api/upload-avatar?agent=<agent> PNGのバイナリを本文にそのまま送る(1MBまで)
//   POST /api/delete-avatar {agent}       初期画像に戻す

const fs = require('node:fs');
const path = require('node:path');
const { sniffImage } = require('./db/attachments-repo');

const AGENTS = ['claude-code', 'codex', 'kiro', 'kiro-crew', 'user'];
// 初期画像(public/avatar-logic.jsのicon)。説明欄は差し替えの有無を知らずに同じURLを参照する(BT-560)
const DEFAULT_ICONS = {
  'claude-code': 'claude-icon.png',
  codex: 'codex-icon.svg',
  kiro: 'kiro-run-icon.png',
  'kiro-crew': 'kiro-crew-icon.png',
  user: 'icons/person.svg',
};
const MAX_BYTES = 1024 * 1024;
const MAX_DRAIN_BYTES = 32 * 1024 * 1024;

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

// 上限超過でも受け切ってから応答する(途中で閉じると、送信側が413を読めないため)
function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_DRAIN_BYTES) { req.destroy(); return; }
      if (total <= maxBytes) chunks.push(chunk);
    });
    req.on('end', () => resolve(total > maxBytes ? null : Buffer.concat(chunks)));
    req.on('error', reject);
    req.on('close', () => { if (!req.complete) reject(new Error('request closed')); });
  });
}

/**
 * @param {{avatarsDir: string, readRequestBody: (req) => Promise<object>, onChange: () => void}} deps
 */
function createAvatarsApi({ avatarsDir, readRequestBody, onChange }) {
  const filePath = agent => path.join(avatarsDir, `${agent}.png`);

  function list() {
    const avatars = {};
    for (const agent of AGENTS) {
      try {
        const version = Math.floor(fs.statSync(filePath(agent)).mtimeMs);
        avatars[agent] = `/api/avatar/${agent}?v=${version}`;
      } catch { /* 差し替えなし */ }
    }
    return avatars;
  }

  function handleUpload(req, res) {
    const agent = new URL(req.url, 'http://localhost').searchParams.get('agent');
    if (!AGENTS.includes(agent)) {
      sendJson(res, 400, { error: 'invalid_agent', message: '対象が不正です' });
      req.resume();
      return;
    }
    readRawBody(req, MAX_BYTES).then(buffer => {
      if (!buffer) return sendJson(res, 413, { error: 'too_large', message: '画像は1MB以内にしてください' });
      if (sniffImage(buffer)?.ext !== 'png') return sendJson(res, 415, { error: 'unsupported_type', message: 'PNG画像を送ってください' });
      try {
        fs.mkdirSync(avatarsDir, { recursive: true });
        fs.writeFileSync(filePath(agent), buffer);
      } catch (e) {
        return sendJson(res, 500, { error: 'internal_error', message: e.message });
      }
      sendJson(res, 200, { ok: true, agent, avatars: list() });
      onChange();
    }).catch(() => sendJson(res, 400, { error: 'invalid_request', message: 'failed to read request body' }));
  }

  function sendImage(res, data, type, cacheControl) {
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': data.length,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  }

  function notFound(res) {
    res.writeHead(404);
    res.end('Not Found');
  }

  function handleImage(req, res) {
    const m = /^\/api\/avatar\/([a-z-]+)(\?v=\d+)?$/.exec(req.url);
    if (!m || !AGENTS.includes(m[1])) return notFound(res);
    const [, agent, version] = m;
    fs.readFile(filePath(agent), (err, data) => {
      // URLに更新時刻(v)が付く時だけ長めにキャッシュしてよい(無いURLは差し替えを反映するため毎回確認)
      if (!err) return sendImage(res, data, 'image/png', version ? 'private, max-age=31536000, immutable' : 'no-cache');
      const icon = DEFAULT_ICONS[agent];
      fs.readFile(path.join(__dirname, 'public', icon), (defaultErr, fallback) => {
        if (defaultErr) return notFound(res);
        sendImage(res, fallback, icon.endsWith('.svg') ? 'image/svg+xml' : 'image/png', 'no-cache');
      });
    });
  }

  function handleDelete(req, res) {
    readRequestBody(req).then(body => {
      const agent = body && body.agent;
      if (!AGENTS.includes(agent)) return sendJson(res, 400, { error: 'invalid_agent', message: '対象が不正です' });
      try {
        fs.rmSync(filePath(agent), { force: true });
      } catch (e) {
        return sendJson(res, 500, { error: 'internal_error', message: e.message });
      }
      sendJson(res, 200, { ok: true, agent, avatars: list() });
      onChange();
    }).catch(() => sendJson(res, 400, { error: 'Invalid JSON body' }));
  }

  function handle(req, res) {
    if (req.method === 'GET' && req.url === '/api/avatars') {
      sendJson(res, 200, { avatars: list() });
    } else if (req.method === 'GET' && req.url.startsWith('/api/avatar/')) {
      handleImage(req, res);
    } else if (req.method === 'POST' && req.url.split('?')[0] === '/api/upload-avatar') {
      handleUpload(req, res);
    } else if (req.method === 'POST' && req.url === '/api/delete-avatar') {
      handleDelete(req, res);
    } else {
      return false;
    }
    return true;
  }

  return { handle, list };
}

module.exports = { createAvatarsApi, AGENTS, DEFAULT_ICONS, MAX_BYTES };
