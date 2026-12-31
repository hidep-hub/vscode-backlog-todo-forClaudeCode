'use strict';

// 週報(BT-291)。task_events(履歴)とtasks(期日・現在のステータス)の両方を見て、期間内にやったこと・
// 期日が絡むタスクをワークスペース単位のMarkdown表にする。読み取りのみ。
// 日付はすべてJST基準(csv-export.jsと同じ)。
//
// BM-121: EPIC(子タスクを持つ親)は週報では1行に集約する。子タスクを個別行として並べるのはやめ、
// EPIC単位で区分・期日・担当者等を集約した1行として出す(単発タスクは従来どおり1件=1行)。
// カテゴリはEPIC/単発のみが意味を持つ属性として扱い、子タスク自身のcategory列は週報では参照しない。
//
// BM-138: 1段目のグルーピングを groupBy で選べる。'workspace'(既定)=ワークスペース＞(カテゴリ章:任意)＞表、
// 'category'=カテゴリ＞表(1枚)。カテゴリはシステム全体で一意なので、ワークスペースをまたいで同じカテゴリを
// 1つの章にまとめる(ワークスペースでは分けない。IDの接頭辞で判別できる)。書式の繰り返しの枠は
// {{#group}}…{{/group}} に一般化し、旧名の {{#workspace}}…{{/workspace}} も同じ意味で使える。

const fs = require('node:fs');
const path = require('node:path');
const tagsRepo = require('./tags-repo');
const externalLinksRepo = require('./external-links-repo');
const categoriesRepo = require('./categories-repo');
const commentsRepo = require('./comments-repo');

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

// 表に出せる列。idとtitleは必須(外せない)。
const COLUMN_DEFS = [
  { key: 'id', label: 'ID', required: true },
  { key: 'title', label: '件名', required: true },
  { key: 'kind', label: '区分' },
  { key: 'status', label: 'ステータス' },
  { key: 'updatedAt', label: '最終更新日' }, // 値は日付のみ(BM-135)。キーは保存済み書式との互換のため据え置き
  { key: 'startDate', label: '開始日' }, // 選んだ時だけ出る(既定の列には入れない。BM-156)
  { key: 'dueDate', label: '期日' },
  { key: 'completedAt', label: '完了日' }, // 完了(DONE)のタスクだけ値が入る。選んだ時だけ出る(BM-156)
  { key: 'assignee', label: '担当' },
  { key: 'tags', label: 'タグ' },
  { key: 'commit', label: 'コミット' },
  { key: 'issue', label: 'GitHub Issue' },
  { key: 'external', label: '外部ITS Issue' }, // Redmine/GitLab(BT-438)
  { key: 'comment', label: 'コメント' }, // 最新の1件。期間では絞らない(BT-552)
];
// 週報の対象選定E(BT-479)で「タスクを触った」とみなす履歴イベント。ステータス変更(status_changed)は別扱いのA。
// 並べ替え・説明欄の追記・コメントは履歴に残らないため、ここに含めない(ノイズ防止)。deleted(削除済みは対象外)も含めない
const TOUCH_EVENT_TYPES = [
  'created', 'pinned', 'unpinned', 'running_started', 'running_stopped', 'assigned', 'due_date_changed',
  'tag_added', 'tag_removed', 'category_changed', 'completed_at_changed', 'external_link_added', 'external_link_removed',
];
const TASK_ID_RE = /^[A-Z][A-Z0-9]*-\d+$/;
const EXCLUDE_TASK_IDS_MAX = 500;
const DEFAULT_COLUMNS = ['id', 'title', 'kind', 'status', 'updatedAt', 'dueDate'];

const DEFAULT_TEMPLATE = `# 週報 {{period}}

出力ステータス: {{statuses}} / 作成: {{generatedAt}}

{{#group}}
## {{groupName}} {{statusCounts}}

{{summary}}

{{table}}

{{/group}}
`;

// 画面のプレースホルダー説明にも使う(name, 使える場所, 説明, 例)
const PLACEHOLDERS = [
  { name: 'period', scope: '全体', description: '集計期間(開始〜終了)', example: '2026-10-12（月） 〜 2026-10-18（日）' },
  { name: 'from', scope: '全体', description: '期間の開始日', example: '2026-10-12' },
  { name: 'to', scope: '全体', description: '期間の終了日(指定なしの場合は空)', example: '2026-10-18' },
  { name: 'statuses', scope: '全体', description: '出力対象に選んだステータス', example: 'DONE / DO' },
  { name: 'generatedAt', scope: '全体', description: '週報を作った日時', example: '2026-10-18 20:30' },
  { name: 'totalCount', scope: '全体', description: '出力したタスクの総数', example: '12' },
  { name: '#group … /group', scope: '全体', description: 'この囲みの中身を、1段目のグループごとに繰り返す。グルーピングがワークスペースなら対象ワークスペースごと、カテゴリならカテゴリごと(旧名の{{#workspace}}…{{/workspace}}も同じ意味で使える)', example: '{{#group}}…{{/group}}' },
  { name: 'groupName', scope: 'グループの囲み内', description: 'グループの見出し用の名前。ワークスペースなら「プレフィクス ワークスペース名」、カテゴリならカテゴリ名(カテゴリなしは「カテゴリなし」)', example: 'BT backlog-todo ／ 調査' },
  { name: 'workspaceId', scope: 'グループの囲み内(ワークスペース軸のみ)', description: 'ワークスペースのプレフィクス。カテゴリ軸では空になる', example: 'BT' },
  { name: 'workspaceName', scope: 'グループの囲み内(ワークスペース軸のみ)', description: 'ワークスペース名。カテゴリ軸では空になる', example: 'backlog-todo' },
  { name: 'workspaceFile', scope: 'グループの囲み内(ワークスペース軸のみ)', description: 'ワークスペースの識別子(projects[].file)。カテゴリ軸では空になる', example: 'backlog-todo' },
  { name: 'statusCounts', scope: 'グループの囲み内', description: 'ステータス別の件数バッジ(TODO/READY/DO/DONE)。出力ステータスの選択に関わらず4つとも数える。期間内にそのステータスへ変わった(TODOは新規作成、DONEは完了日が期間内のものを含む)タスクがある数字は太字。カテゴリ軸ではそのカテゴリ(選択した全ワークスペース分)の件数。画面の「件数情報を出力する」をオフにすると、書式にあっても出力しない(BM-155)', example: '`TODO 3` `READY 2` **`DO 1`** `DONE 5`' },
  { name: 'summary', scope: 'グループの囲み内', description: '件数のまとめ(完了/対応中/期限超過/未着手)。画面の「件数情報を出力する」をオフにすると、書式にあっても出力しない(BM-155)', example: '完了 3件 / 対応中 2件 / 期限超過 1件' },
  { name: 'doneCount', scope: 'グループの囲み内', description: '完了の件数', example: '3' },
  { name: 'doingCount', scope: 'グループの囲み内', description: '対応中(DO/READY)の件数', example: '2' },
  { name: 'overdueCount', scope: 'グループの囲み内', description: '期限超過(未完了で期日が今日より前)の件数', example: '1' },
  { name: 'count', scope: 'グループの囲み内', description: 'このグループの出力件数', example: '6' },
  { name: 'table', scope: 'グループの囲み内', description: 'タスクの表。ワークスペース軸では、期限超過 → 完了 → 対応中(DO/READY) → 未着手(TODO)の順に見出しを分け、該当が無い見出しは出さない(カテゴリで章を分けている時は、章の中では見出しを分けず1つの表にする。BM-121)。カテゴリ軸では見出しを分けず、ワークスペースをまたいだ1つの表にする(BM-138)。EPIC(子タスクを持つ親)はヒットした子タスクをまとめて1行にし、件名の下に子タスクの件名を小さく列挙する(BM-121)', example: '(表)' },
];

