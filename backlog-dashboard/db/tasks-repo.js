'use strict';

const externalLinksRepo = require('./external-links-repo');
const { isAiActor, buildAiHeader } = require('./ai-header');

// タスクCRUDの基本操作(BT-186)。個々のAPI固有ロジック(GitHub連携、reorderの
// スコープ確定、ワークスペース移管の再採番等)は後続タスク(BT-189〜193)で追加する。
// 親子の深さ制限(2階層まで)はDB制約ではなくここ(attachToParent)で検証する
// (docs/design/backlog-db-schema-design-epic-bt169.md BT-182決定事項)。

function nowIso() {
  return new Date().toISOString();
}

function normalizeActor(actor) {
  if (typeof actor !== 'string') return 'user';
  const normalized = actor.trim();
  return normalized ? normalized.slice(0, 64) : 'user';
}

/**
 * task_eventsへ1行INSERTする(BT-241)。呼び出し元は対象のtasks更新と同一トランザクション
 * (BEGIN...COMMIT)に包むこと(docs/design/backlog-db-schema-design-epic-bt169.md決定事項:
 * 「tasks更新→task_events INSERT」の順で単一トランザクションに統一する)。
 * occurredAtを省略すると現在時刻になる。BT-242のバックフィル移行では、過去に遡って
 * completed_at/deleted_at当時の日時をそのまま記録するためにoccurredAtを明示指定する。
 */
