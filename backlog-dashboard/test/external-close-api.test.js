'use strict';

// BT-502: 外部でclose済みのタスクの確認API。判定はモジュールに偽のクライアントを注入して、
// 完了コメントを重ねない動きは実サーバー(GitHub APIはスタブ)で検証する。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { test } = require('node:test');
const { createExternalCloseApi } = require('../external-close-api');

async function unusedPort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function post(baseUrl, pathname, body) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function get(baseUrl, pathname) {
  const response = await fetch(`${baseUrl}${pathname}`);
  return { status: response.status, body: await response.json() };
}

const GITHUB_STUB_SOURCE = `
const https = require('https');
const fs = require('fs');
const { EventEmitter } = require('events');
const realRequest = https.request;
https.request = function (options, callback) {
  if (!options || options.hostname !== 'api.github.com') return realRequest.apply(this, arguments);
  const req = new EventEmitter();
  let payload = '';
  req.write = (chunk) => { payload += chunk; };
  req.end = () => {
    fs.appendFileSync(process.env.GITHUB_STUB_LOG, JSON.stringify({
      method: options.method, path: options.path, body: payload ? JSON.parse(payload) : null,
    }) + '\\n');
    const m = /\\/issues\\/(\\d+)$/.exec(options.path);
    let body = {};
    if (options.method === 'GET' && options.path.startsWith('/repos/owner/repo/issues?')) {
      // BT-519: 1ページ目は100件(PR99件+issue101)。2ページ目に101の重複と102を返す
      const all = [
        ...Array.from({ length: 99 }, (_, i) => ({ number: 1000 + i, pull_request: {} })),
        { number: 101, title: 'epic', body: '- [ ] #102', state: 'open', labels: [{ name: 'backlog-todo' }], html_url: 'https://github.com/owner/repo/issues/101' },
        { number: 101, title: 'epic', body: '- [ ] #102', state: 'open', labels: [{ name: 'backlog-todo' }], html_url: 'https://github.com/owner/repo/issues/101' },
        { number: 102, title: 'child', body: '', state: 'closed', closed_at: '2026-10-05T03:00:00Z', html_url: 'https://github.com/owner/repo/issues/102' },
      ];
      const page = Number(/[?&]page=(\\d+)/.exec(options.path)[1]);
      body = all.slice((page - 1) * 100, page * 100);
    }
    if (options.method === 'GET' && m) body = { state: Number(m[1]) === 8 ? 'open' : 'closed', state_reason: 'completed', closed_at: '2026-10-05T03:00:00Z', number: Number(m[1]), html_url: 'https://github.com/owner/repo/issues/' + m[1] };
    const res = new EventEmitter();
    res.statusCode = options.method === 'POST' ? 201 : 200;
    res.setEncoding = () => {};
    setImmediate(() => { callback(res); res.emit('data', JSON.stringify(body)); res.emit('end'); });
  };
  return req;
};
`;