function jstParts(ms) {
  const d = new Date(ms + JST_OFFSET_MS);
  return d.toISOString(); // 先頭がJSTの壁時計
}

function toJstDate(value) {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? '' : jstParts(ms).slice(0, 10);
}

function toJstDateTime(value) {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? '' : jstParts(ms).slice(0, 16).replace('T', ' ');
}

function todayJst() {
  return jstParts(Date.now()).slice(0, 10);
}

// JSTの日付文字列(YYYY-MM-DD)にn日足す
function addDays(dateStr, n) {
  const ms = Date.parse(`${dateStr}T00:00:00Z`) + n * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}

// YYYY-MM-DD → YYYY-MM-DD（曜）
function withDow(dateStr) {
  return `${dateStr}（${'日月火水木金土'[new Date(`${dateStr}T00:00:00Z`).getUTCDay()]}）`;
}

// BT-555: 終了日を指定しない(上限なし)時に、比較に使う内部の終了日。応答や出力では空文字にする
const OPEN_END = '9999-12-31';
const publicTo = to => (to === OPEN_END ? '' : to);

/**
 * 「今週」「先週」の期間(月曜〜日曜、JST)。
 * @param {'this'|'last'} which
 * @param {string} [today] YYYY-MM-DD(テスト用)
 */
function weekRange(which, today = todayJst()) {
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay(); // 0=日
  const monday = addDays(today, -((dow + 6) % 7) - (which === 'last' ? 7 : 0));
  return { from: monday, to: addDays(monday, 6) };
}

function isDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

function normalizeColumns(columns) {
  const known = new Set(COLUMN_DEFS.map(c => c.key));
  const picked = Array.isArray(columns) ? columns.filter((k, i) => known.has(k) && columns.indexOf(k) === i) : [];
  const list = picked.length ? picked : DEFAULT_COLUMNS.slice();
  for (const required of ['title', 'id']) {
    if (!list.includes(required)) list.unshift(required);
  }
  return list;
}

// 表示ラベルは画面と同じ英語表記(BT-178)。DBのstatuses.labelは日本語なので使わない
const STATUS_LABEL = { todo: 'TODO', ready: 'READY', do: 'DO', done: 'DONE' };
const STATUS_CODES = ['todo', 'ready', 'do', 'done'];

// 週報でのカテゴリ名。未設定は''。旧データのプレースホルダー'-'もカテゴリなしとして扱う
function categoryOf(row) {
  return row.category && row.category !== '-' ? row.category : '';
}

// タスク1件分の実効カテゴリ。子タスクは親(EPIC)のカテゴリを使う
// (BM-121: カテゴリはEPIC/単発のみが意味を持つ属性。子自身のcategory列は週報では見ない)
function effectiveCategory(row, byId) {
  if (row.parent_id === null) return categoryOf(row);
  const parent = byId.get(row.parent_id);
  return parent ? categoryOf(parent) : categoryOf(row);
}

// 表の見出しの並び(BT-438)。単発/EPICの区分けはせず、区分ごとに1つの表にする。
const SECTIONS = [
  { kind: '期限超過', heading: '期限超過' },
  { kind: '完了', heading: '完了（DONE）' },
  { kind: '対応中', heading: '対応中（DO/READY）' },
  { kind: '未着手', heading: '未着手（TODO）' },
];
const KIND_PRIORITY = SECTIONS.map(s => s.kind); // 見出しを分けない表(カテゴリ章)での並び順に使う(BM-121)

// カテゴリ章のように見出しを分けない1枚の表で使う並び順。
// 区分(期限超過→完了→対応中→未着手)を優先し、同じ区分内は更新が新しい順(toSections内のsortと同じ基準)。
function sortByKindPriority(items) {
  return [...items].sort((a, b) => {
    const diff = KIND_PRIORITY.indexOf(a.kind) - KIND_PRIORITY.indexOf(b.kind);
    return diff !== 0 ? diff : (a.updatedAtRaw < b.updatedAtRaw ? 1 : -1);
  });
}

// カテゴリの章の並び: マスタ順 → マスタに無い値(移行前の自由入力) → カテゴリなし(''、該当があれば最後)。
// 期間内に該当タスクが無いカテゴリは含めない(itemsに現れたものだけ)。ワークスペース軸の章とカテゴリ軸の1段目で共用する。
function orderedCategoryNames(items, masterOrder) {
  const present = [...new Set(items.map(i => i.category).filter(Boolean))];
  return [
    ...masterOrder.filter(n => present.includes(n)),
    ...present.filter(n => !masterOrder.includes(n)).sort(),
    ...(items.some(i => !i.category) ? [''] : []),
  ];
}

// 区分別の件数(サマリー表示用)
function countByKind(items) {
  return {
    done: items.filter(i => i.kind === '完了').length,
    doing: items.filter(i => i.kind === '対応中').length,
    overdue: items.filter(i => i.kind === '期限超過').length,
    planned: items.filter(i => i.kind === '未着手').length, // 未着手(TODO)
  };
}

