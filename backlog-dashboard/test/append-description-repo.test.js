
// BT-487: 説明欄の追記(tasks-repo.appendDescription)のリポジトリ層を、固定時刻で検証する。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { createSchema } = require('../db/schema');
const tasksRepo = require('../db/tasks-repo');

function createTestDb() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-dashboard-test-'));
  const db = new DatabaseSync(path.join(directory, 'backlog.sqlite3'));
  createSchema(db);
  db.prepare('INSERT INTO counters (workspace, prefix, next_seq) VALUES (?, ?, ?)').run('test', 'TS', 1);
  return { db, directory };
}

function cleanup({ db, directory }) {
  db.close();
  fs.rmSync(directory, { recursive: true, force: true });
}

function errorOf(fn) {
  try { fn(); } catch (e) { return e; }
  assert.fail('expected an error');
}

const eventCount = db => db.prepare('SELECT COUNT(*) AS c FROM task_events').get().c;

test('the timestamp line uses JST, including across the date boundary', () => {
  const ctx = createTestDb();
  try {
    tasksRepo.create(ctx.db, { workspace: 'test', title: 't', status: 'todo' });
    // 2026-11-28 04:52 UTC = 13:52 JST
    tasksRepo.appendDescription(ctx.db, 'TS-001', '昼', { now: new Date('2026-11-28T04:52:00Z') });
    // 2026-11-28 16:30 UTC = 翌日 01:30 JST
    tasksRepo.appendDescription(ctx.db, 'TS-001', '夜', { now: new Date('2026-11-28T16:30:00Z') });
    assert.equal(
      tasksRepo.getByDisplayId(ctx.db, 'TS-001').description,
      '----2026-11-28 13:52 ADD----\n昼\n\n----2026-11-29 01:30 ADD----\n夜',
    );
  } finally { cleanup(ctx); }
});

test('appending records updated_at/updated_by only, with no task_events row', () => {
  const ctx = createTestDb();
  try {
    tasksRepo.create(ctx.db, { workspace: 'test', title: 't', status: 'todo', description: '既存の説明   \n\n' });
    const eventsBefore = eventCount(ctx.db);
    const now = new Date('2026-11-28T04:52:00Z');
    const result = tasksRepo.appendDescription(ctx.db, 'TS-001', '追記\r\n2行目', { timestamp: false, actor: 'kiro-crew', now });
    const row = tasksRepo.getByDisplayId(ctx.db, 'TS-001');
    // 既存末尾の空白は整理され、空行1つを挟む。改行はLFにそろう
    assert.equal(row.description, '既存の説明\n\n追記\n2行目');
    assert.equal(result.descriptionLength, row.description.length);
    assert.equal(row.updated_by, 'kiro-crew');
    assert.equal(row.updated_at, now.toISOString());
    assert.equal(eventCount(ctx.db), eventsBefore);
  } finally { cleanup(ctx); }
});

test('rejects invalid input with a code and leaves the task and transaction state untouched', () => {
  const ctx = createTestDb();
  try {
    tasksRepo.create(ctx.db, { workspace: 'test', title: 't', status: 'todo', description: 'そのまま' });
    assert.equal(errorOf(() => tasksRepo.appendDescription(ctx.db, 'TS-001', '  ')).code, 'invalid_text');
    assert.equal(errorOf(() => tasksRepo.appendDescription(ctx.db, 'TS-001', 5)).code, 'invalid_text');
    assert.equal(errorOf(() => tasksRepo.appendDescription(ctx.db, 'TS-001', 'x'.repeat(10001))).code, 'invalid_text');
    assert.equal(errorOf(() => tasksRepo.appendDescription(ctx.db, 'TS-001', 'x', { timestamp: 'no' })).code, 'invalid_timestamp');
    assert.equal(errorOf(() => tasksRepo.appendDescription(ctx.db, 'TS-999', 'x')).code, 'not_found');
    assert.equal(tasksRepo.getByDisplayId(ctx.db, 'TS-001').description, 'そのまま');
    // 失敗でトランザクションが開きっぱなしにならない(続けて正常に書ける)
    tasksRepo.appendDescription(ctx.db, 'TS-001', '続き', { timestamp: false });
    assert.equal(tasksRepo.getByDisplayId(ctx.db, 'TS-001').description, 'そのまま\n\n続き');
  } finally { cleanup(ctx); }
});
