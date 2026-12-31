'use strict';

// AIが説明欄へ追記する時のヘッダ(BT-560)。組み立てと、外部(GitHub)へ送る時の短縮をここに持つ。
// 表示名はpublic/avatar-logic.jsと揃える(test/ai-header.test.jsで一致を確認する)。

const AI_LABELS = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  kiro: 'Kiro',
  'kiro-crew': 'Kiro Crew',
};

const MAX_SESSION_LENGTH = 200;
const MAX_LOCATION_LENGTH = 500;

function invalid(message) {
  const err = new Error(message);
  err.code = 'invalid_header';
  return err;
}

// 任意の1行の値。改行は空白にし、インラインコードが壊れないようバッククォートは取り除く
function oneLine(value, name, max) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw invalid(`${name} must be a string`);
  const line = value.replace(/`/g, '').replace(/\s+/g, ' ').trim();
  if (line.length > max) throw invalid(`${name} must be ${max} characters or fewer`);
  return line;
}

/** JST(UTC+9)の「YYYY-MM-DD-HH:MM:SS」 */
function formatJstSecond(date) {
  return new Date(date.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', '-');
}

function isAiActor(actor) {
  return Object.prototype.hasOwnProperty.call(AI_LABELS, actor);
}

/**
 * AIの追記の先頭に置くヘッダ。値はMarkdownの記号として解釈されないようにする
 * (Windowsのパスの「\.」が消えるのを防ぐため、IDとパスはインラインコードにする)。
 * @throws code: invalid_header
 */
function buildAiHeader({ actor, session, location, now }) {
  if (session !== undefined && session !== null && (typeof session !== 'object' || Array.isArray(session))) {
    throw invalid('session must be an object');
  }
  const name = oneLine(session?.name, 'session.name', MAX_SESSION_LENGTH).replace(/[\\*_\[\]<>~|!]/g, '\\$&');
  const id = oneLine(session?.id, 'session.id', MAX_SESSION_LENGTH);
  const place = oneLine(location, 'location', MAX_LOCATION_LENGTH);
  const label = AI_LABELS[actor];
  const lines = ['---', `> ![${label}](/api/avatar/${actor}) ${label}`];
  if (name || id) lines.push(`> セッション: ${[name, id && `\`${id}\``].filter(Boolean).join(' : ')}`);
  lines.push(`> 日付: ${formatJstSecond(now)}`);
  if (place) lines.push(`> 場所: \`${place}\``);
  return lines.join('\n');
}

const HEADER_RE = /^> !\[[^\]\n]*\]\(\/api\/avatar\/[a-z-]+\) ([^\n]*)((?:\n> (?:セッション|日付|場所): [^\n]*)*)/gm;

/**
 * 説明欄を外部へ送る時は、ヘッダを「AI名と日付」の1行に縮める。
 * セッションIDとローカルのパスは外に出さない(画像のURLも外では表示できない)。
 */
function shortenAiHeaders(description) {
  return String(description || '').replace(/\r\n?/g, '\n').replace(HEADER_RE, (_, label, rest) => {
    const date = /> 日付: (\d{4}-\d{2}-\d{2})/.exec(rest);
    return `> ${label}${date ? ` (${date[1]})` : ''}`;
  });
}

module.exports = { AI_LABELS, isAiActor, buildAiHeader, shortenAiHeaders };