/**
 * ワークスペース1つ分の、週報の元になる集計素材を読む(論理削除済みは除く)。
 *  movedTo: task_id -> 期間内に変わったステータスの集合 / lastChange: task_id -> 最終のステータス変更日時(全期間)
 *  candidates: EPIC自身(子を持つ親)を除いた、単発+子のみの行。EPIC行の採否はcollectWeeklyReport側で
 *  「ヒットした子が1件以上あるか」から決めるため、ここではEPIC自身のpickIncluded判定は行わない(BM-121)。
 */
function analyzeWorkspace(db, project, from, to, excludeTaskIds = null) {
  const rows = db.prepare('SELECT * FROM tasks WHERE workspace = ? AND deleted_at IS NULL ORDER BY sort_order').all(project.file);
  const byId = new Map(rows.map(r => [r.id, r]));
  const childIds = new Set();
  for (const r of rows) {
    if (r.parent_id !== null && byId.has(r.parent_id)) childIds.add(r.parent_id);
  }

  const lastChange = new Map();
  const movedTo = new Map();
  const touched = new Set(); // 期間内に「触った」履歴(TOUCH_EVENT_TYPES)があるtask_id(BT-479のE)
  const placeholders = TOUCH_EVENT_TYPES.map(() => '?').join(',');
  const events = db.prepare(`
    SELECT te.task_id, te.event_type, te.new_value, te.occurred_at
    FROM task_events te JOIN tasks t ON t.id = te.task_id
    WHERE t.workspace = ? AND te.event_type IN ('status_changed', ${placeholders}) ORDER BY te.occurred_at, te.id
  `).all(project.file, ...TOUCH_EVENT_TYPES);
  for (const e of events) {
    const day = toJstDate(e.occurred_at);
    const inRange = day >= from && day <= to;
    lastChange.set(e.task_id, e.occurred_at); // 最終更新日の列に使う(ステータス変更に限らず、触った最新の履歴)
    if (e.event_type !== 'status_changed') {
      if (inRange) touched.add(e.task_id);
      continue;
    }
    if (inRange) {
      if (!movedTo.has(e.task_id)) movedTo.set(e.task_id, new Set());
      movedTo.get(e.task_id).add(e.new_value);
    }
  }
  // BT-488: 週報から外すタスク。EPICの表示IDなら、配下の子(ヒット候補)をまとめて外す
  const excluded = new Set();
  if (excludeTaskIds && excludeTaskIds.size) {
    for (const r of rows) {
      if (excludeTaskIds.has(r.display_id)) {
        excluded.add(r.id);
        if (childIds.has(r.id)) for (const c of rows) if (c.parent_id === r.id) excluded.add(c.id);
      }
    }
  }
  const candidates = rows.filter(r => !childIds.has(r.id) && !excluded.has(r.id)); // EPIC自身は対象にしない
  return { rows, byId, lastChange, movedTo, touched, candidates };
}

// 完了(done)で、完了日(completed_at)がJSTの期間内か(BM-156)。
// 完了日だけを手で入れ直した場合は status_changed が残らないため、履歴ではなくtasksの現在値で見る。
function completedInPeriod(r, from, to) {
  if (r.status !== 'done' || !r.completed_at) return false;
  const day = toJstDate(r.completed_at);
  return day >= from && day <= to;
}

// 期間内にそのタスクが変わったステータスの集合(Aの判定に使う)。BM-156:
// 現在DONEで完了日(completed_at)が入っているタスクは、DONEになった日を完了日で判断する(D)。
// 履歴の「DONEへの変更」は使わない。完了日を後から直しても、直す前に記録されたステータス変更日で拾われないようにするため。
// 完了日が無いDONE(古いデータ)と、DONE以外のステータスへの変更は、従来どおり履歴で判断する。
function effectiveMoved(r, moved) {
  if (!moved) return null;
  if (r.status === 'done' && r.completed_at) return new Set([...moved].filter(s => s !== 'done'));
  return moved;
}

/**
 * 週報に出すタスクを選ぶ(単発+子。EPIC自身は対象にしない)。
 *   A) 期間内に、選ばれたステータスへ変わった(task_eventsのstatus_changed)。
 *      ただし現在DONEで完了日があるタスクの「DONEへの変更」は見ない(Dで判断。BM-156)
 *   B) 期日が期間内、または期日が期間より前で未完了(ステータス不問)
 *   C) 開始日が期間内(ステータス不問。BM-156)
 *   C2) 期間をまたいで進行中: 開始日が期間より前、期日が期間より後で未完了(BM-156)。
 *       B・C と合わせて、未完了タスクは「開始日〜期日の区間が期間と重なる」間は出続ける。
 *       期日が無いタスクは区間として扱わない(開始日が期間内のCだけ)。完了済みは対象外(A・B・Dで拾う)
 *   D) 完了で、完了日が期間内。出力ステータスにDONEを選んでいる時だけ(Aと同じ扱い。BM-156)
 *   F) 現在DOで、出力ステータスにDOを選んでいる(期間に関係なく出す。BT-551)
 *   E) 未完了で、期間内に「触った」履歴(TOUCH_EVENT_TYPES)がある(ステータス不問。BT-479)。
 *      期日・開始日が無く、ステータスも動かしていないが、担当・タグ・カテゴリ・実行中などを触ったタスクを拾う。
 *      tasks.updated_at は並べ替え(reorder)等でも一斉に動くためノイズになるので使わず、履歴で判断する
 */
function pickIncluded(analysis, selected, from, to) {
  return analysis.candidates.filter(r => {
    const moved = effectiveMoved(r, analysis.movedTo.get(r.id));
    if (moved && [...moved].some(s => selected.has(s))) return true;
    if (selected.has('done') && completedInPeriod(r, from, to)) return true;
    if (r.status === 'do' && selected.has('do')) return true; // F
    if (r.status !== 'done' && analysis.touched.has(r.id)) return true; // E
    if (r.start_date && r.start_date >= from && r.start_date <= to) return true;
    if (r.status !== 'done' && r.start_date && r.due_date && r.start_date < from && r.due_date > to) return true;
    if (!r.due_date) return false;
    if (r.due_date >= from && r.due_date <= to) return true;
    return r.due_date < from && r.status !== 'done';
  });
}

