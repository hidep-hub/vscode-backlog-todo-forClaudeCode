'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { test } = require('node:test');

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

test('serves the core task workflow through the REST API', async () => {
  const sourceRoot = path.resolve(__dirname, '..');
  const fixtureRoot = fs.mkdtempSync(path.join(sourceRoot, '.api-test-'));
  const dataDir = path.join(fixtureRoot, 'data');
  const port = await unusedPort();
  const config = {
    port, backlogDir: dataDir, defaultWorkspaceParent: fixtureRoot,
    columns: [
      { id: 'do', label: 'DO', match: ['do'] },
      { id: 'ready', label: 'READY', match: ['ready'] },
      { id: 'todo', label: 'TODO', match: ['todo'] },
      { id: 'done', label: 'DONE', match: ['done'] },
    ],
    projects: [{ file: 'test', prefix: 'TS', name: 'Test', workspace: fixtureRoot }],
  };
  fs.mkdirSync(dataDir, { recursive: true });
  for (const entry of ['server.js', 'workspace-repo.js', 'tags-api.js', 'comments-api.js', 'attachments-api.js', 'avatars-api.js', 'categories-api.js', 'its-settings-api.js', 'its-credentials.js', 'its-import-api.js', 'its-link-api.js', 'external-close-api.js', 'rules-sync-api.js', 'recent-commits-api.js', 'redmine-client.js', 'gitlab-client.js', 'github-client.js', 'package.json']) {
    fs.copyFileSync(path.join(sourceRoot, entry), path.join(fixtureRoot, entry));
  }
  fs.cpSync(path.join(sourceRoot, 'db'), path.join(fixtureRoot, 'db'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, 'config.json'), JSON.stringify(config), 'utf8');
  const child = spawn(process.execPath, ['server.js'], { cwd: fixtureRoot, stdio: 'ignore' });
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        const health = await request(baseUrl, '/api/health');
        if (health.status === 200) break;
      } catch { /* wait for startup */ }
      await new Promise(resolve => setTimeout(resolve, 100));
      if (attempt === 59) throw new Error('test server did not start');
    }
    assert.equal((await request(baseUrl, '/api/create-workspace', { file: 'extra', prefix: 'EX', name: 'Extra' })).body.ok, true);
    // BT-360: 作成エントリはsummaryを持ち、書込前にconfig.json.bakを残す
    const savedConfig = JSON.parse(fs.readFileSync(path.join(fixtureRoot, 'config.json'), 'utf8'));
    assert.equal(savedConfig.projects.find(p => p.file === 'extra').summary, '');
    assert.equal(fs.existsSync(path.join(fixtureRoot, 'config.json.bak')), true);
    // 同じfile/prefixでの再作成は400で拒否される
    assert.equal((await request(baseUrl, '/api/create-workspace', { file: 'extra2', prefix: 'EX' })).status, 400);
    // BT-428: 列の並び替え。idの集合が一致しない/重複/配列でない指定は400、成功時はボードの列順とconfig.jsonに反映される
    assert.equal((await request(baseUrl, '/api/update-column-order', { orderedIds: ['do', 'ready', 'todo'] })).status, 400);
    assert.equal((await request(baseUrl, '/api/update-column-order', { orderedIds: ['do', 'do', 'todo', 'done'] })).status, 400);
    assert.equal((await request(baseUrl, '/api/update-column-order', { orderedIds: ['do', 'ready', 'todo', 'unknown'] })).status, 400);
    assert.equal((await request(baseUrl, '/api/update-column-order', { orderedIds: 'todo' })).status, 400);
    const reordered = await request(baseUrl, '/api/update-column-order', { orderedIds: ['todo', 'ready', 'do', 'done'] });
    assert.equal(reordered.body.ok, true);
    assert.deepEqual((await request(baseUrl, '/api/board')).body.columns.map(c => c.id), ['todo', 'ready', 'do', 'done']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fixtureRoot, 'config.json'), 'utf8')).columns.map(c => c.id), ['todo', 'ready', 'do', 'done']);
    const added = await request(baseUrl, '/api/add-task', { title: 'API workflow', project: 'extra', status: 'todo' });
    assert.equal(added.body.ok, true);
    const taskId = added.body.id;
    assert.equal((await request(baseUrl, '/api/update-task', { taskId, description: 'verified', artifacts: ['docs/result.txt'] })).body.ok, true);
    assert.equal((await request(baseUrl, '/api/toggle-today', { taskId, value: true, actor: 'codex' })).body.pinned, true);
    assert.equal((await request(baseUrl, '/api/toggle-running', { taskId, value: true, actor: 'codex' })).body.running, true);
    assert.equal((await request(baseUrl, '/api/update-status', { taskId, newStatus: 'done', actor: 'codex' })).body.ok, true);
    const correctedAt = '2026-10-01T09:30:00+09:00';
    assert.equal((await request(baseUrl, '/api/update-task', { taskId, completedAt: correctedAt })).body.ok, true);
    const detail = await request(baseUrl, `/api/task/${taskId}`);
    assert.equal(detail.body.statusCode, 'done');
    assert.equal(detail.body.completedDate, '2026-10-01');
    assert.equal(detail.body.completedTs, '09:30:00');
    assert.deepEqual(detail.body.artifacts, ['docs/result.txt']);
    const completeEvents = await request(baseUrl, '/api/activity');
    assert.ok(completeEvents.body.some(event => event.taskId === taskId
      && event.eventType === 'completed_at_changed'
      && event.newValue === '2026-10-01T00:30:00.000Z'));
    const notDone = await request(baseUrl, '/api/add-task', { title: 'Not done', project: 'extra', status: 'todo' });
    assert.equal((await request(baseUrl, '/api/update-task', { taskId: notDone.body.id, completedAt: correctedAt })).status, 400);
    const board = (await request(baseUrl, '/api/board')).body;
    assert.ok(board.columns.length >= 4);
    // BT-497: ヘッダーティッカー廃止に伴い、boardにはrecentEventsを載せない
    assert.equal(board.recentEvents, undefined);
    // BT-499: workspaceCountsは常に付き、doneDaysを渡すと完了列が間引かれる。不正値は400
    assert.ok(board.workspaceCounts && typeof board.workspaceCounts === 'object');
    const thin = (await request(baseUrl, '/api/board?doneDays=1')).body;
    const thinDone = thin.columns.find(col => col.id === 'done');
    assert.ok(thinDone.hiddenByProject && typeof thinDone.doneSince === 'string');
    assert.equal(thinDone.totalCount, board.columns.find(col => col.id === 'done').totalCount);
    assert.equal((await request(baseUrl, '/api/board?doneDays=0')).status, 400);
    assert.equal((await request(baseUrl, '/api/board?doneDays=abc')).status, 400);
    const donePage = await request(baseUrl, '/api/done-items?limit=2');
    assert.equal(donePage.status, 200);
    assert.ok(Array.isArray(donePage.body.items) && donePage.body.items.length <= 2);
    assert.equal((await request(baseUrl, '/api/done-items?limit=0')).status, 400);
    assert.equal((await request(baseUrl, '/api/done-items?workspace=nope')).status, 400);
    assert.ok((await request(baseUrl, '/api/activity')).body.some(event => event.taskId === taskId));
    assert.equal((await request(baseUrl, '/api/delete-task', { taskId })).body.ok, true);

    const epicCreated = await request(baseUrl, '/api/add-task', { title: 'Epic pin workflow', project: 'extra', status: 'todo' });
    assert.equal(epicCreated.body.ok, true, JSON.stringify(epicCreated.body));
    const epic = epicCreated.body.id;
    const childCreated = await request(baseUrl, '/api/add-task', { title: 'Epic child', project: 'extra', status: 'todo', parentId: epic });
    assert.equal(childCreated.body.ok, true, JSON.stringify(childCreated.body));
    const childTask = childCreated.body.id;
    const pinEpic = await request(baseUrl, '/api/toggle-today', { taskId: epic, value: true, actor: 'codex' });
    assert.equal(pinEpic.body.pinned, true, JSON.stringify(pinEpic.body));
    assert.deepEqual(pinEpic.body.affectedTaskIds, [childTask]);
    const epicDetail = await request(baseUrl, `/api/task/${epic}`);
    assert.equal(epicDetail.body.todayFlag, false);
    assert.equal(epicDetail.body.children[0].todayFlag, true);
    const unpinEpic = await request(baseUrl, '/api/toggle-today', { taskId: epic, value: false, actor: 'codex' });
    assert.equal(unpinEpic.body.pinned, false);
    assert.equal((await request(baseUrl, `/api/task/${childTask}`)).body.todayFlag, false);

    const parentCreated = await request(baseUrl, '/api/add-task', { title: 'Drop target', project: 'extra', status: 'ready' });
    const draggedCreated = await request(baseUrl, '/api/add-task', { title: 'Dragged task', project: 'extra', status: 'do' });
    assert.equal(parentCreated.body.ok, true);
    assert.equal(draggedCreated.body.ok, true);
    const attached = await request(baseUrl, '/api/attach-to-parent', {
      taskIds: [draggedCreated.body.id], parentId: parentCreated.body.id,
    });
    assert.equal(attached.body.ok, true, JSON.stringify(attached.body));
    const draggedDetail = await request(baseUrl, `/api/task/${draggedCreated.body.id}`);
    assert.equal(draggedDetail.body.statusCode, 'do');
    const parentDetail = await request(baseUrl, `/api/task/${parentCreated.body.id}`);
    assert.deepEqual(parentDetail.body.children.map(child => child.id), [draggedCreated.body.id]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
