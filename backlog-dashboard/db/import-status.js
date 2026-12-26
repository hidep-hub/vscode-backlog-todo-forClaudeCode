'use strict';

// BT-511: 外部ITS取り込みで使うbacklogステータスの扱い。
// server.js(GitHub)とits-import-api.js(Redmine/GitLab)で共有する。

const tasksRepo = require('./tasks-repo');

const STATUS_CODES = ['todo', 'ready', 'do', 'done'];

/**
 * 取り込みリクエストの statuses({issueキー: status code})を検証する。
 * 省略時は空(=すべてtodo)。
 * @returns {{map: Map<string,string>} | {error: string}}
 */
function parseStatuses(statuses) {
  if (statuses === undefined || statuses === null) return { map: new Map() };
  if (typeof statuses !== 'object' || Array.isArray(statuses)) return { error: 'statuses must be an object' };
  const entries = Object.entries(statuses);
  if (entries.some(([, code]) => !STATUS_CODES.includes(code))) {
    return { error: `statuses values must be one of: ${STATUS_CODES.join(', ')}` };
  }
  return { map: new Map(entries) };
}

/**
 * DONEで取り込む時の完了日時。外部のクローズ日時が使えればUTCのISO形式で返し、
 * 無い/不正/未来ならnull(tasksRepo.create()が現在時刻を使う)。
 */
function toCompletedAt(closedAt) {
  const ms = closedAt ? Date.parse(closedAt) : NaN;
  return Number.isNaN(ms) || ms > Date.now() ? null : new Date(ms).toISOString();
}

/** 取込済み表示用に、表示IDごとの実効ステータスを付ける。 */
function describeLinkedTasks(db, displayIds) {
  return (displayIds || []).map((id) => {
    const row = tasksRepo.getByDisplayId(db, id);
    return { id, status: row ? tasksRepo.getEffectiveStatus(db, row) : null };
  });
}

module.exports = { STATUS_CODES, parseStatuses, toCompletedAt, describeLinkedTasks };
