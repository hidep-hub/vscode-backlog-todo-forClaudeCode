'use strict';

// BT-499: boardの完了列を「直近N日に完了したもの」だけに間引き、過去分はページ単位で取れること、
// 間引いても件数(totalCount/hiddenByProject)が変わらないことを検証する。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { createSchema } = require('../db/schema');
const tasksRepo = require('../db/tasks-repo');
const { buildBoardFromDb, buildDoneItemsPage, doneSinceDate, buildWorkspaceCounts } = require('../db/board');

const config = {
  projects: [{ file: 'wsa', name: 'WsA' }, { file: 'wsb', name: 'WsB' }],
  columns: [
    { id: 'todo', label: 'TODO', match: ['todo'] },
    { id: 'done', label: 'DONE', match: ['done'], compact: true, limit: 5 },
  ],
};

function createFixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-dashboard-test-'));
  const db = new DatabaseSync(path.join(directory, 'backlog.sqlite3'));
  createSchema(db);
  db.prepare('INSERT INTO counters (workspace, prefix, next_seq) VALUES (?, ?, ?)').run('wsa', 'WA', 1);
  db.prepare('INSERT INTO counters (workspace, prefix, next_seq) VALUES (?, ?, ?)').run('wsb', 'WB', 1);
  return { db, directory };
}

function cleanup({ db, directory }) {
  db.close();
  fs.rmSync(directory, { recursive: true, force: true });
}

// JSTの日付(YYYY-MM-DD)の正午を、UTCのISO文字列にして返す
function jstNoon(ymd) {
  return new Date(`${ymd}T12:00:00+09:00`).toISOString();
}

test('doneSinceDate: doneDaysはJSTの「今日を含む」日数で、日付境界はJSTで決まる', () => {
  const now = new Date('2026-12-19T00:30:00+09:00'); // UTCでは12/18 15:30
  assert.equal(doneSinceDate(1, now), '2026-12-19');
  assert.equal(doneSinceDate(2, now), '2026-12-18');
  assert.equal(doneSinceDate(7, now), '2026-12-13');
});

test('完了列は直近の完了だけに間引かれ、totalCountとhiddenByProjectは間引き前の件数のまま', () => {
  const fixture = createFixture();
  try {
    const recent = tasksRepo.create(fixture.db, { workspace: 'wsa', title: 'recent', status: 'done', completedAt: jstNoon('2026-12-19') });
    tasksRepo.create(fixture.db, { workspace: 'wsa', title: 'yesterday', status: 'done', completedAt: jstNoon('2026-12-18') });
    tasksRepo.create(fixture.db, { workspace: 'wsa', title: 'old-a', status: 'done', completedAt: jstNoon('2026-12-01') });
    tasksRepo.create(fixture.db, { workspace: 'wsb', title: 'old-b1', status: 'done', completedAt: jstNoon('2026-11-01') });
    tasksRepo.create(fixture.db, { workspace: 'wsb', title: 'old-b2', status: 'done', completedAt: jstNoon('2026-11-02') });
    tasksRepo.create(fixture.db, { workspace: 'wsa', title: 'open', status: 'todo' });

    const full = buildBoardFromDb(fixture.db, config);
    assert.equal(full.columns.find(c => c.id === 'done').items.length, 5, '省略時は従来どおり全件');
    assert.equal(full.columns.find(c => c.id === 'done').hiddenByProject, undefined);

    const thin = buildBoardFromDb(fixture.db, config, null, { doneSince: '2026-12-18' });
    const done = thin.columns.find(c => c.id === 'done');
    assert.deepEqual(done.items.map(i => i.title).sort(), ['recent', 'yesterday']);
    assert.equal(done.totalCount, 5);
    assert.deepEqual(done.hiddenByProject, { WsA: 1, WsB: 2 });
    assert.equal(done.doneSince, '2026-12-18');
    assert.equal(thin.columns.find(c => c.id === 'todo').items.length, 1, '完了以外は間引かない');
    assert.ok(recent.display_id);
  } finally {
    cleanup(fixture);
  }
});

