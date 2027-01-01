'use strict';

// BT-502: backlogでは未完了なのに、紐づく外部issueがclose済みのタスクを見つける。
//   GET  /api/external-close-check?workspace=<projects[].file>&taskId=XX-001&refresh=1
//     -> { enabled, checkedAt, items:[{taskId,title,workspace,links:[{source,key,url,closedAt,reason}]}],
//          errors:[{workspace,source,message}] }
//   GET  /api/external-close-check-setting?prefix=XX  -> { prefix, enabled }
//   POST /api/external-close-check-setting {prefix, enabled}
//
// ワークスペースごとに有効化する(projects[].externalCloseCheck、既定はオフ)。無効なワークスペース、
// 未完了の紐づきタスクが無いワークスペースには通信しない。状態は読むだけで、何も変更しない。

const githubClientDefault = require('./github-client');
const gitlabClientDefault = require('./gitlab-client');
const redmineClientDefault = require('./redmine-client');
const itsCredentials = require('./its-credentials');
const externalLinksRepo = require('./db/external-links-repo');

const CACHE_TTL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10 * 1000;
const GITHUB_CONCURRENCY = 5;

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function withTimeout(promise, ms = REQUEST_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function createExternalCloseApi({
  config, credentialsPath, getDb, tasksRepo, readRequestBody, readGithubCredentials, saveEnabled,
  githubClient = githubClientDefault, gitlabClient = gitlabClientDefault, redmineClient = redmineClientDefault,
}) {
  // "workspace|source|host|projectRef|key" -> { at, value: null(open) | {closedAt, reason, url} }
  const cache = new Map();

  /** 紐づきがあり、実効ステータスがdoneでないタスク。 */
  function findTargets(db, workspace, taskId) {
    const rows = db.prepare(`
      SELECT id, display_id, title, github_issue_number, github_issue_url FROM tasks t
      WHERE t.workspace = ? AND t.deleted_at IS NULL
        AND (t.github_issue_number IS NOT NULL
             OR EXISTS (SELECT 1 FROM task_external_links l WHERE l.task_id = t.id))
      ORDER BY t.id
    `).all(workspace).filter((r) => !taskId || r.display_id === taskId);
    const links = externalLinksRepo.listLinksForTasks(db, rows.map((r) => r.id));
    return rows
      .filter((r) => tasksRepo.getEffectiveStatus(db, tasksRepo.getByDisplayId(db, r.display_id)) !== 'done')
      .map((r) => ({ ...r, links: links[r.id] || [] }));
  }

  /**
   * キャッシュに無いキーだけをまとめて取得する。
   * @returns {Promise<Map<string, object|null>>} key -> close情報(openならnull)。取得できなかったキーは入らない
   */
  async function resolveStates(scope, keys, refresh, fetchStates) {
    const result = new Map();
    const missing = [];
    for (const key of new Set(keys)) {
      const hit = cache.get(`${scope}|${key}`);
      if (!refresh && hit && Date.now() - hit.at < CACHE_TTL_MS) result.set(key, hit.value);
      else missing.push(key);
    }
    if (missing.length > 0) {
      for (const [key, value] of await fetchStates(missing)) {
        cache.set(`${scope}|${key}`, { at: Date.now(), value });
        result.set(key, value);
      }
    }
    return result;
  }

  function githubFetcher(creds, errors) {
    return async (keys) => {
      const states = new Map();
      const queue = [...keys];
      const worker = async () => {
        while (queue.length > 0) {
          const key = queue.shift();
          try {
            const issue = await withTimeout(githubClient.issues.get(creds.repoUrl, creds.token, key));
            states.set(key, issue.state === 'closed'
              ? { closedAt: issue.closed_at || null, reason: issue.state_reason || null, url: issue.html_url }
              : null);
          } catch (e) {
            errors.push(`#${key}: ${e.message}`);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(GITHUB_CONCURRENCY, queue.length) }, worker));
      return states;
    };
  }

  function gitlabFetcher(conn) {
    return async (keys) => {
      const issues = await withTimeout(gitlabClient.fetchIssuesByIids(conn.host, conn.token, conn.projectRef, keys));
      return issues.map((i) => [String(i.iid),
        i.state === 'closed' ? { closedAt: i.closed_at || null, reason: null, url: i.web_url } : null]);
    };
  }

  function redmineFetcher(conn) {
    return async (keys) => {
      const [issues, closedIds] = await withTimeout(Promise.all([
        redmineClient.fetchIssuesByIds(conn.host, conn.token, keys),
        redmineClient.fetchClosedStatusIds(conn.host, conn.token),
      ]));
      return issues.map((i) => [String(i.id),
        closedIds.has(i.status.id) ? { closedAt: i.closed_on || null, reason: null, url: null } : null]);
    };
  }

  async function checkWorkspace(project, { taskId, refresh }) {
    const targets = findTargets(getDb(), project.file, taskId);
    const items = new Map();
    const errors = [];
    if (targets.length === 0) return { items: [], errors };

    const add = (task, link) => {
      if (!items.has(task.display_id)) {
        items.set(task.display_id, { taskId: task.display_id, title: task.title, workspace: project.file, links: [] });
      }
      items.get(task.display_id).links.push(link);
    };

    const sources = [];
    const github = readGithubCredentials()[project.prefix];
    if (github && github.repoUrl && github.token) {
      const linked = targets
        .filter((t) => t.github_issue_number)
        .map((t) => ({ task: t, key: String(t.github_issue_number), url: t.github_issue_url }));
      sources.push({ source: 'github', scope: github.repoUrl, linked, fetcher: (errs) => githubFetcher(github, errs) });
    }
    for (const [source, makeFetcher] of [['gitlab', gitlabFetcher], ['redmine', redmineFetcher]]) {
      const conn = itsCredentials.resolveConnection(credentialsPath, project.file, source);
      if (!conn || !conn.token) continue;
      // 接続先を変更する前の紐づきは、番号が同じでも別のissueなので確認しない
      const linked = targets.flatMap((t) => t.links
        .filter((l) => l.source === source && l.projectRef === conn.projectRef && String(l.url).startsWith(conn.host))
        .map((l) => ({ task: t, key: String(l.key), url: l.url })));
      sources.push({ source, scope: `${conn.host}|${conn.projectRef}`, linked, fetcher: () => makeFetcher(conn) });
    }

    await Promise.all(sources.filter((s) => s.linked.length > 0).map(async (s) => {
      const keyErrors = [];
      try {
        const states = await resolveStates(`${project.file}|${s.source}|${s.scope}`,
          s.linked.map((l) => l.key), refresh, s.fetcher(keyErrors));
        for (const { task, key, url } of s.linked) {
          const closed = states.get(key);
          if (closed) add(task, { source: s.source, key, url: closed.url || url, closedAt: closed.closedAt, reason: closed.reason });
        }
      } catch (e) {
        keyErrors.push(e.message);
      }
      if (keyErrors.length > 0) errors.push({ workspace: project.file, source: s.source, message: keyErrors[0] });
    }));

    return { items: targets.map((t) => items.get(t.display_id)).filter(Boolean), errors };
  }

  async function handleCheck(res, url) {
    const workspace = url.searchParams.get('workspace') || null;
    const taskId = url.searchParams.get('taskId') || null;
    const refresh = url.searchParams.get('refresh') === '1';
    const projects = config.projects || [];
    let scoped = projects;
    if (taskId) {
      const task = tasksRepo.getByDisplayId(getDb(), taskId);
      if (!task) return sendJson(res, 404, { error: 'not_found' });
      scoped = projects.filter((p) => p.file === task.workspace);
    } else if (workspace) {
      scoped = projects.filter((p) => p.file === workspace);
      if (scoped.length === 0) return sendJson(res, 400, { error: 'unknown_workspace' });
    }
    const enabled = scoped.filter((p) => p.externalCloseCheck === true);
    const results = await Promise.all(enabled.map((p) => checkWorkspace(p, { taskId, refresh })));
    sendJson(res, 200, {
      enabled: enabled.length > 0,
      checkedAt: new Date().toISOString(),
      items: results.flatMap((r) => r.items),
      errors: results.flatMap((r) => r.errors),
    });
  }

  return function handle(req, res) {
    if (!req.url || !req.url.startsWith('/api/external-close-check')) return false;
    const url = new URL(req.url, 'http://localhost');
    const findByPrefix = (prefix) => (config.projects || []).find((p) => p.prefix === prefix);

    if (req.method === 'GET' && url.pathname === '/api/external-close-check') {
      handleCheck(res, url).catch((e) => sendJson(res, 500, { error: e.message }));
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/external-close-check-setting') {
      const project = findByPrefix(url.searchParams.get('prefix'));
      if (!project) sendJson(res, 404, { error: 'unknown_prefix' });
      else sendJson(res, 200, { prefix: project.prefix, enabled: project.externalCloseCheck === true });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/external-close-check-setting') {
      readRequestBody(req).then(({ prefix, enabled }) => {
        if (typeof enabled !== 'boolean') return sendJson(res, 400, { error: 'enabled must be boolean' });
        const project = findByPrefix(prefix);
        if (!project) return sendJson(res, 404, { error: 'unknown_prefix' });
        saveEnabled(project, enabled);
        sendJson(res, 200, { ok: true, prefix, enabled });
      }).catch(() => sendJson(res, 400, { error: 'Invalid JSON body' }));
      return true;
    }
    return false;
  };
}

module.exports = { createExternalCloseApi };
