
// BT-513: 画像添付API(HTTP)を実サーバーで検証する。comments-api.test.jsと同じフィクスチャ方式。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { test } = require('node:test');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 8)]);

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

async function upload(baseUrl, taskId, buffer, { filename = 'shot.png', actor } = {}) {
  const query = new URLSearchParams({ taskId, filename });
  if (actor) query.set('actor', actor);
  const response = await fetch(`${baseUrl}/api/upload-task-image?${query}`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: buffer,
  });
  return { status: response.status, body: await response.json() };
}

async function startServer() {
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
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      if ((await fetch(`${baseUrl}/api/health`)).status === 200) break;
    } catch { /* wait for startup */ }
    await new Promise(resolve => setTimeout(resolve, 100));
    if (attempt === 59) throw new Error('test server did not start');
  }
  assert.equal((await post(baseUrl, '/api/create-workspace', { file: 'extra', prefix: 'EX', name: 'Extra' })).body.ok, true);
  const newTask = async () => {
    const task = await post(baseUrl, '/api/add-task', { title: 'attach target', project: 'extra', status: 'todo' });
    assert.match(task.body.id, /^EX-\d+$/, JSON.stringify(task.body));
    return task.body.id;
  };
  return {
    baseUrl, dataDir, newTask,
    // Windowsではプロセスが終わる前だとフォルダを消せない(EPERM)ため、終了を待ってから片付ける
    stop: async () => {
      if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
      fs.rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

test('uploads, lists, serves and deletes task images through the REST API', async () => {
  const s = await startServer();
  try {
    const taskId = await s.newTask();
    const before = await (await fetch(`${s.baseUrl}/api/task/${taskId}`)).json();
    assert.equal(before.attachmentCount, 0);
    assert.deepEqual(before.attachments, []);

    // バイナリ直送(日本語のファイル名はURLエンコードで渡る)。actorも保存される
    const first = await upload(s.baseUrl, taskId, PNG, { filename: 'スクショ.png', actor: 'claude-code' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.ok, true);
    assert.equal(first.body.attachmentCount, 1);
    assert.equal(first.body.attachment.name, 'スクショ.png');
    assert.equal(first.body.attachment.createdBy, 'claude-code');
    assert.equal(first.body.attachment.mime, 'image/png');
    const second = await upload(s.baseUrl, taskId, JPEG, { filename: 'b.jpg' });
    assert.equal(second.body.attachmentCount, 2);

    // 配信: 中身・Content-Type・キャッシュ・nosniff
    const image = await fetch(`${s.baseUrl}${first.body.attachment.url}`);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
    assert.match(image.headers.get('cache-control'), /immutable/);
    assert.ok(Buffer.from(await image.arrayBuffer()).equals(PNG));

    // 一覧(貼った順)と、詳細・boardへの反映
    const list = await (await fetch(`${s.baseUrl}/api/task-attachments?taskId=${taskId}`)).json();
    assert.deepEqual(list.attachments.map(a => a.name), ['スクショ.png', 'b.jpg']);
    const detail = await (await fetch(`${s.baseUrl}/api/task/${taskId}`)).json();
    assert.equal(detail.attachmentCount, 2);
    assert.equal(detail.attachments.length, 2);
    const board = await (await fetch(`${s.baseUrl}/api/board`)).json();
    const boardItem = board.columns.find(c => c.id === 'todo').items.find(i => i.id === taskId);
    assert.equal(boardItem.attachmentCount, 2);
    assert.equal('attachments' in boardItem, false);

    // サイレント: 履歴に残らず、更新者も変わらない
    const activity = await (await fetch(`${s.baseUrl}/api/activity`)).json();
    const events = (Array.isArray(activity) ? activity : activity.events).filter(e => e.taskId === taskId);
    assert.deepEqual(events.map(e => e.eventType), ['created'], 'attachments must not create history events');
    assert.equal(detail.updatedBy, before.updatedBy);

    // 削除: 行とファイルが消え、配信は404になる
    const del = await post(s.baseUrl, '/api/delete-task-attachment', { attachmentId: first.body.attachment.id });
    assert.deepEqual(del.body, { ok: true, taskId, attachmentCount: 1 });
    assert.equal((await fetch(`${s.baseUrl}${first.body.attachment.url}`)).status, 404);
    assert.equal((await post(s.baseUrl, '/api/delete-task-attachment', { attachmentId: first.body.attachment.id })).status, 404);
    assert.equal((await post(s.baseUrl, '/api/delete-task-attachment', { attachmentId: 'x' })).status, 400);
  } finally {
    await s.stop();
  }
});

test('rejects non-images, oversize uploads, bad requests and unknown tasks with proper statuses', async () => {
  const s = await startServer();
  try {
    const taskId = await s.newTask();

    const svg = await upload(s.baseUrl, taskId, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), { filename: 'x.svg' });
    assert.equal(svg.status, 415, JSON.stringify(svg.body));
    assert.equal(svg.body.error, 'unsupported_type');

    // 拡張子が.pngでも中身が画像でなければ拒否する
    const fake = await upload(s.baseUrl, taskId, Buffer.from('this is not a png at all, really'), { filename: 'fake.png' });
    assert.equal(fake.status, 415);

    const empty = await upload(s.baseUrl, taskId, Buffer.alloc(0));
    assert.equal(empty.status, 400, JSON.stringify(empty.body));

    const big = await upload(s.baseUrl, taskId, Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]));
    assert.equal(big.status, 413, JSON.stringify(big.body));
    assert.equal(big.body.error, 'too_large');

    assert.equal((await upload(s.baseUrl, 'EX-999', PNG)).status, 404);
    const noTask = await fetch(`${s.baseUrl}/api/upload-task-image`, { method: 'POST', body: PNG });
    assert.equal(noTask.status, 400);
    assert.equal((await fetch(`${s.baseUrl}/api/task-attachments`)).status, 400);
    assert.equal((await fetch(`${s.baseUrl}/api/task-attachments?taskId=EX-999`)).status, 404);

    // 失敗したアップロードは何も残さない(サーバーはその後も動く)
    const list = await (await fetch(`${s.baseUrl}/api/task-attachments?taskId=${taskId}`)).json();
    assert.deepEqual(list.attachments, []);
    assert.equal(fs.existsSync(path.join(s.dataDir, 'attachments')), false, 'no directory is created until a valid upload');
    assert.equal((await upload(s.baseUrl, taskId, PNG)).status, 200);
  } finally {
    await s.stop();
  }
});

