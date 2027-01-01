'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { createSchema } = require('../db/schema');

async function unusedPort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

function seedTasks(db, workspace, prefix, count, now) {
  const insert = db.prepare(`INSERT INTO tasks
    (workspace, seq_no, display_id, parent_id, title, status, sort_order,
     completed_at, deleted_at, created_at, created_by, updated_at, updated_by)
    VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'fixture', ?, 'fixture')`);
  let done = 0;
  let undatedDone = 0;
  db.exec('BEGIN');
  try {
    for (let index = 0; index < count; index += 1) {
      const seq = index + 1;
      const createdAt = new Date(now.getTime() - ((index % 20) + 1) * 86400000).toISOString();
      const status = index % 3 === 0 ? 'done' : 'todo';
      const isUndatedDone = status === 'done' && index % 30 === 0;
      const completedAt = status !== 'done' || isUndatedDone
        ? null
        : new Date(now.getTime() - ((index % 10) + 1) * 86400000).toISOString();
      const deletedAt = index % 100 === 0 ? now.toISOString() : null;
      if (status === 'done') {
        if (completedAt) done += 1;
        else undatedDone += 1;
      }
      insert.run(
        workspace, seq, `${prefix}-${String(seq).padStart(4, '0')}`, `${prefix} fixture task ${seq}`,
        status, seq, completedAt, deletedAt, createdAt, createdAt,
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { created: count, done, undatedDone };
}

test('BM-184: API validates scope, returns compact daily counts, and stays responsive at 859/3400 rows', async t => {
  const sourceRoot = path.resolve(__dirname, '..');
  const fixtureRoot = fs.mkdtempSync(path.join(sourceRoot, '.api-test-'));
  const dataDir = path.join(fixtureRoot, 'data');
  const port = await unusedPort();
  const config = {
    port,
    backlogDir: dataDir,
    defaultWorkspaceParent: fixtureRoot,
    columns: [
      { id: 'todo', label: 'TODO', match: ['todo'] },
      { id: 'done', label: 'DONE', match: ['done'] },
    ],
    projects: [
      { file: 'alpha-file', prefix: 'AL', name: 'Alpha display name', workspace: fixtureRoot },
      { file: 'beta-file', prefix: 'BE', name: 'Beta display name', workspace: fixtureRoot },
    ],
  };
  fs.mkdirSync(dataDir, { recursive: true });
  for (const entry of ['server.js', 'workspace-repo.js', 'tags-api.js', 'comments-api.js', 'attachments-api.js', 'avatars-api.js', 'categories-api.js', 'its-settings-api.js', 'its-credentials.js', 'its-import-api.js', 'its-link-api.js', 'external-close-api.js', 'rules-sync-api.js', 'recent-commits-api.js', 'redmine-client.js', 'gitlab-client.js', 'github-client.js', 'package.json']) {
    fs.copyFileSync(path.join(sourceRoot, entry), path.join(fixtureRoot, entry));
  }
  fs.cpSync(path.join(sourceRoot, 'db'), path.join(fixtureRoot, 'db'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, 'config.json'), JSON.stringify(config), 'utf8');

  const now = new Date();
  const db = new DatabaseSync(path.join(dataDir, 'backlog.sqlite3'));
  createSchema(db);
  const expectedAlpha = seedTasks(db, 'alpha-file', 'AL', 859, now);
  const expectedBeta = seedTasks(db, 'beta-file', 'BE', 2541, now);
  db.close();

  const child = spawn(process.execPath, ['server.js'], { cwd: fixtureRoot, stdio: 'ignore' });
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    let health;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        const response = await fetch(`${baseUrl}/api/health`);
        if (response.status === 200) {
          health = await response.json();
          break;
        }
      } catch { /* wait for startup */ }
      await new Promise(resolve => setTimeout(resolve, 100));
      if (attempt === 59) throw new Error('test server did not start');
    }
    assert.equal(health.apiVersion, require('../package.json').version);

    const startedAt = performance.now();
    const [allResponse, healthResponse] = await Promise.all([
      fetch(`${baseUrl}/api/workspace-activity?days=30`),
      fetch(`${baseUrl}/api/health`),
    ]);
    const concurrentElapsedMs = performance.now() - startedAt;
    assert.equal(allResponse.status, 200);
    assert.equal(healthResponse.status, 200);
    assert.ok(concurrentElapsedMs < 1000, `daily aggregation and health took ${concurrentElapsedMs.toFixed(1)}ms`);
    t.diagnostic(`all-workspace 3400-row aggregation with concurrent health: ${concurrentElapsedMs.toFixed(1)}ms`);

    const allText = await allResponse.text();
    const responseBytes = Buffer.byteLength(allText, 'utf8');
    assert.ok(responseBytes < 100_000, 'response should remain a compact summary, not task items');
    t.diagnostic(`all-workspace summary response: ${responseBytes} bytes`);
    const all = JSON.parse(allText);
    assert.equal(all.days, 30);
    assert.equal(all.workspaces.length, 2);
    const alpha = all.workspaces.find(workspace => workspace.file === 'alpha-file');
    const beta = all.workspaces.find(workspace => workspace.file === 'beta-file');
    assert.deepEqual(alpha.totals, { created: expectedAlpha.created, done: expectedAlpha.done });
    assert.equal(alpha.undatedDone, expectedAlpha.undatedDone);
    assert.deepEqual(beta.totals, { created: expectedBeta.created, done: expectedBeta.done });
    assert.equal(beta.undatedDone, expectedBeta.undatedDone);
    assert.equal(alpha.series.length, 30);
    assert.equal(typeof alpha.series[0].date, 'string');
    assert.equal('open' in alpha.series[0], false);

    const scopedStart = performance.now();
    const scopedResponse = await fetch(`${baseUrl}/api/workspace-activity?workspace=alpha-file`);
    const scopedElapsedMs = performance.now() - scopedStart;
    assert.equal(scopedResponse.status, 200);
    assert.ok(scopedElapsedMs < 1000, `859-task workspace query took ${scopedElapsedMs.toFixed(1)}ms`);
    t.diagnostic(`859-row workspace-filtered aggregation: ${scopedElapsedMs.toFixed(1)}ms`);
    const scoped = await scopedResponse.json();
    assert.equal(scoped.days, 30);
    assert.deepEqual(scoped.workspaces.map(workspace => workspace.file), ['alpha-file']);
    assert.deepEqual(scoped.workspaces[0].totals, { created: expectedAlpha.created, done: expectedAlpha.done });

    for (const url of [
      '/api/workspace-activity?days=0',
      '/api/workspace-activity?days=366',
      '/api/workspace-activity?days=1.5',
    ]) {
      const response = await fetch(`${baseUrl}${url}`);
      assert.equal(response.status, 400, url);
      assert.equal((await response.json()).error, 'invalid_days', url);
    }
    const unknown = await fetch(`${baseUrl}/api/workspace-activity?workspace=Alpha%20display%20name`);
    assert.equal(unknown.status, 400);
    assert.equal((await unknown.json()).error, 'unknown_workspace');
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit').catch(() => {});
    }
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