/**
 * ステータス別の件数。出力ステータスの選択には依存せず、4ステータスすべてを選んだ前提で対象を選ぶ。
 * active[s]は「現在sのタスクのうち、期間内にsへ変わった(todoは期間内の新規作成を含む)ものがある」か。
 * BM-121のEPIC集約の対象外(単発+子を個別に数える。粒度は従来どおり)。
 * accept(row)を渡すと、その行だけを数える(BM-138: カテゴリ軸でカテゴリ単位の件数を出すために使う)。
 */
function statusCountsFor(analysis, from, to, accept = () => true) {
  const included = pickIncluded(analysis, new Set(STATUS_CODES), from, to).filter(accept);
  const counts = { todo: 0, ready: 0, do: 0, done: 0 };
  const active = { todo: false, ready: false, do: false, done: false };
  for (const r of included) {
    if (!(r.status in counts)) continue;
    counts[r.status] += 1;
    const created = r.status === 'todo' && toJstDate(r.created_at) >= from && toJstDate(r.created_at) <= to;
    // BM-156: 完了日が期間内のdoneも「期間内にDONEへ変わった」扱いにする(表に出ているのにバッジが太字にならないのを防ぐ)
    // (現在DONEで完了日があるタスクは、履歴ではなく完了日で見る。pickIncludedと同じ考え方)
    if (created || (effectiveMoved(r, analysis.movedTo.get(r.id)) || new Set()).has(r.status) || completedInPeriod(r, from, to)) active[r.status] = true;
  }
  return { counts, active };
}

// 複数ワークスペース分のstatusCountsForの結果を合算する(件数は足し、activeはどれか1つでもtrueならtrue)
function mergeStatusCounts(list) {
  const counts = { todo: 0, ready: 0, do: 0, done: 0 };
  const active = { todo: false, ready: false, do: false, done: false };
  for (const s of list) {
    for (const code of STATUS_CODES) {
      counts[code] += s.counts[code];
      if (s.active[code]) active[code] = true;
    }
  }
  return { counts, active };
}

/**
 * カテゴリ軸の1段目(BM-138)。ワークスペースをまたいで同じカテゴリを1つにまとめ、章の中は1枚の表にする
 * (見出しは分けず、並び順だけ 期限超過→完了→対応中→未着手 の優先度を保つ。BM-121と同じ考え方)。
 * カテゴリの並びはマスタ順→マスタ外→カテゴリなし。バッジのstatusCountsはカテゴリ単位で、EPICの子は親のカテゴリとして数える。
 * @param items 全ワークスペースの行(カテゴリ絞り込み済み)
 * @param analyses analyzeWorkspace()の結果の配列(ワークスペースごと)
 */
function buildCategoryGroups(items, analyses, masterOrder, from, to) {
  return orderedCategoryNames(items, masterOrder).map(name => {
    const list = sortByKindPriority(items.filter(i => i.category === name));
    return {
      name, // '':カテゴリなし
      items: list,
      count: list.length,
      counts: countByKind(list),
      statusCounts: mergeStatusCounts(analyses.map(a => statusCountsFor(a, from, to, r => effectiveCategory(r, a.byId) === name))),
    };
  });
}

// 子タスクの区分から、EPIC行の区分を決める(BM-121)。
// 優先順位: 期限超過(子に1件でも) > 対応中(子にdo/readyが1件でも) > 未着手(子が全部todo) > 完了(子が全部done)
// いずれにも当てはまらない混在(例: 完了と未着手が同時に残る)は、まだ作業が残っているとみなし対応中として扱う。
function aggregateKind(kinds) {
  if (kinds.includes('期限超過')) return '期限超過';
  if (kinds.includes('対応中')) return '対応中';
  if (kinds.every(k => k === '未着手')) return '未着手';
  if (kinds.every(k => k === '完了')) return '完了';
  return '対応中';
}

// 値の一覧から、空を除き重複を除いて', '区切りで並べる(EPIC行の担当者・タグ・コミット等の集約に使う)
function dedupJoin(list) {
  return [...new Set(list.filter(Boolean))].join(', ');
}

/**
 * EPIC(子タスクを持つ親)1行分のitemを、ヒットした子タスク(leaves)から組み立てる(BM-121)。
 *  - category: EPIC自身のカテゴリ(子のcategoryは見ない)
 *  - kind: aggregateKind()。EPIC自身のstatus/due_dateは見ない(子の状態だけで決める)
 *  - dueDate: ヒットした子の期日のうち最大(最も遅い)日付。子がいくつか集まって目的を達成する構造のため
 *  - startDate/completedAt(BM-156): 開始日はヒットした子の最小(最も早い)日付、完了日は完了した子の最大(最も遅い)日付
 *  - assignee/tags/commit/issue/externalLinks: ヒットした子の範囲から重複を除いて列挙
 */
function buildEpicItem(epicRow, leaves, epicComment) {
  const dueDates = leaves.map(l => l.dueDate).filter(Boolean);
  const dueDate = dueDates.length ? dueDates.reduce((max, d) => (d > max ? d : max)) : '';
  // BM-156: 開始日はヒットした子のうち最も早い日付、完了日は完了した子のうち最も遅い日付
  const startDates = leaves.map(l => l.startDate).filter(Boolean);
  const startDate = startDates.length ? startDates.reduce((min, d) => (d < min ? d : min)) : '';
  const completedDates = leaves.map(l => l.completedAt).filter(Boolean);
  const completedAt = completedDates.length ? completedDates.reduce((max, d) => (d > max ? d : max)) : '';
  const updatedAtRaw = leaves.reduce((max, l) => (l.updatedAtRaw > max ? l.updatedAtRaw : max), leaves[0].updatedAtRaw);
  const linkMap = new Map();
  for (const l of leaves) for (const link of l.externalLinks) linkMap.set(`${link.source}:${link.key}`, link);
  // GitHub Issueは複数件ありうるので、リンクがあれば子ごとにMarkdownリンク化してから列挙する
  const issueTexts = leaves.map(l => (l.issue ? (l.issueUrl ? `[${l.issue}](${l.issueUrl})` : l.issue) : '')).filter(Boolean);
  return {
    id: epicRow.display_id,
    title: epicRow.title,
    isEpic: true,
    childLeaves: leaves, // 件名セルで「ヒットした子タスク」を列挙するために保持
    status: '',
    statusLabel: dedupJoin(leaves.map(l => l.statusLabel)),
    kind: aggregateKind(leaves.map(l => l.kind)),
    category: categoryOf(epicRow),
    updatedAt: toJstDate(updatedAtRaw),
    updatedAtRaw,
    startDate,
    dueDate,
    completedAt,
    assignee: dedupJoin(leaves.map(l => l.assignee)),
    tags: dedupJoin(leaves.flatMap(l => (l.tags ? l.tags.split(', ') : []))),
    commit: dedupJoin(leaves.map(l => l.commit)),
    issue: dedupJoin(issueTexts),
    issueUrl: '',
    externalLinks: [...linkMap.values()],
    ...pickEpicComment(epicComment, leaves),
  };
}