test('image serving only returns registered attachments and never escapes the attachments folder', async () => {
  const s = await startServer();
  try {
    const a = (await upload(s.baseUrl, await s.newTask(), PNG)).body.attachment;
    const [, , , internalId, stored] = a.url.split('/');

    assert.equal((await fetch(`${s.baseUrl}/api/task-image/${internalId}/${stored}`)).status, 200);
    assert.equal((await fetch(`${s.baseUrl}/api/task-image/${internalId}/missing.png`)).status, 404);
    assert.equal((await fetch(`${s.baseUrl}/api/task-image/999/${stored}`)).status, 404, 'another task id');
    assert.equal((await fetch(`${s.baseUrl}/api/task-image/${internalId}/..%2F..%2Fbacklog.sqlite3`)).status, 404);
    assert.equal((await fetch(`${s.baseUrl}/api/task-image/${internalId}/%2e%2e%2f%2e%2e%2fbacklog.sqlite3`)).status, 404);
    assert.equal((await fetch(`${s.baseUrl}/api/task-image/abc/${stored}`)).status, 404);
    // 実在するがDBに登録されていないファイルは配信しない
    fs.writeFileSync(path.join(s.dataDir, 'attachments', internalId, 'stray.png'), PNG);
    assert.equal((await fetch(`${s.baseUrl}/api/task-image/${internalId}/stray.png`)).status, 404);
  } finally {
    await s.stop();
  }
});

test('backups include the attachments folder so images survive a restore', async () => {
  const s = await startServer();
  try {
    const a = (await upload(s.baseUrl, await s.newTask(), PNG)).body.attachment;
    const [, , , internalId, stored] = a.url.split('/');

    const backup = await post(s.baseUrl, '/api/backup', {});
    assert.equal(backup.status, 200, JSON.stringify(backup.body));
    const backups = (await (await fetch(`${s.baseUrl}/api/backups`)).json()).backups;
    assert.equal(backups.length, 1);
    const copied = path.join(s.dataDir, 'backups', backups[0].file, 'files', 'attachments', internalId, stored);
    assert.ok(fs.readFileSync(copied).equals(PNG), 'the image file is copied into the backup');
  } finally {
    await s.stop();
  }
});
