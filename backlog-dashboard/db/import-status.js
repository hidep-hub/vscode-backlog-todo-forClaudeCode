'use strict';

// BT-511: 外部ITS取り込みで使うbacklogステータスの扱い。
// server.js(GitHub)とits-import-api.js(Redmine/GitLab)で共有する。

const tasksRepo = require('./tasks-repo');

const STATUS_CODES = ['todo', 'ready', 'do', 'done'];

// 外部issueがbacklogに取り込み/紐づけ済みであることを示す固定ラベル(BT-143、GitLabはBT-542)
const BACKLOG_LINK_LABEL = 'backlog-todo';

/** issueに固定ラベルが付いているか。GitHubは[{name}]、GitLabは[string]で返る。 */
function hasBacklogLabel(issue) {
  return (issue.labels || []).some((l) => (typeof l === 'string' ? l : l.name) === BACKLOG_LINK_LABEL);
}

/** ラベル付けに失敗した時に画面へ出す警告文(BT-542)。 */
function labelWarning(service, issueKey, reason) {
  return `${service} issue #${issueKey} にラベル ${BACKLOG_LINK_LABEL} を付けられませんでした: ${reason}`;
}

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

// BT-543: 一覧に出すラベル。GitHubの色は"rrggbb"、GitLab(with_labels_details)は"#rrggbb"。
// 連携の目印(backlog-todo)は「取込」列で分かるので除く
function listLabels(issue) {
  return (issue.labels || [])
    .map((l) => {
      const label = typeof l === 'string' ? { name: l } : l;
      const hex = /^#?([0-9a-f]{6})$/i.exec(label.color || '');
      return { name: label.name, color: hex ? `#${hex[1].toLowerCase()}` : null };
    })
    .filter((l) => l.name && l.name !== BACKLOG_LINK_LABEL);
}

module.exports = {
  listLabels, BACKLOG_LINK_LABEL, hasBacklogLabel, labelWarning, STATUS_CODES, parseStatuses, toCompletedAt, describeLinkedTasks };
