
// BT-548: アバター画像API(HTTP)を実サーバーで検証する。attachments-api.test.jsと同じフィクスチャ方式。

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
  fs.cpSync(path.join(sourceRoot, 'public'), path.join(fixtureRoot, 'public'), { recursive: true });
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

const upload = async (baseUrl, agent, buffer) => {
  const response = await fetch(`${baseUrl}/api/upload-avatar?agent=${agent}`, { method: 'POST', body: buffer });
  return { status: response.status, body: await response.json() };
};

test('uploads, serves, backs up and resets avatar images', async () => {
  const s = await startServer();
  try {
    assert.deepEqual(await (await fetch(`${s.baseUrl}/api/avatars`)).json(), { avatars: {} });

    const done = await upload(s.baseUrl, 'kiro-crew', PNG);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const url = done.body.avatars['kiro-crew'];
    assert.match(url, /^\/api\/avatar\/kiro-crew\?v=\d+$/);

    const image = await fetch(`${s.baseUrl}${url}`);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(Buffer.from(await image.arrayBuffer()).equals(PNG));
    const overview = await (await fetch(`${s.baseUrl}/api/workspace-overview`)).json();
    assert.equal(overview.avatars['kiro-crew'], url);

    assert.equal((await upload(s.baseUrl, '..%2Fx', PNG)).status, 400);
    assert.equal((await upload(s.baseUrl, 'kiro', JPEG)).status, 415);
    assert.equal((await upload(s.baseUrl, 'kiro', Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]))).status, 413);
    // 差し替えの無いAIは初期画像を返し、固定キャッシュしない(BT-560)
    const fallback = await fetch(`${s.baseUrl}/api/avatar/codex`);
    assert.equal(fallback.status, 200);
    assert.equal(fallback.headers.get('content-type'), 'image/svg+xml');
    assert.equal(fallback.headers.get('cache-control'), 'no-cache');
    assert.equal((await fetch(`${s.baseUrl}/api/avatar/kiro-crew`)).headers.get('cache-control'), 'no-cache');
    assert.equal((await fetch(`${s.baseUrl}/api/avatar/nobody`)).status, 404);

    const backup = await post(s.baseUrl, '/api/backup', {});
    assert.equal(backup.status, 200, JSON.stringify(backup.body));
    const [latest] = (await (await fetch(`${s.baseUrl}/api/backups`)).json()).backups;
    assert.ok(fs.existsSync(path.join(s.dataDir, 'backups', latest.file, 'files', 'avatars', 'kiro-crew.png')));

    const reset = await post(s.baseUrl, '/api/delete-avatar', { agent: 'kiro-crew' });
    assert.deepEqual(reset.body.avatars, {});
    const afterReset = await fetch(`${s.baseUrl}${url}`);
    assert.equal(afterReset.headers.get('cache-control'), 'no-cache', '初期画像は固定キャッシュしない');
    assert.ok(!Buffer.from(await afterReset.arrayBuffer()).equals(PNG));
    assert.equal((await post(s.baseUrl, '/api/delete-avatar', { agent: 'nobody' })).status, 400);
  } finally {
    await s.stop();
  }
});