/**
 * EPIC行のコメント(BM-136)。EPIC自身と、ヒットした子の「最新コメント」の中から、いちばん新しい1件を選ぶ。
 * 子のコメントは、どの子の話か分かるよう先頭に子のIDを付ける(EPIC自身のコメントはそのまま)。
 * 同時刻ならコメントIDが大きい方(後から入力した方)を選ぶ。
 */
function pickEpicComment(epicComment, leaves) {
  const candidates = [];
  if (epicComment) candidates.push({ text: epicComment.body, at: epicComment.createdAt, id: epicComment.id });
  for (const l of leaves) {
    if (l.comment) candidates.push({ text: `${l.id}: ${l.comment}`, at: l.commentAtRaw, id: l.commentId });
  }
  if (candidates.length === 0) return { comment: '', commentAtRaw: '', commentId: null };
  const latest = candidates.reduce((best, c) => (c.at > best.at || (c.at === best.at && c.id > best.id) ? c : best));
  return { comment: latest.text, commentAtRaw: latest.at, commentId: latest.id };
}

/**
 * 週報の元データを集める。対象になるタスクの選び方はpickIncluded()を参照(EPIC自身は含めない)。
 * EPIC(子タスクを持つ親)は、ヒットした子タスクを1行に集約する(BM-121)。単発タスクは1件=1行のまま。
 * groupBy(BM-138): 'workspace'(既定)=ワークスペース軸、'category'=カテゴリ軸。
 *   workspaces は常に付く(JSONの互換のため)。groupBy==='category' の時だけ categories が加わる。
 *   groupByCategory(ワークスペース軸の2段目のカテゴリ章)はワークスペース軸でのみ有効。
 * @returns {{from, to, today, groupBy, statuses, workspaces: Array, categories?: Array}}
 */
function collectWeeklyReport(db, config, { from, to, workspaces, statuses, today = todayJst(), groupBy = 'workspace', groupByCategory = false, categories, excludeTaskIds }) {
  const selected = new Set(statuses);
  const categoryFilter = Array.isArray(categories) ? new Set(categories) : null; // ''はカテゴリなし
  const masterOrder = categoriesRepo.listCategories(db).map(c => c.name);
  const subGroupByCategory = groupBy === 'workspace' && groupByCategory; // カテゴリ軸ではカテゴリが1段目になるので2段目の章は作らない

  const projects = (config.projects || []).filter(p => workspaces.includes(p.file));
  const result = [];
  const analyses = []; // カテゴリ軸でカテゴリ単位の件数を数えるために保持する
  const allItems = [];
  for (const project of projects) {
    const analysis = analyzeWorkspace(db, project, from, to, excludeTaskIds);
    const { byId, lastChange } = analysis;
    const includedRows = pickIncluded(analysis, selected, from, to); // 単発+子のみ(EPIC自身は含まない)

    const tagsByTask = tagsRepo.listTagsForTasks(db, includedRows.map(r => r.id));
    const linksByTask = externalLinksRepo.listLinksForTasks(db, includedRows.map(r => r.id));

    // BT-552: コメント列は「いま言いたいこと」なので、集計期間に関係なく最新の1件。
    // EPIC行はヒットした子に加えてEPIC自身のコメントも対象にするため、親のIDも一緒に引く。
    const epicParentIds = [...new Set(includedRows.filter(r => r.parent_id !== null).map(r => r.parent_id))];
    const commentsByTask = commentsRepo.latestForTasks(db, [...includedRows.map(r => r.id), ...epicParentIds]);

    const toLeafItem = r => {
      const overdue = Boolean(r.due_date) && r.status !== 'done' && r.due_date < today;
      let kind;
      if (r.status === 'done') kind = '完了';
      else if (overdue) kind = '期限超過';
      else if (r.status === 'todo') kind = '未着手';
      else kind = '対応中'; // do / ready
      const updated = lastChange.get(r.id) || r.created_at;
      return {
        id: r.display_id,
        title: r.title,
        status: r.status,
        statusLabel: STATUS_LABEL[r.status] || r.status,
        kind,
        updatedAt: toJstDate(updated),
        updatedAtRaw: updated,
        startDate: r.start_date || '',
        dueDate: r.due_date || '',
        completedAt: r.status === 'done' && r.completed_at ? toJstDate(r.completed_at) : '', // 完了日(日付のみ。BM-156)
        assignee: r.assignee || '',
        tags: (tagsByTask[r.id] || []).map(t => t.name).join(', '),
        commit: r.commit_hash ? r.commit_hash.slice(0, 7) : '',
        issue: r.github_issue_number ? `#${r.github_issue_number}` : '',
        issueUrl: r.github_issue_url || '',
        externalLinks: (linksByTask[r.id] || []).map(l => ({ source: l.source, key: l.key, url: l.url })),
        comment: commentsByTask[r.id] ? commentsByTask[r.id].body : '',
        commentAtRaw: commentsByTask[r.id] ? commentsByTask[r.id].createdAt : '',
        commentId: commentsByTask[r.id] ? commentsByTask[r.id].id : null,
      };
    };

    // 単発は1件=1行
    const soloItems = includedRows
      .filter(r => r.parent_id === null)
      .map(r => ({ ...toLeafItem(r), isEpic: false, childLeaves: null, category: categoryOf(r) }));

    // 子はEPIC(親)単位でまとめ、ヒットした子だけを1行に集約する(BM-121)
    const childrenByParent = new Map();
    for (const r of includedRows) {
      if (r.parent_id === null) continue;
      if (!childrenByParent.has(r.parent_id)) childrenByParent.set(r.parent_id, []);
      childrenByParent.get(r.parent_id).push(toLeafItem(r));
    }
    const epicItems = [];
    for (const [parentId, leaves] of childrenByParent) {
      const epicRow = byId.get(parentId);
      if (!epicRow) continue; // 親が見つからない(想定外。子を持つタスクの削除はAPI側で拒否されるため通常発生しない)
      epicItems.push(buildEpicItem(epicRow, leaves, commentsByTask[epicRow.id]));
    }

    const items = [...soloItems, ...epicItems]
      .filter(i => !categoryFilter || categoryFilter.has(i.category))
      .sort((a, b) => (a.updatedAtRaw < b.updatedAtRaw ? 1 : -1));
    const toSections = list => SECTIONS
      .map(s => ({ kind: s.kind, heading: s.heading, items: list.filter(i => i.kind === s.kind) }))
      .filter(s => s.items.length > 0);
    const sections = toSections(items);
    // カテゴリの章: マスタ順 → マスタに無い値(移行前の自由入力)→ カテゴリなし。期間内に該当タスクが無いカテゴリは出さない
    // BM-121: カテゴリで章を分けた場合、章の中でさらにステータス区分の見出しは作らない(カテゴリとステータスは
    // 別軸であり、章の下に見出しを重ねるのは冗長)。1つの表にまとめ、並び順だけ期限超過→完了→対応中→未着手の
    // 優先度を保つ(区分自体は表の「区分」列に出る)。
    let categoryGroups = null;
    if (subGroupByCategory) {
      categoryGroups = orderedCategoryNames(items, masterOrder)
        .map(name => ({ name, items: sortByKindPriority(items.filter(i => i.category === name)) }));
    }

    result.push({
      file: project.file,
      prefix: project.prefix || '',
      name: project.name || project.file,
      sections,
      categoryGroups, // ワークスペース軸でgroupByCategory時のみ [{name('':カテゴリなし), items}](BM-121: ステータス見出しは分けない)
      count: items.length,
      counts: countByKind(items),
      statusCounts: statusCountsFor(analysis, from, to),
    });
    analyses.push(analysis);
    allItems.push(...items);
  }
  const data = { from, to: publicTo(to), today, groupBy, statuses: [...selected].map(c => STATUS_LABEL[c] || c), workspaces: result };
  if (groupBy === 'category') data.categories = buildCategoryGroups(allItems, analyses, masterOrder, from, to);
  return data;
}

