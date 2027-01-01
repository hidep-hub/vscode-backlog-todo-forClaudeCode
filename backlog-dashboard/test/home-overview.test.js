'use strict';

// BT-498: ホーム画面(ワークスペースカード)用のoverview、WebSocketの購読、ピン留めAPIの検証。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { test } = require('node:test');
const { WebSocket } = require('ws');

async function unusedPort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function request(baseUrl, pathname, body) {
  const response = await fetch(`${baseUrl}${pathname}`, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

// 接続して、受信したメッセージを溜める。waitFor(type, predicate)で次に条件を満たすメッセージを待つ。
function connect(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const received = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    received.push(msg);
    for (const w of [...waiters]) {
      if (w.type === msg.type && w.predicate(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
    }
  });
  return {
    ws, received,
    opened: once(ws, 'open'),
    waitFor(type, predicate = () => true, timeoutMs = 5000) {
      const hit = received.find(m => m.type === type && predicate(m));
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const w = { type, predicate, resolve };
        waiters.push(w);
        setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), timeoutMs);
      });
    },
  };
}

test('ホーム画面: overview・WebSocket購読・ピン留め', async () => {
  const sourceRoot = path.resolve(__dirname, '..');
  const fixtureRoot = fs.mkdtempSync(path.join(sourceRoot, '.home-test-'));
  const dataDir = path.join(fixtureRoot, 'data');
  const port = await unusedPort();
  const config = {
    port, backlogDir: dataDir, defaultWorkspaceParent: fixtureRoot,
    columns: [
      { id: 'do', label: 'DO', match: ['do'] },
      { id: 'ready', label: 'READY', match: ['ready'] },
      { id: 'todo', label: 'TODO', match: ['todo'] },
      { id: 'done', label: 'DONE', match: ['done'], compact: true, limit: 5 },
    ],
    projects: [{ file: 'test', prefix: 'TS', name: 'Test', workspace: fixtureRoot }],
  };
  fs.mkdirSync(dataDir, { recursive: true });
  for (const entry of ['server.js', 'workspace-repo.js', 'tags-api.js', 'comments-api.js', 'attachments-api.js', 'avatars-api.js', 'categories-api.js', 'its-settings-api.js', 'its-credentials.js', 'its-import-api.js', 'its-link-api.js', 'external-close-api.js', 'rules-sync-api.js', 'recent-commits-api.js', 'redmine-client.js', 'gitlab-client.js', 'github-client.js', 'package.json']) {
    fs.copyFileSync(path.join(sourceRoot, entry), path.join(fixtureRoot, entry));
  }
  fs.cpSync(path.join(sourceRoot, 'db'), path.join(fixtureRoot, 'db'), { recursive: true });
  fs.symlinkSync(path.join(sourceRoot, 'node_modules'), path.join(fixtureRoot, 'node_modules'), 'junction');
  fs.writeFileSync(path.join(fixtureRoot, 'config.json'), JSON.stringify(config), 'utf8');
  const child = spawn(process.execPath, ['server.js'], { cwd: fixtureRoot, stdio: 'ignore' });
  const baseUrl = `http://127.0.0.1:${port}`;
  const clients = [];

  try {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try { if ((await request(baseUrl, '/api/health')).status === 200) break; } catch { /* wait */ }
      await new Promise(resolve => setTimeout(resolve, 100));
      if (attempt === 59) throw new Error('test server did not start');
    }

    // データ: Alphaに実行中1件・カテゴリ付き、Betaに完了1件(ワークスペースはAPIで作る: 採番カウンタが必要なため)
    assert.equal((await request(baseUrl, '/api/create-workspace', { file: 'alpha', prefix: 'AL', name: 'Alpha' })).body.ok, true);
    assert.equal((await request(baseUrl, '/api/create-workspace', { file: 'beta', prefix: 'BE', name: 'Beta' })).body.ok, true);
    assert.equal((await request(baseUrl, '/api/update-workspace-summary', { project: 'Alpha', summary: 'アルファの概要' })).body.ok, true);
    assert.equal((await request(baseUrl, '/api/create-category', { name: '機能追加', color: '#3366cc' })).status, 200);
    const addRes = await request(baseUrl, '/api/add-task', { title: 'alpha-1', project: 'alpha', status: 'do', category: '機能追加' });
    assert.equal(addRes.status, 200, JSON.stringify(addRes));
    const a1 = addRes.body.id;
    await request(baseUrl, '/api/add-task', { title: 'alpha-2', project: 'alpha', status: 'todo' });
    await request(baseUrl, '/api/add-task', { title: 'beta-1', project: 'beta', status: 'done' });
    const runRes = await request(baseUrl, '/api/toggle-running', { taskId: a1, value: true, actor: 'claude-code' });
    assert.equal(runRes.body.ok, true, JSON.stringify(runRes));

    // GET /api/workspace-overview
    const overview = (await request(baseUrl, '/api/workspace-overview')).body;
    assert.equal(overview.type, 'overview');
    const alpha = overview.workspaces.find(w => w.file === 'alpha');
    assert.deepEqual(alpha.counts, { do: 1, ready: 0, todo: 1, done: 0 });
    assert.equal(alpha.prefix, 'AL');
    assert.equal(alpha.summary, 'アルファの概要');
    assert.deepEqual(alpha.categories, [{ name: '機能追加', color: '#3366cc', count: 1 }]);
    assert.equal(alpha.runningTotal, 1);
    assert.deepEqual(alpha.running.map(r => [r.id, r.agentId]), [[a1, 'claude-code']]);
    assert.ok(alpha.updatedAt);
    assert.deepEqual(overview.totals, { do: 1, ready: 0, todo: 1, done: 1, total: 3, workspaces: 3, running: 1 });
    assert.equal(overview.running[0].project, 'Alpha');
    assert.ok(overview.workspaceMap && overview.projectFileMap.Alpha === 'alpha', '画面が使うマップも同梱する');
    assert.equal(overview.columns, undefined, 'overviewにboardの列は含めない');

    // WebSocket: 接続時はoverviewだけ。購読するまでboardは来ない
    const c1 = connect(port); clients.push(c1);
    await c1.opened;
    await c1.waitFor('overview');
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(c1.received.filter(m => m.type === 'board').length, 0);

    // 購読すると、その範囲だけのboardが届く
    c1.ws.send(JSON.stringify({ type: 'subscribe', scope: 'alpha' }));
    const board = await c1.waitFor('board', m => m.scope === 'alpha');
    const ids = board.columns.flatMap(col => col.items.map(i => i.project));
    assert.ok(ids.length > 0 && ids.every(p => p === 'Alpha'), 'alphaのitemだけ');
    assert.ok(board.workspaceCounts && board.workspaceCounts.Beta, '件数は全ワークスペース分を常に持つ');

    // 変更時: 購読中の接続にはoverviewとboard、購読していない接続にはoverviewだけ
    const c2 = connect(port); clients.push(c2);
    await c2.opened; await c2.waitFor('overview');
    const before1 = c1.received.length; const before2 = c2.received.length;
    await request(baseUrl, '/api/add-task', { title: 'alpha-3', project: 'alpha', status: 'todo' });
    await c1.waitFor('board', m => m.columns.some(col => col.items.some(i => i.title === 'alpha-3')));
    await c2.waitFor('overview', m => m.workspaces.find(w => w.file === 'alpha').counts.todo === 2);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(c2.received.slice(before2).filter(m => m.type === 'board').length, 0, '購読していない接続にboardは送らない');
    assert.ok(c1.received.length > before1);

    // 全体の購読('*')と、不正な範囲
    c2.ws.send(JSON.stringify({ type: 'subscribe', scope: '*' }));
    const all = await c2.waitFor('board', m => m.scope === '*');
    assert.deepEqual([...new Set(all.columns.flatMap(col => col.items.map(i => i.project)))].sort(), ['Alpha', 'Beta']);
    c2.ws.send(JSON.stringify({ type: 'subscribe', scope: 'nope' }));
    assert.equal((await c2.waitFor('error')).error, 'invalid_scope');
    // 購読解除(null)後はboardが届かない
    c1.ws.send(JSON.stringify({ type: 'subscribe', scope: null }));
    await new Promise(resolve => setTimeout(resolve, 200));
    const afterUnsub = c1.received.length;
    await request(baseUrl, '/api/add-task', { title: 'alpha-4', project: 'alpha', status: 'todo' });
    await c1.waitFor('overview', m => m.workspaces.find(w => w.file === 'alpha').counts.todo === 3);
    assert.equal(c1.received.slice(afterUnsub).filter(m => m.type === 'board').length, 0);

    // ピン留め: 付け外し・不正なワークスペース・overviewへの反映・config.jsonへの保存
    assert.equal((await request(baseUrl, '/api/toggle-workspace-pin', { file: 'nope' })).status, 400);
    assert.equal((await request(baseUrl, '/api/toggle-workspace-pin', { file: 'beta', value: 'yes' })).status, 400);
    const pinned = (await request(baseUrl, '/api/toggle-workspace-pin', { file: 'beta' })).body;
    assert.deepEqual([pinned.pinned, pinned.pinnedWorkspaces], [true, ['beta']]);
    await request(baseUrl, '/api/toggle-workspace-pin', { file: 'alpha', value: true });
    const overview2 = (await request(baseUrl, '/api/workspace-overview')).body;
    assert.deepEqual(overview2.pinned, ['beta', 'alpha'], 'ピン行の並びはピンした順');
    assert.equal(overview2.workspaces.find(w => w.file === 'beta').pinned, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fixtureRoot, 'config.json'), 'utf8')).pinnedWorkspaces, ['beta', 'alpha']);
    assert.equal((await request(baseUrl, '/api/toggle-workspace-pin', { file: 'beta', value: false })).body.pinned, false);
  } finally {
    for (const c of clients) c.ws.close();
    child.kill();
    await once(child, 'exit').catch(() => {});
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