function insertEvent(db, { taskId, taskDisplayId, eventType, oldValue = null, newValue = null, actor = 'user', occurredAt = null }) {
  db.prepare(`INSERT INTO task_events (task_id, task_display_id, event_type, old_value, new_value, actor, occurred_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(taskId, taskDisplayId, eventType, oldValue, newValue, actor, occurredAt || nowIso());
}

/**
 * displayId(例 "BT-181")から内部行を1件取得する。無ければnull。
 */
function getByDisplayId(db, displayId) {
  return db.prepare('SELECT * FROM tasks WHERE display_id = ? AND deleted_at IS NULL').get(displayId) || null;
}

/**
 * 内部ID(tasks.id)から1件取得する(BM-081: 検索結果の親タスク解決に使う。
 * parent_idは内部IDで保持されているためdisplayIdでは引けない)。無ければnull。
 */
function getById(db, id) {
  return db.prepare('SELECT * FROM tasks WHERE id = ? AND deleted_at IS NULL').get(id) || null;
}

/**
 * 指定タスクの直下の子の件数(削除済み除く)を返す(BM-081: 検索結果のEpic判定に使う)。
 */
function countChildren(db, taskId) {
  return db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE parent_id = ? AND deleted_at IS NULL').get(taskId).c;
}

/**
 * 指定ワークスペースの全タスク(削除済み除く)をフラットに返す。
 */
function listByWorkspace(db, workspace) {
  return db.prepare('SELECT * FROM tasks WHERE workspace = ? AND deleted_at IS NULL ORDER BY sort_order').all(workspace);
}

/**
 * 全ワークスペースの全タスク(削除済み除く)をフラットに返す(board用)。
 */
function listAll(db) {
  return db.prepare('SELECT * FROM tasks WHERE deleted_at IS NULL ORDER BY workspace, sort_order').all();
}

// board用途ではdescriptionを転送しない(BM-065: ブラウザが全量データを持つことによる
// ペイロード肥大化対策)。descriptionが必要な単体詳細取得(buildTaskDetail)は
// listAll/listByWorkspaceではなくgetByDisplayId(SELECT *)を使うため影響を受けない。
const BOARD_COLUMNS = `
  id, workspace, seq_no, display_id, parent_id, title, status, category, assignee,
  start_date, due_date, github_issue_number, github_issue_url, commit_hash, sort_order,
  completed_at, deleted_at, created_at, created_by, updated_at, updated_by
`;

/**
 * 全ワークスペースの全タスク(削除済み除く)をフラットに返す(board用、description列を含まない)。
 */
function listAllForBoard(db) {
  return db.prepare(`SELECT ${BOARD_COLUMNS} FROM tasks WHERE deleted_at IS NULL ORDER BY workspace, sort_order`).all();
}

/**
 * 指定ワークスペースの全タスク(削除済み除く)をフラットに返す(board用、description列を含まない)。
 * ?workspace=xxxでの絞り込み(BM-065)に使う。
 */
function listByWorkspaceForBoard(db, workspace) {
  return db.prepare(`SELECT ${BOARD_COLUMNS} FROM tasks WHERE workspace = ? AND deleted_at IS NULL ORDER BY sort_order`).all(workspace);
}

/**
 * counters.next_seqを払い出し、1件分インクリメントする(既存initCounter()と同じ意味づけ:
 * next_seqは「次に払い出す番号」)。counters行が無いワークスペースはエラーにする
 * (create-workspace API側でcounters行を作る責務を持つ想定、BT-193)。
 *
 * BT-228: next_seqが実際のtasks.seq_noの最大値に追いついていない(何らかの経緯で
 * countersだけ古い値のまま残った)場合、その古い値をそのまま払い出すとUNIQUE制約
 * (workspace, seq_no)に違反して追加が失敗し続ける。払い出し直前に実データの
 * MAX(seq_no)+1と比較し、大きい方を採用して自己修復する。
 */
function allocateSeq(db, workspace) {
  const row = db.prepare('SELECT prefix, next_seq FROM counters WHERE workspace = ?').get(workspace);
  if (!row) throw new Error(`counters行が存在しないワークスペースです: ${workspace}`);
  const maxRow = db.prepare('SELECT COALESCE(MAX(seq_no), 0) AS m FROM tasks WHERE workspace = ?').get(workspace);
  const seqNo = Math.max(row.next_seq, maxRow.m + 1);
  db.prepare('UPDATE counters SET next_seq = ? WHERE workspace = ?').run(seqNo + 1, workspace);
  return { prefix: row.prefix, seqNo };
}

/**
 * タスクを新規作成する。parentDisplayIdを渡すと子タスクとして作成する
 * (この場合、子は親と同じworkspaceに属する。渡されたworkspaceより親のworkspaceを優先する)。
 * sort_orderは暫定でMAX(sort_order)+1を使う(正式なスコープ確定はBT-189で完了、
 * reorder呼び出しまではこの暫定値のまま)。
 */
function create(db, { workspace, title, status, category = null, description = null, assignee = null,
  startDate = null, dueDate = null, parentDisplayId = null, createdBy = 'user',
  githubIssueNumber = null, githubIssueUrl = null, completedAt = null, externalLink = null }) {
  const parentRow = parentDisplayId ? getByDisplayId(db, parentDisplayId) : null;
  if (parentDisplayId && !parentRow) throw new Error(`親タスクが見つかりません: ${parentDisplayId}`);
  if (parentRow && parentRow.parent_id !== null) {
    throw new Error(`親子関係は2階層までのため、既に子タスクである "${parentDisplayId}" の下には追加できません`);
  }

  const effectiveWorkspace = parentRow ? parentRow.workspace : workspace;
  const { prefix, seqNo } = allocateSeq(db, effectiveWorkspace);
  const displayId = `${prefix}-${String(seqNo).padStart(3, '0')}`;
  const maxSort = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM tasks').get().m;
  const now = nowIso();
  // BT-377: DONEで追加する過去タスクは、入力された完了日時(未指定なら現在)をcompleted_atと履歴の基準にする
  const doneAt = status === 'done' ? (completedAt || now) : null;

  let result;
  db.exec('BEGIN');
  try {
    result = db.prepare(`INSERT INTO tasks
      (workspace, seq_no, display_id, parent_id, title, status, category, description, assignee,
       start_date, due_date, github_issue_number, github_issue_url, sort_order, completed_at,
       created_at, created_by, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      effectiveWorkspace, seqNo, displayId, parentRow ? parentRow.id : null, title, status, category, description,
      assignee, startDate, dueDate, githubIssueNumber, githubIssueUrl, maxSort + 1, doneAt, now, createdBy, now, createdBy
    );
    insertEvent(db, { taskId: result.lastInsertRowid, taskDisplayId: displayId, eventType: 'created', actor: createdBy, occurredAt: doneAt });
    if (doneAt) {
      insertEvent(db, {
        taskId: result.lastInsertRowid, taskDisplayId: displayId, eventType: 'status_changed',
        oldValue: null, newValue: 'done', actor: createdBy, occurredAt: doneAt,
      });
    }
    // BM-071: Redmine/GitLab取り込み時、タスク作成と同じトランザクションでリンクも登録する
    // (create()が自前でBEGIN/COMMITを持つため、呼び出し元で別トランザクションを張れない)。
    if (externalLink) {
      externalLinksRepo.insertLink(db, {
        taskId: result.lastInsertRowid,
        source: externalLink.source,
        host: externalLink.host,
        projectRef: externalLink.projectRef,
        issueKey: externalLink.issueKey,
        issueUrl: externalLink.issueUrl,
        linkedBy: createdBy,
        linkedAt: now,
      });
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  return getByDisplayId(db, displayId) || { id: result.lastInsertRowid, display_id: displayId };
}

/**
 * ステータスを更新する。実際に値が変化した場合のみtask_eventsにstatus_changedを記録する
 * (同じステータスへの再設定はイベントとして残さない、BT-241決定)。
 */
function updateStatus(db, displayId, newStatus, actor = 'user') {
  const existing = getByDisplayId(db, displayId);
  const now = nowIso();
  const actionActor = normalizeActor(actor);
  const completedAt = newStatus === 'done' ? now : null;
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE tasks SET status = ?, completed_at = ?, updated_at = ?, updated_by = ? WHERE display_id = ?')
      .run(newStatus, completedAt, now, actionActor, displayId);
    if (existing && existing.status !== newStatus) {
      insertEvent(db, {
        taskId: existing.id, taskDisplayId: displayId, eventType: 'status_changed',
        oldValue: existing.status, newValue: newStatus, actor: actionActor,
      });
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return getByDisplayId(db, displayId);
}

/**
 * pin(今日やる)フラグを設定する。実際に状態が変化した場合のみtask_eventsに
 * pinned/unpinnedを記録する(既にpin済みへの再pin等はイベントを残さない、BT-241決定)。
 */
function setPin(db, workspace, displayId, value, actor = 'user') {
  const task = getByDisplayId(db, displayId);
  const actionActor = normalizeActor(actor);
  if (!task) throw new Error(`タスクが見つかりません: ${displayId}`);
  db.exec('BEGIN');
  try {
    const exists = !!db.prepare('SELECT 1 FROM pins WHERE workspace = ? AND task_id = ?').get(workspace, task.id);
    if (value && !exists) {
      db.prepare('INSERT INTO pins (workspace, task_id, pinned_at) VALUES (?, ?, ?)').run(workspace, task.id, nowIso());
      insertEvent(db, { taskId: task.id, taskDisplayId: displayId, eventType: 'pinned', actor: actionActor });
    } else if (!value && exists) {
      db.prepare('DELETE FROM pins WHERE workspace = ? AND task_id = ?').run(workspace, task.id);
      insertEvent(db, { taskId: task.id, taskDisplayId: displayId, eventType: 'unpinned', actor: actionActor });
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/**
 * 実行中フラグを設定する。実際に状態が変化した場合のみtask_eventsに
 * running_started/running_stoppedを記録する(BT-241決定、setPinと同じ考え方)。
 */
function setRunning(db, workspace, displayId, value, actor = 'user') {
  const task = getByDisplayId(db, displayId);
  const actionActor = normalizeActor(actor);
  const now = nowIso();
  if (!task) throw new Error(`タスクが見つかりません: ${displayId}`);
  db.exec('BEGIN');
  try {
    const exists = !!db.prepare('SELECT 1 FROM running_tasks WHERE workspace = ? AND task_id = ?').get(workspace, task.id);
    if (value && !exists) {
      db.prepare('INSERT INTO running_tasks (workspace, task_id, started_at) VALUES (?, ?, ?)').run(workspace, task.id, now);
      db.prepare('INSERT INTO task_execution_sessions (task_id, agent_id, started_at) VALUES (?, ?, ?)')
        .run(task.id, actionActor, now);
      insertEvent(db, { taskId: task.id, taskDisplayId: displayId, eventType: 'running_started', actor: actionActor, occurredAt: now });
    } else if (!value && exists) {
      db.prepare('DELETE FROM running_tasks WHERE workspace = ? AND task_id = ?').run(workspace, task.id);
      db.prepare(`UPDATE task_execution_sessions
        SET stopped_at = ?, stopped_by = ?
        WHERE id = (
          SELECT id FROM task_execution_sessions
          WHERE task_id = ? AND stopped_at IS NULL
          ORDER BY started_at DESC, id DESC LIMIT 1
        )`).run(now, actionActor, task.id);
      insertEvent(db, { taskId: task.id, taskDisplayId: displayId, eventType: 'running_stopped', actor: actionActor, occurredAt: now });
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function isPinned(db, displayId) {
  const task = getByDisplayId(db, displayId);
  if (!task) return false;
  return !!db.prepare('SELECT 1 FROM pins WHERE task_id = ?').get(task.id);
}

function isRunning(db, displayId) {
  const task = getByDisplayId(db, displayId);
  if (!task) return false;
  return !!db.prepare('SELECT 1 FROM running_tasks WHERE task_id = ?').get(task.id);
}

/**
 * commit_hash列をカンマ区切り文字列で更新する(BT-179、旧md版BT-119相当)。
 */
function updateCommitHash(db, displayId, commitHashes) {
  const now = nowIso();
  db.prepare('UPDATE tasks SET commit_hash = ?, updated_at = ?, updated_by = ? WHERE display_id = ?')
    .run(commitHashes.join(','), now, 'user', displayId);
}

/**
 * 成果物(deliverables)を丸ごと入れ替える(BT-225)。既存行を全削除してartifacts配列
 * (パス文字列の配列)を新規sort_orderで挿入し直す。description列は現状使用箇所が
 * ないため常にNULL(BT-202で使用箇所なしと判断済み)。
 */
function setArtifacts(db, displayId, artifacts) {
  const task = getByDisplayId(db, displayId);
  if (!task) throw new Error(`タスクが見つかりません: ${displayId}`);
  const now = nowIso();
  db.prepare('DELETE FROM deliverables WHERE task_id = ?').run(task.id);
  const insert = db.prepare('INSERT INTO deliverables (task_id, description, path, sort_order) VALUES (?, NULL, ?, ?)');
  artifacts.forEach((path, idx) => insert.run(task.id, path, idx));
  db.prepare('UPDATE tasks SET updated_at = ?, updated_by = ? WHERE display_id = ?').run(now, 'user', displayId);
}

/**
 * title/description/category/assignee/startDate/dueDateのうち渡されたものだけ更新する。
 * assigneeが渡され、かつ実際に値が変化した場合のみtask_eventsにassignedを記録する
 * (title等だけの編集ではイベントを残さない、BT-241決定)。
 * dueDateが渡され、かつ実際に変化した場合(null/空文字は同一視)はdue_date_changedを記録する(BT-336)。
 * categoryが渡され、かつ実際に変化した場合(null/空文字は同一視)はcategory_changedを記録する(BM-105)。
 */
function updateFields(db, displayId, fields) {
  const allowed = { title: 'title', description: 'description', category: 'category', assignee: 'assignee', startDate: 'start_date', dueDate: 'due_date', completedAt: 'completed_at' };
  const sets = [];
  const values = [];
  for (const [key, column] of Object.entries(allowed)) {
    if (Object.prototype.hasOwnProperty.call(fields, key)) {
      sets.push(`${column} = ?`);
      values.push(fields[key]);
    }
  }
  if (sets.length === 0) return getByDisplayId(db, displayId);

  const existing = getByDisplayId(db, displayId);
  const assigneeChanged = Object.prototype.hasOwnProperty.call(fields, 'assignee')
    && existing && existing.assignee !== fields.assignee;
  const dueDateChanged = Object.prototype.hasOwnProperty.call(fields, 'dueDate')
    && existing && (existing.due_date || null) !== (fields.dueDate || null);
  const categoryChanged = Object.prototype.hasOwnProperty.call(fields, 'category')
    && existing && (existing.category || null) !== (fields.category || null);
  const completedAtChanged = Object.prototype.hasOwnProperty.call(fields, 'completedAt')
    && existing && existing.completed_at !== fields.completedAt;

  sets.push('updated_at = ?', 'updated_by = ?');
  values.push(nowIso(), 'user');

  db.exec('BEGIN');
  try {
    db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE display_id = ?`).run(...values, displayId);
    if (assigneeChanged) {
      insertEvent(db, {
        taskId: existing.id, taskDisplayId: displayId, eventType: 'assigned',
        oldValue: existing.assignee, newValue: fields.assignee, actor: 'user',
      });
    }
    if (dueDateChanged) {
      insertEvent(db, {
        taskId: existing.id, taskDisplayId: displayId, eventType: 'due_date_changed',
        oldValue: existing.due_date || null, newValue: fields.dueDate || null, actor: 'user',
      });
    }
    if (categoryChanged) {
      insertEvent(db, {
        taskId: existing.id, taskDisplayId: displayId, eventType: 'category_changed',
        oldValue: existing.category || null, newValue: fields.category || null, actor: 'user',
      });
    }
    if (completedAtChanged) {
      insertEvent(db, {
        taskId: existing.id, taskDisplayId: displayId, eventType: 'completed_at_changed',
        oldValue: existing.completed_at, newValue: fields.completedAt, actor: 'user',
      });
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return getByDisplayId(db, displayId);
}

// 説明欄への1回の追記の上限文字数(BT-487)
const APPEND_DESCRIPTION_MAX_LENGTH = 10000;

function appendError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * JST(UTC+9)の「YYYY-MM-DD HH:MM」を返す(BT-487: 追記の区切り行用。夏時間の無い固定オフセット)。
 */
function formatJstMinute(date) {
  return new Date(date.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

/**
 * 説明欄の末尾へ追記する(BT-487)。update-taskのdescriptionは全文置換のため、GET→連結→POSTの間に
 * 別の更新が入ると消える。ここでは読み取りと書き込みを1トランザクションで行い、原子的に追記する。
 * - 説明欄が空なら本文だけを入れ、空でなければ空行1つを挟んで末尾に足す。
 * - timestamp(既定true)なら、追記の先頭に「----YYYY-MM-DD HH:MM ADD----」(JST)の区切り行を入れる。
 * - actorがAIの場合は、区切り行の代わりにAI用のヘッダ(BT-560)を入れる。locationの省略時はdefaultLocation(workspace)。
 * - 履歴(task_events)には記録しない(何度も追記するとノイズになるため)。updated_at/updated_byだけ更新する。
 * @returns {{taskId: string, descriptionLength: number}}
 * @throws code: not_found / invalid_text / invalid_timestamp / invalid_header
 */
function appendDescription(db, displayId, text, { timestamp, actor, session, location, defaultLocation, now = new Date() } = {}) {
  if (timestamp !== undefined && typeof timestamp !== 'boolean') {
    throw appendError('invalid_timestamp', 'timestamp must be a boolean');
  }
  if (typeof text !== 'string') throw appendError('invalid_text', 'text must be a string');
  const body = text.replace(/\r\n?/g, '\n').trim();
  if (!body) throw appendError('invalid_text', 'text must not be empty');
  if (body.length > APPEND_DESCRIPTION_MAX_LENGTH) {
    throw appendError('invalid_text', `text must be ${APPEND_DESCRIPTION_MAX_LENGTH} characters or fewer`);
  }
  const actionActor = normalizeActor(actor);

  db.exec('BEGIN');
  try {
    const existing = getByDisplayId(db, displayId);
    if (!existing) throw appendError('not_found', `Task not found: ${displayId}`);
    let block = body;
    if (timestamp !== false) {
      // ヘッダの後ろは空行を挟む(挟まないと本文まで引用になる)
      block = isAiActor(actionActor)
        ? `${buildAiHeader({ actor: actionActor, session, location: location ?? defaultLocation?.(existing.workspace), now })}\n\n${body}`
        : `----${formatJstMinute(now)} ADD----\n${body}`;
    }
    const current = (existing.description || '').replace(/\s+$/, '');
    const next = current ? `${current}\n\n${block}` : block;
    db.prepare('UPDATE tasks SET description = ?, updated_at = ?, updated_by = ? WHERE display_id = ?')
      .run(next, now.toISOString(), actionActor, displayId);
    db.exec('COMMIT');
    return { taskId: displayId, descriptionLength: next.length };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/**
 * 期日の変更履歴を古い順で返す(BT-336)。taskIdsは内部ID(tasks.id)の配列。
 * @returns {Object<number, Array<{from: string|null, to: string|null, at: string, actor: string}>>}
 */
function listDueDateHistory(db, taskIds) {
  const result = {};
  if (taskIds.length === 0) return result;
  const placeholders = taskIds.map(() => '?').join(',');
  const rows = db.prepare(`SELECT task_id, old_value, new_value, actor, occurred_at FROM task_events
    WHERE event_type = 'due_date_changed' AND task_id IN (${placeholders})
    ORDER BY occurred_at, id`).all(...taskIds);
  for (const r of rows) {
    (result[r.task_id] = result[r.task_id] || []).push({ from: r.old_value, to: r.new_value, at: r.occurred_at, actor: r.actor });
  }
  return result;
}

/**
 * 子タスクを持つ場合は拒否する(has_children、既存md版delete-taskと同じ仕様)。
 * 呼び出し側でcatchし、e.code === 'has_children'を409判定に使う想定。
 */
function softDelete(db, displayId) {
  const task = getByDisplayId(db, displayId);
  if (!task) {
    const err = new Error(`Task not found: ${displayId}`);
    err.code = 'not_found';
    throw err;
  }
  const childCount = db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE parent_id = ? AND deleted_at IS NULL').get(task.id).c;
  if (childCount > 0) {
    const err = new Error('has_children');
    err.code = 'has_children';
    throw err;
  }
  const now = nowIso();
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE tasks SET deleted_at = ?, updated_at = ?, updated_by = ? WHERE display_id = ?')
      .run(now, now, 'user', displayId);
    insertEvent(db, { taskId: task.id, taskDisplayId: displayId, eventType: 'deleted', actor: 'user' });
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/**
 * childをparentの子として付け替える。2階層制限: parent自身が既に子(parent_idを持つ)場合は拒否。
 */
function attachToParent(db, childDisplayId, parentDisplayId) {
  const parent = getByDisplayId(db, parentDisplayId);
  if (!parent) throw new Error(`親タスクが見つかりません: ${parentDisplayId}`);
  if (parent.parent_id !== null) {
    throw new Error(`"${parentDisplayId}"は既に子タスクのため、その下には付け替えられません(親子関係は2階層まで)`);
  }
  const child = getByDisplayId(db, childDisplayId);
  if (!child) throw new Error(`子タスクが見つかりません: ${childDisplayId}`);
  const now = nowIso();
  db.prepare('UPDATE tasks SET parent_id = ?, updated_at = ?, updated_by = ? WHERE display_id = ?')
    .run(parent.id, now, 'user', childDisplayId);
  return getByDisplayId(db, childDisplayId);
}

function detachFromParent(db, displayId) {
  const now = nowIso();
  db.prepare('UPDATE tasks SET parent_id = NULL, updated_at = ?, updated_by = ? WHERE display_id = ?')
    .run(now, 'user', displayId);
  return getByDisplayId(db, displayId);
}

/**
 * 子を持つ親(Epic)の実効ステータスcodeを、子の最大進捗と親自身のステータスの
 * 大きい方から決める(db/board.jsのcomputeParentStatusCodeと同じ「C案」ロジック)。
 * 子を持たないタスクは自身のstatusをそのまま返す。
 * ボード上の列振り分け(db/board.js)はこの実効ステータスで行っているため、
 * reorder()のスコープ判定も同じ基準に合わせる必要がある(BT-200で発覚)。
 */
function getEffectiveStatus(db, row) {
  const children = db.prepare('SELECT status FROM tasks WHERE parent_id = ? AND deleted_at IS NULL').all(row.id);
  if (children.length === 0) return row.status;
  if (children.every(c => c.status === 'done')) return 'done';
  const rankMap = {};
  for (const s of db.prepare('SELECT code, sort_order FROM statuses').all()) rankMap[s.code] = s.sort_order;
  let maxRank = 0;
  let maxCode = 'todo';
  for (const c of children) {
    if (c.status === 'done') continue;
    const rank = rankMap[c.status] || 0;
    if (rank > maxRank) { maxRank = rank; maxCode = c.status; }
  }
  const parentRank = rankMap[row.status] || 0;
  return parentRank > maxRank ? row.status : maxCode;
}

/**
 * orderedIds(表示IDの配列、2件以上)の並び順でsort_orderを振り直す。
 * BT-187決定のスコープ: parent_id IS NULLのタスク同士は実効ステータス単位、
 * parent_idがあるタスク同士はparent_id単位でのみ並べ替えを許可する
 * (異なるスコープを混ぜて渡された場合はエラーにする)。
 * トップレベルの比較は生statusではなく実効ステータス(getEffectiveStatus)で行う。
 * Epicは子から集約したステータスでボードの列に表示される(db/board.js)ため、
 * 生statusで比較すると同じ列に見えているのに別スコープ扱いになりreorderが
 * 404で失敗していた(BT-200)。
 */
function reorder(db, orderedIds) {
  if (!Array.isArray(orderedIds) || orderedIds.length < 2) {
    throw new Error('orderedIds array (2+ items) is required');
  }
  const rows = orderedIds.map(id => getByDisplayId(db, id));
  const missingIdx = rows.findIndex(r => !r);
  if (missingIdx !== -1) throw new Error(`Task not found: ${orderedIds[missingIdx]}`);

  const scopeParentId = rows[0].parent_id;
  const scopeStatus = getEffectiveStatus(db, rows[0]);
  const sameScope = rows.every(r => scopeParentId === null
    ? (r.parent_id === null && getEffectiveStatus(db, r) === scopeStatus)
    : r.parent_id === scopeParentId);
  if (!sameScope) {
    throw new Error('reorder対象は同じ親を持つ子タスク同士、またはトップレベルで同じstatus同士である必要があります');
  }

  const now = nowIso();
  const stmt = db.prepare('UPDATE tasks SET sort_order = ?, updated_at = ?, updated_by = ? WHERE display_id = ?');
  db.exec('BEGIN');
  try {
    orderedIds.forEach((id, idx) => stmt.run(idx + 1, now, 'user', id));
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/**
 * タスクを別ワークスペース(プロジェクト)へ移動する。counters.prefixに基づいて
 * 表示IDを再採番する(既存md版move-taskと同じ挙動)。子を持つトップレベルタスクは
 * 拒否(has_children)。子タスク自体を移動する場合は親から切り離され新たな
 * トップレベルタスクになる(既存md版と同じ挙動: 移動先には常にh3として挿入されていた)。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} displayId
 * @param {string} targetFile - config.projects[].file
 * @param {Array<{file:string, prefix:string}>} projects - config.projects
 */
function moveWorkspace(db, displayId, targetFile, projects) {
  const targetProject = (projects || []).find(p => p.file.toLowerCase() === targetFile.toLowerCase());
  if (!targetProject) throw new Error(`Target project "${targetFile}" not found`);
  if (!targetProject.prefix) throw new Error(`Target project "${targetProject.file}" has no prefix configured`);

  const task = getByDisplayId(db, displayId);
  if (!task) throw new Error(`Task ${displayId} not found`);
  if (task.workspace.toLowerCase() === targetProject.file.toLowerCase()) {
    throw new Error(`Task ${displayId} is already in project "${targetProject.file}"`);
  }
  if (task.parent_id === null) {
    const childCount = db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE parent_id = ? AND deleted_at IS NULL').get(task.id).c;
    if (childCount > 0) {
      const err = new Error('has_children');
      err.code = 'has_children';
      throw err;
    }
  }

  const { prefix, seqNo } = allocateSeq(db, targetProject.file);
  const newDisplayId = `${prefix}-${String(seqNo).padStart(3, '0')}`;
  const maxSort = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM tasks').get().m;
  const now = nowIso();

  // タグはワークスペース単位のため、移動すると付与は引き継げない(BT-393)。解除を履歴に残す。
  const attachedTags = db.prepare(`SELECT t.id, t.name FROM task_tags tt JOIN tags t ON t.id = tt.tag_id
    WHERE tt.task_id = ?`).all(task.id);
  for (const tag of attachedTags) {
    insertEvent(db, { taskId: task.id, taskDisplayId: displayId, eventType: 'tag_removed', oldValue: tag.name });
  }
  db.prepare('DELETE FROM task_tags WHERE task_id = ?').run(task.id);

  db.prepare(`UPDATE tasks SET workspace = ?, seq_no = ?, display_id = ?, parent_id = NULL,
    sort_order = ?, updated_at = ?, updated_by = ? WHERE id = ?`)
    .run(targetProject.file, seqNo, newDisplayId, maxSort + 1, now, 'user', task.id);

  // BM-167: pins(今日やる)とrunning_tasks(実行中)は(workspace, task_id)の組で持つ。移動先に揃えないと、
  // 移動後のワークスペースで探す解除処理(setPin/setRunning)が行を見つけられず、DONEにしても
  // 停止ボタンを押してもスピナー(実行中)が止まらなくなる。
  db.prepare('UPDATE pins SET workspace = ? WHERE task_id = ?').run(targetProject.file, task.id);
  db.prepare('UPDATE running_tasks SET workspace = ? WHERE task_id = ?').run(targetProject.file, task.id);

  return { oldId: displayId, newId: newDisplayId, targetFile: targetProject.file };
}

// BT-470: 外部連携の履歴(external_link_added/removed)に記録する値。例: "GitHub #12"
const EXTERNAL_LINK_LABELS = { github: 'GitHub', redmine: 'Redmine', gitlab: 'GitLab' };
function formatExternalLinkValue(source, key) {
  return `${EXTERNAL_LINK_LABELS[source] || source} #${key}`;
}

/**
 * タスクにGitHub Issue番号/URLを紐付ける(BT-192)。
 * BT-470: 履歴(external_link_added)を同一トランザクションで記録する。既に別の番号が付いていれば
 * 解除(external_link_removed)も先に記録する(上書き時は解除+付与の2件)。
 */
function setGithubLink(db, displayId, issueNumber, issueUrl, actor = 'user') {
  const now = nowIso();
  const task = getByDisplayId(db, displayId);
  const actionActor = normalizeActor(actor);
  db.exec('BEGIN');
  try {
    if (task && task.github_issue_number) {
      insertEvent(db, { taskId: task.id, taskDisplayId: displayId, eventType: 'external_link_removed',
        oldValue: formatExternalLinkValue('github', task.github_issue_number), actor: actionActor });
    }
    db.prepare('UPDATE tasks SET github_issue_number = ?, github_issue_url = ?, updated_at = ?, updated_by = ? WHERE display_id = ?')
      .run(Number(issueNumber), issueUrl, now, actionActor, displayId);
    if (task) {
      insertEvent(db, { taskId: task.id, taskDisplayId: displayId, eventType: 'external_link_added',
        newValue: formatExternalLinkValue('github', issueNumber), actor: actionActor });
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return getByDisplayId(db, displayId);
}

/**
 * タスクのGitHub Issue紐づけを解除する(BT-470)。こちら側の列を空に戻すだけで、GitHub側へは何もしない。
 * 紐づいていなければ何もせずnullを返す。解除した場合は解除前の番号を返す。
 */
function clearGithubLink(db, displayId, actor = 'user') {
  const task = getByDisplayId(db, displayId);
  if (!task || !task.github_issue_number) return null;
  const actionActor = normalizeActor(actor);
  const previous = task.github_issue_number;
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE tasks SET github_issue_number = NULL, github_issue_url = NULL, updated_at = ?, updated_by = ? WHERE id = ?')
      .run(nowIso(), actionActor, task.id);
    insertEvent(db, { taskId: task.id, taskDisplayId: displayId, eventType: 'external_link_removed',
      oldValue: formatExternalLinkValue('github', previous), actor: actionActor });
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return previous;
}

/**
 * 直下の子タスク一覧(削除済み除く)を返す。Epic判定・sub-issue処理(BT-192)で使う。
 */
function getChildren(db, parentDisplayId) {
  const parent = getByDisplayId(db, parentDisplayId);
  if (!parent) return [];
  return db.prepare('SELECT * FROM tasks WHERE parent_id = ? AND deleted_at IS NULL ORDER BY sort_order').all(parent.id);
}

/**
 * 同一workspace内で指定のgithub_issue_numberを使っているタスク(論理削除を除く)を全件返す。
 * BM-158: 1issue:nタスクを許可したため、紐づけ前の共有確認と、完了時のclose判定に使う。
 * excludeDisplayId自身は対象から除く。
 */
function listByGithubIssueNumber(db, workspace, issueNumber, excludeDisplayId = null) {
  return db.prepare(`SELECT * FROM tasks WHERE workspace = ? AND github_issue_number = ?
    AND deleted_at IS NULL AND display_id != ? ORDER BY id`)
    .all(workspace, Number(issueNumber), excludeDisplayId || '');
}

/**
 * BM-158: GitHub Issueが複数タスクで共有されている場合の、完了時の同期方針を決める。
 * 完了コメントは各タスクの完了時に投稿し、issueのcloseは、同じissueに紐づく全タスク
 * (論理削除を除く)がdoneになった時だけ行う。紐づくタスクが1つだけなら従来どおり常にclose。
 * 完了したタスク自身のstatusはDBに反映済みの状態で呼ぶこと(他タスクだけを見る)。
 * @returns {{shared: boolean, close: boolean, pendingTaskIds: string[]}}
 */
function planGithubCompletionSync(db, task) {
  const others = listByGithubIssueNumber(db, task.workspace, task.github_issue_number, task.display_id);
  if (others.length === 0) return { shared: false, close: true, pendingTaskIds: [] };
  const pendingTaskIds = others
    .filter((o) => getEffectiveStatus(db, o) !== 'done')
    .map((o) => o.display_id);
  return { shared: true, close: pendingTaskIds.length === 0, pendingTaskIds };
}

/**
 * workspace内で既にGitHub連携済み(github_issue_number設定済み)の番号集合を返す
 * (fetch-issuesの重複スキップ判定に使う)。
 */
function listGithubLinkedNumbers(db, workspace) {
  const rows = db.prepare(`SELECT github_issue_number FROM tasks
    WHERE workspace = ? AND github_issue_number IS NOT NULL AND deleted_at IS NULL`).all(workspace);
  return new Set(rows.map(r => String(r.github_issue_number)));
}

// BM-081: サーバー側検索API用。ワークスペース横断(常に全件対象、boardの絞り込み状態と無関係)で
// タイトル/ID/担当者をLIKE、本文(description)をFTS5(trigram)で検索する。
// LIKEの'%','_','\'はエスケープし、ユーザー入力をそのままワイルドカードとして使わせない。
function escapeLikePattern(value) {
  return value.replace(/[\\%_]/g, c => `\\${c}`);
}

/**
 * タイトル・表示ID・担当者を対象にLIKE検索する(ワークスペース横断、常に全件)。
 * 大文字小文字区別なし(LIKEのデフォルト、ASCII範囲)。
 * @returns {Array} tasks行の配列(deleted_at IS NULL、SELECT *なのでdescriptionも含むが
 *   呼び出し側(server.js)でレスポンスに含めるかどうかを判断する)
 */
function searchByTitleIdAssignee(db, query, { limit = 50, workspace = null } = {}) {
  const pattern = `%${escapeLikePattern(query)}%`;
  return db.prepare(`SELECT * FROM tasks
    WHERE deleted_at IS NULL
      AND (? IS NULL OR workspace = ?)
      AND (title LIKE ? ESCAPE '\\' OR display_id LIKE ? ESCAPE '\\' OR assignee LIKE ? ESCAPE '\\')
    ORDER BY workspace, sort_order
    LIMIT ?`).all(workspace, workspace, pattern, pattern, pattern, limit);
}

// FTS5のMATCH右辺はクエリ構文(AND/OR/-/*/"等)として解釈される。ユーザー入力をそのまま渡すと
// 括弧やダブルクォートを含む検索語でsyntax errorになる(実機検証済み)。ダブルクォートで囲んで
// リテラルフレーズとして扱わせ、内部のダブルクォートは""にエスケープする(FTS5仕様上の表記)。
function quoteForFtsPhrase(query) {
  return `"${query.replace(/"/g, '""')}"`;
}

/**
 * 本文(description)をFTS5(trigram)で検索する(workspace指定でそのワークスペースのみ、省略時は横断)。
 * trigramは3文字未満のクエリだと常に0件になる(インデックス構造上の制約、実機検証済み)ため、
 * 呼び出し側で3文字未満の場合はこの関数を呼ばず空配列を返す運用にする。
 * @returns {Array<{task: object, snippet: string}>} タスク行とスニペット(本文中のヒット箇所抜粋)の配列
 */
function searchByBody(db, query, { limit = 50, workspace = null } = {}) {
  if (!query || query.length < 3) return [];
  const ftsQuery = quoteForFtsPhrase(query);
  const rows = db.prepare(`SELECT t.*, snippet(tasks_fts, 1, '[', ']', '...', 12) AS snippet
    FROM tasks_fts
    JOIN tasks t ON t.id = tasks_fts.rowid
    WHERE tasks_fts MATCH ? AND t.deleted_at IS NULL AND (? IS NULL OR t.workspace = ?)
    ORDER BY t.workspace, t.sort_order
    LIMIT ?`).all(ftsQuery, workspace, workspace, limit);
  return rows.map(r => ({ task: r, snippet: r.snippet }));
}

module.exports = {
  getByDisplayId, getById, countChildren, listByWorkspace, listAll, listAllForBoard, listByWorkspaceForBoard,
  allocateSeq, create, updateStatus,
  setPin, setRunning, isPinned, isRunning, updateFields, appendDescription, updateCommitHash, setArtifacts, softDelete,
  attachToParent, detachFromParent, reorder, moveWorkspace, getEffectiveStatus,
  setGithubLink, clearGithubLink, formatExternalLinkValue, getChildren, listByGithubIssueNumber, planGithubCompletionSync, listGithubLinkedNumbers, insertEvent, normalizeActor,
  listDueDateHistory, searchByTitleIdAssignee, searchByBody, escapeLikePattern,
};