test('完了日が無い完了タスク(古いデータ)は直近に含めない', () => {
  const fixture = createFixture();
  try {
    const task = tasksRepo.create(fixture.db, { workspace: 'wsa', title: 'no-date', status: 'done', completedAt: jstNoon('2026-12-19') });
    fixture.db.prepare('UPDATE tasks SET completed_at = NULL WHERE id = ?').run(task.id);
    const done = buildBoardFromDb(fixture.db, config, null, { doneSince: '2026-12-18' }).columns.find(c => c.id === 'done');
    assert.equal(done.items.length, 0);
    assert.deepEqual(done.hiddenByProject, { WsA: 1 });
  } finally {
    cleanup(fixture);
  }
});

test('EPICは完了日が古ければ子ごと間引かれ、完了した子の単独itemも古ければ間引かれる', () => {
  const fixture = createFixture();
  try {
    const epic = tasksRepo.create(fixture.db, { workspace: 'wsa', title: 'old epic', status: 'done', completedAt: jstNoon('2026-10-01') });
    tasksRepo.create(fixture.db, { workspace: 'wsa', title: 'old child', status: 'done', completedAt: jstNoon('2026-10-01'), parentId: epic.id });
    const thin = buildBoardFromDb(fixture.db, config, null, { doneSince: '2026-12-18' });
    const done = thin.columns.find(c => c.id === 'done');
    assert.equal(done.items.length, 0);
    assert.equal(done.totalCount, 2, 'EPICと、完了した子の単独item');
  } finally {
    cleanup(fixture);
  }
});

test('buildDoneItemsPage: 間引かれた過去分だけを新しい順にページで返す', () => {
  const fixture = createFixture();
  try {
    tasksRepo.create(fixture.db, { workspace: 'wsa', title: 'recent', status: 'done', completedAt: jstNoon('2026-12-19') });
    for (let day = 1; day <= 5; day++) {
      tasksRepo.create(fixture.db, { workspace: 'wsa', title: `past-${day}`, status: 'done', completedAt: jstNoon(`2026-12-0${day}`) });
    }
    tasksRepo.create(fixture.db, { workspace: 'wsb', title: 'other-ws', status: 'done', completedAt: jstNoon('2026-11-30') });

    const page1 = buildDoneItemsPage(fixture.db, config, 'wsa', { doneSince: '2026-12-18', offset: 0, limit: 2 });
    assert.deepEqual(page1.items.map(i => i.title), ['past-5', 'past-4']);
    assert.equal(page1.total, 5);
    assert.equal(page1.nextOffset, 2);

    const page3 = buildDoneItemsPage(fixture.db, config, 'wsa', { doneSince: '2026-12-18', offset: 4, limit: 2 });
    assert.deepEqual(page3.items.map(i => i.title), ['past-1']);
    assert.equal(page3.nextOffset, null);

    const all = buildDoneItemsPage(fixture.db, config, null, { doneSince: '2026-12-18', limit: 100 });
    assert.equal(all.total, 6, 'ワークスペース省略時は全体');
    assert.ok(all.items.every(i => i.completedDate < '2026-12-18'));
  } finally {
    cleanup(fixture);
  }
});

test('buildWorkspaceCounts: 完了列を間引いても、DONE件数はサーバー側の集計で変わらない', () => {
  const fixture = createFixture();
  try {
    tasksRepo.create(fixture.db, { workspace: 'wsa', title: 'old', status: 'done', completedAt: jstNoon('2026-10-01') });
    tasksRepo.create(fixture.db, { workspace: 'wsa', title: 'open', status: 'todo' });
    assert.deepEqual(buildWorkspaceCounts(fixture.db, config), { WsA: { do: 0, ready: 0, todo: 1, done: 1 } });
  } finally {
    cleanup(fixture);
  }
});