/**
 * 画面の対象ワークスペース横に出す、ステータス別の件数(期間のみで決まる)。
 */
function buildWeeklyCounts(db, config, input) {
  const opts = parseReportOptions(input, config, db);
  if (opts.error) return opts;
  const workspaces = (config.projects || []).filter(p => opts.workspaces.includes(p.file)).map(project => {
    const analysis = analyzeWorkspace(db, project, opts.from, opts.to, opts.excludeTaskIds);
    // カテゴリ別の件数(BT-442): 選択ステータスで出力対象になるタスクを数える。''はカテゴリなし
    // BM-121: 子タスクは親(EPIC)のカテゴリとして数える(週報本体のカテゴリ集約と一致させる)
    const categories = {};
    for (const r of pickIncluded(analysis, new Set(opts.statuses), opts.from, opts.to)) {
      const name = effectiveCategory(r, analysis.byId);
      categories[name] = (categories[name] || 0) + 1;
    }
    return { file: project.file, ...statusCountsFor(analysis, opts.from, opts.to), categories };
  });
  return { ok: true, from: opts.from, to: publicTo(opts.to), workspaces };
}

// Markdownの表セルに入れても崩れないようにする(パイプ・改行)
function cell(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

// 件数バッジ(コードスパン風)。動きがあった数字は太字。
function renderStatusCounts({ counts, active }) {
  return STATUS_CODES.map(code => {
    const badge = `\`${STATUS_LABEL[code]} ${counts[code]}\``;
    return active[code] ? `**${badge}**` : badge;
  }).join(' ');
}

const EXTERNAL_SOURCE_LABEL = { redmine: 'Redmine', gitlab: 'GitLab' };

// EPICのタイトル先頭に付ける線画系の記号(BT-450)。貼り先のフォントで表示できない場合はここだけ差し替える。
const EPIC_TITLE_MARK = '⧉';

// 件名セル。EPIC(集約行)はタイトルの先頭に記号を付け、下にヒットした子タスクだけを<small>+<br/>+「└」で列挙する(BM-121)。
// 単発タスクはタイトルだけ。
function renderTitleCell(item) {
  if (!item.isEpic) return cell(item.title);
  const childLines = item.childLeaves.map(c => `└ ${cell(c.title)}`).join('<br/>');
  return `${EPIC_TITLE_MARK} ${cell(item.title)}<br/><small>${childLines}</small>`;
}

function renderExternal(item) {
  return item.externalLinks.map(l => {
    const text = cell(`${EXTERNAL_SOURCE_LABEL[l.source] || l.source} #${l.key}`);
    return l.url ? `[${text}](${l.url})` : text;
  }).join(', ');
}

function renderTable(items, columns) {
  const defs = columns.map(k => COLUMN_DEFS.find(c => c.key === k));
  const header = `| ${defs.map(d => d.label).join(' | ')} |`;
  const sep = `| ${defs.map(() => '---').join(' | ')} |`;
  const lines = items.map(item => {
    const cells = columns.map(k => {
      if (k === 'title') return renderTitleCell(item);
      if (k === 'status') return cell(item.statusLabel);
      if (k === 'issue') return item.issueUrl ? `[${cell(item.issue)}](${item.issueUrl})` : cell(item.issue);
      if (k === 'external') return renderExternal(item);
      if (k === 'dueDate') return item.dueDate ? cell(item.kind === '期限超過' ? `${item.dueDate} ⚠` : item.dueDate) : '';
      return cell(item[k]);
    });
    return `| ${cells.join(' | ')} |`;
  });
  return [header, sep, ...lines].join('\n');
}

const NO_CATEGORY_HEADING = 'なし'; // ワークスペース軸の2段目(カテゴリ章)の見出し
const NO_CATEGORY_GROUP_NAME = 'カテゴリなし'; // カテゴリ軸の1段目の名前(BM-138。親の文脈が無いので「なし」だけでは分かりにくい)
const NO_CATEGORY_TOKEN = '__none__'; // GETのクエリで「カテゴリなし」を表す
const EMPTY_TABLE_TEXT = '(該当するタスクはありません)';
const GROUP_BY_VALUES = ['workspace', 'category']; // 1段目のグルーピング(BM-138)
const GROUP_BLOCK = /\{\{\s*#(group|workspace)\s*\}\}([\s\S]*?)\{\{\s*\/\1\s*\}\}/; // workspaceはgroupの旧名(互換)
const COUNT_PLACEHOLDERS = /[ \t]*\{\{\s*(?:statusCounts|summary)\s*\}\}/g; // 「件数情報を出力する」で切り替える2つ(BM-155)

function renderWorkspaceTable(ws, columns) {
  if (ws.sections.length === 0) return EMPTY_TABLE_TEXT;
  if (ws.categoryGroups) {
    // カテゴリごとに見出し(###、カテゴリ名そのまま)+表の1枚構成にする(BM-121)。カテゴリとステータスは
    // 別軸のため、見出しの中でさらにステータス区分の見出しには分けない(区分は表の「区分」列に出る)。
    // 箇条書き(字下げ)はやめ、見出しレベルにすることでアウトライン/目次に拾われやすくする(2026-10-20の要望)。
    return ws.categoryGroups.map(g => `### ${g.name || NO_CATEGORY_HEADING}\n\n${renderTable(g.items, columns)}`).join('\n\n');
  }
  return ws.sections.map(s => `### ${s.heading}\n\n${renderTable(s.items, columns)}`).join('\n\n');
}

function replaceVars(text, vars) {
  return text.replace(/\{\{\s*([A-Za-z]+)\s*\}\}/g, (m, name) => (Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : m));
}

/**
 * テンプレートにデータを流し込んでMarkdownを作る。
 * 未知のプレースホルダーはそのまま残し、warningsで知らせる。
 * showCounts(BM-155): falseの時は件数情報({{statusCounts}}と{{summary}})を出力しない。省略時はtrue。
 */
function renderWeeklyReport(data, { template, columns, showCounts = true }) {
  const cols = normalizeColumns(columns);
  const text = typeof template === 'string' && template.trim() ? template : DEFAULT_TEMPLATE;
  const known = new Set(PLACEHOLDERS.map(p => p.name).filter(n => /^[A-Za-z]+$/.test(n)));
  const blockTokens = new Set(['#group', '/group', '#workspace', '/workspace']);
  const warnings = [];
  for (const m of text.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)) {
    const n = m[1];
    if (!blockTokens.has(n) && !known.has(n) && !warnings.includes(`未知のプレースホルダー: {{${n}}}`)) {
      warnings.push(`未知のプレースホルダー: {{${n}}}`);
    }
  }
  const opens = (text.match(/\{\{\s*#(?:group|workspace)\s*\}\}/g) || []).length;
  const closes = (text.match(/\{\{\s*\/(?:group|workspace)\s*\}\}/g) || []).length;
  if (opens !== closes || opens > 1 || (opens === 1 && !GROUP_BLOCK.test(text))) {
    warnings.push('{{#group}}と{{/group}}(旧名の{{#workspace}}と{{/workspace}}も可)は1組だけ、開始と終了の名前をそろえて書いてください');
  }

  // 1段目のグループ(ワークスペース軸=ワークスペース、カテゴリ軸=カテゴリ)を、書式から見て同じ形にそろえる(BM-138)
  const isCategoryAxis = data.groupBy === 'category';
  const groups = isCategoryAxis
    ? (data.categories || []).map(g => ({
      groupName: g.name || NO_CATEGORY_GROUP_NAME, workspaceId: '', workspaceName: '', workspaceFile: '',
      counts: g.counts, statusCounts: g.statusCounts, count: g.count,
      renderBody: () => (g.items.length === 0 ? EMPTY_TABLE_TEXT : renderTable(g.items, cols)),
    }))
    : data.workspaces.map(ws => ({
      groupName: `${ws.prefix ? `${ws.prefix} ` : ''}${ws.name}`, workspaceId: ws.prefix, workspaceName: ws.name, workspaceFile: ws.file,
      counts: ws.counts, statusCounts: ws.statusCounts, count: ws.count,
      renderBody: () => renderWorkspaceTable(ws, cols),
    }));
  if (isCategoryAxis) {
    const inner = (text.match(GROUP_BLOCK) || [])[2] || '';
    if (/\{\{\s*workspace(?:Id|Name|File)\s*\}\}/.test(inner)) {
      warnings.push('カテゴリ軸では{{workspaceId}}・{{workspaceName}}・{{workspaceFile}}は空になります。見出しには{{groupName}}を使ってください');
    }
  }

  const totalCount = data.workspaces.reduce((n, w) => n + w.count, 0);
  const global = {
    period: `${withDow(data.from)} 〜 ${data.to ? withDow(data.to) : '指定なし'}`,
    from: data.from,
    to: data.to,
    statuses: data.statuses.join(' / '),
    generatedAt: toJstDateTime(new Date().toISOString()),
    totalCount,
  };

  // 全体のプレースホルダーを先に展開し、そのあとでグループごとの表を差し込む(表の中身は再展開しない)
  const rendered = replaceVars(text, global).replace(GROUP_BLOCK, (m, name, inner) => {
    // カテゴリ軸で該当タスクがひとつも無い時は、枠が0回の繰り返しで消えてしまわないよう「該当なし」を出す
    if (isCategoryAxis && groups.length === 0) return EMPTY_TABLE_TEXT;
    return groups.map(g => {
      const c = g.counts;
      const parts = [`完了 ${c.done}件`, `対応中 ${c.doing}件`];
      if (c.overdue) parts.push(`期限超過 ${c.overdue}件`);
      if (c.planned) parts.push(`未着手 ${c.planned}件`);
      // BM-155: 件数情報を出さない時は、{{statusCounts}}と{{summary}}を直前の空白ごと取り除く
      // (「## 見出し {{statusCounts}}」が「## 見出し␣」と空白を残さないように、空にするのではなく先に消す)
      const tpl = showCounts ? inner : inner.replace(COUNT_PLACEHOLDERS, '');
      // {{table}}の中身にプレースホルダー風の文字列(タスク件名など)が入っても再展開しないよう、最後に差し込む
      const body = replaceVars(tpl, {
        groupName: g.groupName, workspaceId: g.workspaceId, workspaceName: g.workspaceName, workspaceFile: g.workspaceFile,
        summary: parts.join(' / '), statusCounts: renderStatusCounts(g.statusCounts), doneCount: c.done, doingCount: c.doing, overdueCount: c.overdue, count: g.count,
        table: '\u0000TABLE\u0000',
      });
      return body.replace('\u0000TABLE\u0000', () => g.renderBody());
    }).join('');
  });
  const markdown = rendered.replace(/\n{3,}/g, '\n\n').trim() + '\n';
  return { markdown, warnings, totalCount };
}

/**
 * 入力(クエリ/ボディ)を検証して正規化する。不正なら { error } を返す。
 */
function parseReportOptions(input, config, db) {
  const range = input.range === 'last' || input.range === 'this' ? weekRange(input.range) : null;
  const from = range ? range.from : input.from;
  // BT-555: 任意期間は終了日を省略できる(省略・空=上限なし)
  const openEnd = !range && (input.to === undefined || input.to === null || input.to === '');
  const to = range ? range.to : (openEnd ? OPEN_END : input.to);
  if (!isDate(from) || !isDate(to)) return { error: 'invalid_period', message: 'from/toはYYYY-MM-DD形式で指定してください' };
  if (from > to) return { error: 'invalid_period', message: '開始日が終了日より後です' };
  const known = (config.projects || []).map(p => p.file);
  const workspaces = Array.isArray(input.workspaces) && input.workspaces.length ? input.workspaces : known;
  const unknownWs = workspaces.find(w => !known.includes(w));
  if (unknownWs) return { error: 'unknown_workspace', message: `未登録のワークスペースです: ${unknownWs}` };
  const validStatuses = db.prepare('SELECT code FROM statuses').all().map(s => s.code);
  const statuses = Array.isArray(input.statuses) ? input.statuses : ['done', 'do'];
  const badStatus = statuses.find(s => !validStatuses.includes(s));
  if (badStatus) return { error: 'invalid_status', message: `不正なステータスです: ${badStatus}` };
  // groupBy(BM-138): 未指定/空は 'workspace'。それ以外の不正値は400
  let groupBy = 'workspace';
  if (input.groupBy !== undefined && input.groupBy !== null && input.groupBy !== '') {
    if (!GROUP_BY_VALUES.includes(input.groupBy)) {
      return { error: 'invalid_group_by', message: `groupByはworkspaceまたはcategoryで指定してください: ${String(input.groupBy)}` };
    }
    groupBy = input.groupBy;
  }
  const groupByCategory = input.groupByCategory === true || input.groupByCategory === '1' || input.groupByCategory === 'true';
  // showCounts(BM-155): 未指定/空はtrue(従来どおり件数情報を出す)。false/'0'/'false'で出さない。それ以外の値は400
  let showCounts = true;
  const sc = input.showCounts;
  if (sc !== undefined && sc !== null && sc !== '') {
    if (sc === false || sc === '0' || sc === 'false') showCounts = false;
    else if (sc !== true && sc !== '1' && sc !== 'true') {
      return { error: 'invalid_show_counts', message: `showCountsは1/0(true/false)で指定してください: ${String(sc)}` };
    }
  }
  // categories未指定=絞り込まない。配列の''(またはGETの__none__)はカテゴリなし
  let categories;
  if (Array.isArray(input.categories)) {
    if (input.categories.some(c => typeof c !== 'string')) return { error: 'invalid_category', message: 'categoriesは文字列の配列で指定してください' };
    categories = input.categories.map(c => (c === NO_CATEGORY_TOKEN ? '' : c));
  }
  // excludeTaskIds(BT-488): 週報から外すタスクの表示ID。未指定=外さない。EPICのIDは配下の子をまとめて外す
  let excludeTaskIds = null;
  if (input.excludeTaskIds !== undefined && input.excludeTaskIds !== null) {
    const ex = input.excludeTaskIds;
    if (!Array.isArray(ex) || ex.length > EXCLUDE_TASK_IDS_MAX || ex.some(id => typeof id !== 'string' || !TASK_ID_RE.test(id))) {
      return { error: 'invalid_exclude_task_ids', message: `excludeTaskIdsは「XX-001」形式のIDの配列(最大${EXCLUDE_TASK_IDS_MAX}件)で指定してください` };
    }
    excludeTaskIds = new Set(ex);
  }
  return { from, to, workspaces, statuses, groupBy, groupByCategory, showCounts, categories, excludeTaskIds };
}

function buildWeeklyReport(db, config, input, { template, columns }) {
  const opts = parseReportOptions(input, config, db);
  if (opts.error) return opts;
  const data = collectWeeklyReport(db, config, opts);
  const { markdown, warnings, totalCount } = renderWeeklyReport(data, { template, columns, showCounts: opts.showCounts });
  return { ok: true, from: opts.from, to: publicTo(opts.to), markdown, warnings, totalCount, data };
}

const TEMPLATE_FILE = 'weekly-report-template.json';
const TEMPLATE_MAX_LENGTH = 20000;

// 保存済みの書式(<backlogDir>配下のJSON)。無い/壊れている場合は既定にフォールバックする。
function loadTemplate(backlogDir) {
  const filePath = path.join(backlogDir, TEMPLATE_FILE);
  try {
    const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      template: typeof saved.template === 'string' && saved.template.trim() ? saved.template : DEFAULT_TEMPLATE,
      columns: normalizeColumns(saved.columns),
      saved: true,
    };
  } catch {
    return { template: DEFAULT_TEMPLATE, columns: DEFAULT_COLUMNS.slice(), saved: false };
  }
}

function saveTemplate(backlogDir, { template, columns }) {
  if (typeof template !== 'string' || !template.trim()) return { error: 'invalid_template', message: '書式が空です' };
  if (template.length > TEMPLATE_MAX_LENGTH) return { error: 'invalid_template', message: `書式は${TEMPLATE_MAX_LENGTH}文字までです` };
  const data = { template, columns: normalizeColumns(columns) };
  const filePath = path.join(backlogDir, TEMPLATE_FILE);
  fs.mkdirSync(backlogDir, { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
  return { ok: true, ...data };
}

function resetTemplate(backlogDir) {
  fs.rmSync(path.join(backlogDir, TEMPLATE_FILE), { force: true });
  return { ok: true, template: DEFAULT_TEMPLATE, columns: DEFAULT_COLUMNS.slice() };
}

module.exports = {
  loadTemplate, saveTemplate, resetTemplate, TEMPLATE_MAX_LENGTH,
  COLUMN_DEFS, DEFAULT_COLUMNS, DEFAULT_TEMPLATE, PLACEHOLDERS,
  weekRange, normalizeColumns, collectWeeklyReport, buildWeeklyCounts, renderWeeklyReport, buildWeeklyReport, parseReportOptions,
};