async function waitFor(predicate, description, timeoutMs = 5000) {
  const started = Date.now();
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for: ${description}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

test('closed external issues are reported for unfinished tasks only when the workspace enables it (BT-502)', async () => {
  const sourceRoot = path.resolve(__dirname, '..');
  const fixtureRoot = fs.mkdtempSync(path.join(sourceRoot, '.api-test-'));
  const dataDir = path.join(fixtureRoot, 'data');
  const port = await unusedPort();
  const stubLog = path.join(fixtureRoot, 'github-calls.log');
  const stubPath = path.join(fixtureRoot, 'github-https-stub.js');

  const config = {
    port, backlogDir: dataDir, defaultWorkspaceParent: fixtureRoot,
    columns: [
      { id: 'todo', label: 'TODO', match: ['todo'] },
      { id: 'done', label: 'DONE', match: ['done'] },
    ],
    projects: [],
  };
  fs.mkdirSync(dataDir, { recursive: true });
  for (const entry of ['server.js', 'workspace-repo.js', 'tags-api.js', 'comments-api.js', 'attachments-api.js', 'avatars-api.js', 'categories-api.js', 'its-settings-api.js', 'its-credentials.js', 'its-import-api.js', 'its-link-api.js', 'external-close-api.js', 'rules-sync-api.js', 'recent-commits-api.js', 'redmine-client.js', 'gitlab-client.js', 'github-client.js', 'package.json']) {
    fs.copyFileSync(path.join(sourceRoot, entry), path.join(fixtureRoot, entry));
  }
  fs.cpSync(path.join(sourceRoot, 'db'), path.join(fixtureRoot, 'db'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, 'config.json'), JSON.stringify(config), 'utf8');
  fs.writeFileSync(path.join(fixtureRoot, 'github-credentials.json'), JSON.stringify({
    TS: { repoUrl: 'https://github.com/owner/repo', token: 'mock-token' },
  }), 'utf8');
  fs.writeFileSync(stubPath, GITHUB_STUB_SOURCE, 'utf8');
  fs.writeFileSync(stubLog, '', 'utf8');

  const calls = () => fs.readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const callsFor = (method, issueNumber, suffix = '') => calls().filter(c => c.method === method
    && c.path === `/repos/owner/repo/issues/${issueNumber}${suffix}`);

  const child = spawn(process.execPath, ['--require', stubPath, 'server.js'], {
    cwd: fixtureRoot, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GITHUB_STUB_LOG: stubLog },
  });
  let serverOutput = '';
  child.stdout.on('data', (d) => { serverOutput += d.toString(); });
  child.stderr.on('data', (d) => { serverOutput += d.toString(); });
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        if ((await get(baseUrl, '/api/health')).status === 200) break;
      } catch { /* wait for startup */ }
      await new Promise(resolve => setTimeout(resolve, 100));
      if (attempt === 99) throw new Error('test server did not start. exitCode=' + child.exitCode + ' signalCode=' + child.signalCode + '\n' + serverOutput);
    }

    const createdWs = await post(baseUrl, '/api/create-workspace', { file: 'test', prefix: 'TS', name: 'Test' });
    assert.equal(createdWs.body.ok, true, JSON.stringify(createdWs.body));
    const addTask = async (title) => {
      const r = await post(baseUrl, '/api/add-task', { title, project: 'test', status: 'todo' });
      assert.equal(r.body.ok, true, JSON.stringify(r.body));
      return r.body.id;
    };
    const linked = async (title, number) => {
      const id = await addTask(title);
      const r = await post(baseUrl, '/api/github-link-issue', { taskId: id, issueNumber: number });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return id;
    };
    const closedTask = await linked('closed', 7);
    await linked('open', 8);
    const plain = await linked('normal done', 9);
    const issueGets = (n) => callsFor('GET', n).length;

    // 既定は無効。外部へは問い合わせない
    const before = calls().length;
    const disabled = await get(baseUrl, '/api/external-close-check?workspace=test');
    assert.deepEqual([disabled.body.enabled, disabled.body.items], [false, []]);
    assert.equal(calls().length, before);

    assert.equal((await post(baseUrl, '/api/external-close-check-setting', { prefix: 'TS', enabled: 'yes' })).status, 400);
    assert.equal((await post(baseUrl, '/api/external-close-check-setting', { prefix: 'ZZ', enabled: true })).status, 404);
    assert.equal((await post(baseUrl, '/api/external-close-check-setting', { prefix: 'TS', enabled: true })).body.ok, true);
    assert.equal((await get(baseUrl, '/api/external-close-check-setting?prefix=TS')).body.enabled, true);

    const checked = await get(baseUrl, '/api/external-close-check?workspace=test');
    assert.deepEqual(checked.body.items.map((i) => i.taskId), [closedTask, plain]);
    assert.deepEqual(checked.body.items[0].links, [{
      source: 'github', key: '7', url: 'https://github.com/owner/repo/issues/7', closedAt: '2026-10-05T03:00:00Z', reason: 'completed',
    }]);
    // 一定時間はキャッシュを使い、refresh=1で取り直す
    const count = issueGets(7);
    await get(baseUrl, '/api/external-close-check?workspace=test');
    assert.equal(issueGets(7), count);
    await get(baseUrl, `/api/external-close-check?taskId=${closedTask}&refresh=1`);
    assert.equal(issueGets(7), count + 1);

    assert.equal((await get(baseUrl, '/api/external-close-check?workspace=nope')).status, 400);
    assert.equal((await get(baseUrl, '/api/external-close-check?taskId=TS-999')).status, 404);

    // skipCommentIfClosed: close済みのIssueにはコメントもcloseもしない
    await post(baseUrl, '/api/update-status', { taskId: closedTask, newStatus: 'done', skipCommentIfClosed: true });
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(callsFor('POST', 7, '/comments').length, 0);
    assert.equal(callsFor('PATCH', 7).length, 0);
    // 指定しなければ、close済みでも従来どおりコメントする
    await post(baseUrl, '/api/update-status', { taskId: plain, newStatus: 'done' });
    await waitFor(() => callsFor('POST', 9, '/comments')[0], 'completion comment');

    // 完了したタスクは対象から外れる
    const after = await get(baseUrl, '/api/external-close-check?workspace=test');
    assert.deepEqual(after.body.items, []);
  } finally {
    child.kill();
    await once(child, 'exit').catch(() => {});
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

function fakeDeps({ links, projects }) {
  const rows = links.map((l, i) => ({ id: i + 1, display_id: `TS-00${i + 1}`, title: l.source, github_issue_number: null, github_issue_url: null }));
  const db = {
    prepare: (sql) => ({
      all: (...args) => (sql.includes('FROM tasks t') ? rows : args.map((id) => ({
        task_id: id, source: links[id - 1].source, issue_key: links[id - 1].key,
        issue_url: links[id - 1].url, project_ref: links[id - 1].projectRef,
      }))),
    }),
  };
  return {
    config: { projects },
    getDb: () => db,
    tasksRepo: { getByDisplayId: (_, id) => rows.find((r) => r.display_id === id), getEffectiveStatus: () => 'todo' },
    readGithubCredentials: () => ({}),
    readRequestBody: async () => ({}),
    saveEnabled: () => {},
  };
}

async function call(handle, url) {
  let status;
  return new Promise((resolve) => {
    handle({ method: 'GET', url }, {
      writeHead: (s) => { status = s; },
      end: (body) => resolve({ status, body: JSON.parse(body) }),
    });
  });
}

test('GitLab and Redmine closed states are detected, links to another project are ignored, failures are reported (BT-502)', async () => {
  const root = fs.mkdtempSync(path.join(path.resolve(__dirname, '..'), '.api-test-'));
  try {
    const credentialsPath = path.join(root, 'its-credentials.json');
    const itsCredentials = require('../its-credentials');
    itsCredentials.saveSettings(credentialsPath, 'test', 'gitlab', { projectUrl: 'https://gitlab.example.com/g/p', token: 't' });
    itsCredentials.saveSettings(credentialsPath, 'test', 'redmine', { projectUrl: 'http://redmine.example.com/projects/p', token: 't' });
    const gl = itsCredentials.resolveConnection(credentialsPath, 'test', 'gitlab');
    const rm = itsCredentials.resolveConnection(credentialsPath, 'test', 'redmine');
    const deps = fakeDeps({
      projects: [{ file: 'test', prefix: 'TS', externalCloseCheck: true }],
      links: [
        { source: 'gitlab', key: '1', url: `${gl.host}/g/p/-/issues/1`, projectRef: gl.projectRef },
        { source: 'gitlab', key: '1', url: `${gl.host}/other/-/issues/1`, projectRef: 'other' },
        { source: 'redmine', key: '5', url: `${rm.host}/issues/5`, projectRef: rm.projectRef },
      ],
    });
    let redmineFails = false;
    const handle = createExternalCloseApi({
      ...deps,
      credentialsPath,
      gitlabClient: { fetchIssuesByIids: async () => [{ iid: 1, state: 'closed', closed_at: '2026-10-01T00:00:00Z', web_url: 'https://gitlab.example.com/g/p/-/issues/1' }] },
      redmineClient: {
        fetchIssuesByIds: async () => { if (redmineFails) throw new Error('boom'); return [{ id: 5, status: { id: 9 }, closed_on: null }]; },
        fetchClosedStatusIds: async () => new Set([9]),
      },
    });
    const ok = await call(handle, '/api/external-close-check');
    assert.deepEqual(ok.body.items.map((i) => [i.taskId, i.links[0].source]), [['TS-001', 'gitlab'], ['TS-003', 'redmine']]);
    assert.deepEqual(ok.body.errors, []);

    redmineFails = true;
    const failed = await call(handle, '/api/external-close-check?refresh=1');
    assert.deepEqual(failed.body.items.map((i) => i.taskId), ['TS-001']);
    assert.deepEqual(failed.body.errors, [{ workspace: 'test', source: 'redmine', message: 'boom' }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
