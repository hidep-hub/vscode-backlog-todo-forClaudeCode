'use strict';

// BT-498: ホーム画面(ワークスペースカード)用の軽量な集計。
// boardのように全タスクをitemへ組み立てず、集計用のSQLだけで作る(タスクが数千件でも数ms〜十数msで済ませる方針)。
// 含めるもの: ワークスペース別の件数・実行中タスク・使われているカテゴリ・最終更新と、全体の合計・実行中一覧。

const { buildWorkspaceCounts } = require('./board');

const RUNNING_PER_WORKSPACE = 5; // カードに出す実行中タスクの最大件数(超過分は runningTotal で件数だけ返す)

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} config - projects[](file/name/prefix/workspace/summary), pinnedWorkspaces[]
 * @param {{repoMap?: Record<string,string>}} [options] - repoMap: プロジェクト表示名 → リポジトリURL
 */
function buildWorkspaceOverview(db, config, options = {}) {
  const repoMap = options.repoMap || {};
  const projects = (config.projects || []).filter(p => p.file && p.name);
  const nameByFile = {};
  for (const p of projects) nameByFile[p.file] = p.name;

  // 件数(親EPICは実効ステータスで1件)。プロジェクト表示名キー。
  const counts = buildWorkspaceCounts(db, config);

  // 最終更新(ワークスペースごとの tasks.updated_at の最大値)
  const updatedAtByFile = {};
  for (const row of db.prepare('SELECT workspace, MAX(updated_at) AS updatedAt FROM tasks WHERE deleted_at IS NULL GROUP BY workspace').all()) {
    updatedAtByFile[row.workspace] = row.updatedAt;
  }

  // 使われているカテゴリ: EPIC・単発自身のカテゴリ(子は親に従うため数えない)を、完了も含めて数える。
  const categoryMaster = new Map();
  for (const row of db.prepare('SELECT name, color, sort_order AS sortOrder FROM categories').all()) {
    categoryMaster.set(row.name, row);
  }
  const categoriesByFile = {};
  const categoryRows = db.prepare(`
    SELECT workspace, category AS name, COUNT(*) AS count
    FROM tasks
    WHERE deleted_at IS NULL AND parent_id IS NULL AND category IS NOT NULL AND category NOT IN ('', '-')
    GROUP BY workspace, category
  `).all();
  for (const row of categoryRows) {
    const master = categoryMaster.get(row.name);
    (categoriesByFile[row.workspace] = categoriesByFile[row.workspace] || []).push({
      name: row.name,
      color: master ? master.color : null,
      count: row.count,
      sortOrder: master ? master.sortOrder : Number.MAX_SAFE_INTEGER,
    });
  }
  for (const list of Object.values(categoriesByFile)) {
    // カテゴリマスタの並び順 → マスタ外(件数の多い順)
    list.sort((a, b) => a.sortOrder - b.sortOrder || b.count - a.count || a.name.localeCompare(b.name, 'ja'));
    for (const c of list) delete c.sortOrder;
  }

  // 実行中のタスク(EPICは子の集約のため除く)。作業中のアクター(agent_id)も付ける。
  const runningRows = db.prepare(`
    SELECT t.display_id AS id, t.title AS title, t.workspace AS workspace,
           p.display_id AS parentId, p.title AS parentTitle, rt.started_at AS startedAt,
           (SELECT s.agent_id FROM task_execution_sessions s
             WHERE s.task_id = t.id AND s.stopped_at IS NULL
             ORDER BY s.started_at DESC, s.id DESC LIMIT 1) AS agentId
    FROM running_tasks rt
    JOIN tasks t ON t.id = rt.task_id
    LEFT JOIN tasks p ON p.id = t.parent_id
    WHERE t.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = t.id AND c.deleted_at IS NULL)
    ORDER BY rt.started_at DESC, t.id DESC
  `).all();
  const running = runningRows.map(r => ({
    id: r.id,
    title: r.title,
    project: nameByFile[r.workspace] || r.workspace,
    workspace: r.workspace,
    parentId: r.parentId || null,
    parentTitle: r.parentTitle || null,
    agentId: r.agentId || null,
    startedAt: r.startedAt,
  }));
  const runningByFile = {};
  for (const r of running) (runningByFile[r.workspace] = runningByFile[r.workspace] || []).push(r);

  const pinned = Array.isArray(config.pinnedWorkspaces)
    ? config.pinnedWorkspaces.filter(file => nameByFile[file])
    : [];

  const totals = { do: 0, ready: 0, todo: 0, done: 0, total: 0, workspaces: projects.length, running: running.length };
  const workspaces = projects.map(p => {
    const c = counts[p.name] || { do: 0, ready: 0, todo: 0, done: 0 };
    const total = c.do + c.ready + c.todo + c.done;
    for (const code of ['do', 'ready', 'todo', 'done']) totals[code] += c[code];
    totals.total += total;
    const runningHere = runningByFile[p.file] || [];
    return {
      file: p.file,
      name: p.name,
      prefix: p.prefix || '',
      path: p.workspace || '',
      summary: typeof p.summary === 'string' ? p.summary : '',
      repoUrl: repoMap[p.name] || '',
      counts: { do: c.do, ready: c.ready, todo: c.todo, done: c.done },
      total,
      updatedAt: updatedAtByFile[p.file] || null,
      pinned: pinned.includes(p.file),
      running: runningHere.slice(0, RUNNING_PER_WORKSPACE).map(r => ({
        id: r.id, title: r.title, agentId: r.agentId, parentId: r.parentId,
      })),
      runningTotal: runningHere.length,
      categories: categoriesByFile[p.file] || [],
    };
  });

  return { workspaces, totals, running, pinned, workspaceCounts: counts };
}

module.exports = { buildWorkspaceOverview, RUNNING_PER_WORKSPACE };
