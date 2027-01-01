
// BT-487: 説明欄の追記API(POST /api/append-task-description)を実サーバーで検証する。
// comments-api.test.jsと同じフィクスチャ方式。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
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

async function request(baseUrl, pathname, body, rawBody) {
  const response = await fetch(`${baseUrl}${pathname}`, body === undefined && rawBody === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: rawBody !== undefined ? rawBody : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

const STAMP = '----\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} ADD----';

test('appends to the task description atomically with an optional JST timestamp line and without touching history', async () => {
  const sourceRoot = path.resolve(__dirname, '..');
  const fixtureRoot = fs.mkdtempSync(path.join(sourceRoot, '.api-test-'));
  const dataDir = path.join(fixtureRoot, 'data');
  const port = await unusedPort();
  const config = {
    port, backlogDir: dataDir, defaultWorkspaceParent: fixtureRoot,
    columns: [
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
  const detailOf = async id => (await fetch(`${baseUrl}/api/task/${id}`)).json();

  try {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        if ((await request(baseUrl, '/api/health')).status === 200) break;
      } catch { /* wait for startup */ }
      await new Promise(resolve => setTimeout(resolve, 100));
      if (attempt === 59) throw new Error('test server did not start');
    }

    assert.equal((await request(baseUrl, '/api/create-workspace', { file: 'extra', prefix: 'EX', name: 'Extra', workspace: fixtureRoot })).body.ok, true);
    const task = await request(baseUrl, '/api/add-task', { title: 'append target', project: 'extra', status: 'todo' });
    const taskId = task.body.id;
    assert.match(taskId, /^EX-\d+$/, JSON.stringify(task.body));
    const before = await detailOf(taskId);

    // 説明欄が空: AIのヘッダ(BT-560。場所は省略時ワークスペースの登録パス)+本文が入る。先頭に空行は付かない
    const first = await request(baseUrl, '/api/append-task-description', { taskId, text: '方針に合意した。\n- 項目1', actor: 'claude-code', session: { id: 'sess-1' } });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.ok, true);
    assert.equal(first.body.taskId, taskId);
    let detail = await detailOf(taskId);
    assert.ok(detail.description.startsWith('---\n> ![Claude Code](/api/avatar/claude-code) Claude Code\n> セッション: `sess-1`\n> 日付: '), detail.description);
    assert.match(detail.description, /\n> 場所: `[^`\n]+`\n\n方針に合意した。\n- 項目1$/);
    assert.equal((await request(baseUrl, '/api/append-task-description', { taskId, text: 'x', actor: 'codex', session: 'bad' })).body.error, 'invalid_header');
    assert.equal(first.body.descriptionLength, detail.description.length);
    assert.equal(detail.updatedBy, 'claude-code');

    // 2回目: 既存の末尾に空行1つを挟んで追記される(既存の内容は保たれる)
    const firstText = detail.description;
    const second = await request(baseUrl, '/api/append-task-description', { taskId, text: '  実施結果: OK  \n\n' });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    detail = await detailOf(taskId);
    assert.ok(detail.description.startsWith(`${firstText}\n\n----`));
    assert.match(detail.description, new RegExp(`${STAMP}\\n実施結果: OK$`));
    assert.equal(detail.updatedBy, 'user');

    // timestamp:false は区切り行を付けない
    const third = await request(baseUrl, '/api/append-task-description', { taskId, text: '区切りなしの追記', timestamp: false });
    assert.equal(third.status, 200);
    detail = await detailOf(taskId);
    assert.ok(detail.description.endsWith('実施結果: OK\n\n区切りなしの追記'));

    // 説明欄が空で timestamp:false: 本文だけ
    const plain = await request(baseUrl, '/api/add-task', { title: 'plain target', project: 'extra', status: 'todo' });
    await request(baseUrl, '/api/append-task-description', { taskId: plain.body.id, text: 'そのまま', timestamp: false });
    assert.equal((await detailOf(plain.body.id)).description, 'そのまま');

    // 履歴(task_events)には出ない
    const activity = await (await fetch(`${baseUrl}/api/activity`)).json();
    assert.ok(!activity.some(e => e.taskId === taskId && /desc|append/i.test(e.eventType)));
    assert.equal(before.description === '' || before.description === null || before.description === undefined, true);

    // 入力検証
    assert.equal((await request(baseUrl, '/api/append-task-description', { taskId, text: '   \n ' })).body.error, 'invalid_text');
    assert.equal((await request(baseUrl, '/api/append-task-description', { taskId })).body.error, 'invalid_text');
    assert.equal((await request(baseUrl, '/api/append-task-description', { taskId, text: 123 })).status, 400);
    const tooLong = await request(baseUrl, '/api/append-task-description', { taskId, text: 'x'.repeat(10001) });
    assert.deepEqual([tooLong.status, tooLong.body.error], [400, 'invalid_text']);
    assert.equal((await request(baseUrl, '/api/append-task-description', { taskId, text: 'x'.repeat(10000), timestamp: false })).status, 200);
    assert.equal((await request(baseUrl, '/api/append-task-description', { taskId, text: 'x', timestamp: 'false' })).body.error, 'invalid_timestamp');
    assert.equal((await request(baseUrl, '/api/append-task-description', { text: 'x' })).status, 400);
    assert.equal((await request(baseUrl, '/api/append-task-description', undefined, '{broken')).status, 400);
    assert.equal((await request(baseUrl, '/api/append-task-description', { taskId: 'EX-999', text: 'x' })).status, 404);

    // 論理削除済みは404
    const gone = await request(baseUrl, '/api/add-task', { title: 'to delete', project: 'extra', status: 'todo' });
    assert.equal((await request(baseUrl, '/api/delete-task', { taskId: gone.body.id })).body.ok, true);
    assert.equal((await request(baseUrl, '/api/append-task-description', { taskId: gone.body.id, text: 'x' })).status, 404);

    // 並行して追記しても、どれも失われない(全文置換だと消える)
    const racer = await request(baseUrl, '/api/add-task', { title: 'race target', project: 'extra', status: 'todo' });
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      request(baseUrl, '/api/append-task-description', { taskId: racer.body.id, text: `追記-${i}`, timestamp: false })));
    assert.ok(results.every(r => r.status === 200));
    const raced = (await detailOf(racer.body.id)).description;
    for (let i = 0; i < 12; i += 1) assert.ok(raced.includes(`追記-${i}`), `追記-${i} が失われた`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
