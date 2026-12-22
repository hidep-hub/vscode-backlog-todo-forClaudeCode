'use strict';

const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createSchema } = require('../db/schema');
const { buildWorkspaceActivity, parseDays } = require('../db/workspace-activity');

function makeDb() {
  const db = new DatabaseSync(':memory:');
  createSchema(db);
  return db;
}

function insertTask(db, {
  workspace,
  seqNo,
  displayId,
  status = 'todo',
  createdAt,
  completedAt = null,
  deletedAt = null,
}) {
  db.prepare(`INSERT INTO tasks
    (workspace, seq_no, display_id, parent_id, title, status, sort_order,
     completed_at, deleted_at, created_at, created_by, updated_at, updated_by)
    VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'test', ?, 'test')`).run(
    workspace, seqNo, displayId, displayId, status, seqNo,
    completedAt, deletedAt, createdAt, createdAt,
  );
}

const config = { projects: [
  { file: 'alpha', prefix: 'AL', name: 'Alpha' },
  { file: 'beta', prefix: 'BE', name: 'Beta' },
  { file: 'empty', prefix: 'EM', name: 'Empty' },
] };
const NOW = new Date('2026-01-10T15:00:00.000Z'); // 2026-01-11 00:00 JST

test('BM-184: groups created and completed tasks by JST day and workspace', () => {
  const db = makeDb();
  try {
    insertTask(db, {
      workspace: 'alpha', seqNo: 1, displayId: 'AL-001', status: 'done',
      createdAt: '2026-01-09T14:59:59.999Z', completedAt: '2026-01-09T15:00:00.000Z',
    });
    insertTask(db, {
      workspace: 'alpha', seqNo: 2, displayId: 'AL-002', status: 'done',
      createdAt: '2026-01-10T15:00:00.000Z', completedAt: null,
    });
    insertTask(db, {
      workspace: 'alpha', seqNo: 3, displayId: 'AL-003', status: 'done',
      createdAt: '2026-01-08T14:59:59.999Z', completedAt: '2026-01-11T14:59:59.999Z',
    });
    insertTask(db, {
      workspace: 'alpha', seqNo: 4, displayId: 'AL-004', status: 'done',
      createdAt: '2026-01-09T14:00:00.000Z', completedAt: null,
      deletedAt: '2026-01-10T00:00:00.000Z',
    });
    insertTask(db, {
      workspace: 'beta', seqNo: 1, displayId: 'BE-001', status: 'todo',
      createdAt: '2026-01-10T15:00:00.000Z',
    });
    insertTask(db, {
      workspace: 'beta', seqNo: 2, displayId: 'BE-002', status: 'done',
      createdAt: '2026-01-08T14:00:00.000Z', completedAt: '2026-01-11T15:00:00.000Z',
    });

    const result = buildWorkspaceActivity(db, config, { days: '3', now: NOW });
    assert.equal(result.asOf, NOW.toISOString());
    assert.equal(result.days, 3);
    assert.deepEqual(result.workspaces[0], {
      file: 'alpha',
      prefix: 'AL',
      series: [
        { date: '2026-01-09', created: 2, done: 0 },
        { date: '2026-01-10', created: 0, done: 1 },
        { date: '2026-01-11', created: 1, done: 1 },
      ],
      totals: { created: 3, done: 2 },
      undatedDone: 2,
    });
    assert.deepEqual(result.workspaces[1], {
      file: 'beta',
      prefix: 'BE',
      series: [
        { date: '2026-01-09', created: 0, done: 0 },
        { date: '2026-01-10', created: 0, done: 0 },
        { date: '2026-01-11', created: 1, done: 0 },
      ],
      totals: { created: 1, done: 0 },
      undatedDone: 0,
    });
    assert.deepEqual(result.workspaces[2].totals, { created: 0, done: 0 });
    assert.equal('open' in result.workspaces[0].series[0], false);

    const scoped = buildWorkspaceActivity(db, config, { days: '3', workspace: 'alpha', now: NOW });
    assert.deepEqual(scoped.workspaces.map(workspace => workspace.file), ['alpha']);
    assert.equal(buildWorkspaceActivity(db, config, { workspace: 'Alpha', now: NOW }).error, 'unknown_workspace');
  } finally {
    db.close();
  }
});

test('BM-184: validates the requested date range and defaults to 30 days', () => {
  assert.equal(parseDays(undefined), 30);
  assert.equal(parseDays(null), 30);
  assert.equal(parseDays('1'), 1);
  assert.equal(parseDays('365'), 365);
  for (const value of ['', '0', '-1', '1.5', '366', '999999999999999999999']) {
    assert.equal(parseDays(value), null, `expected ${JSON.stringify(value)} to be rejected`);
  }

  const db = makeDb();
  try {
    assert.equal(buildWorkspaceActivity(db, config, { days: '366', now: NOW }).error, 'invalid_days');
  } finally {
    db.close();
  }
});
