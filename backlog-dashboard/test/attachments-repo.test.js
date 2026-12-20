
// BT-513: 画像添付のリポジトリ層(保存・判定・削除・件数・配信解決)とboard・詳細への反映を検証する。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { createSchema } = require('../db/schema');
const tasksRepo = require('../db/tasks-repo');
const attachmentsRepo = require('../db/attachments-repo');
const { buildBoardFromDb, buildTaskDetail } = require('../db/board');

const CONFIG = {
  columns: [{ id: 'todo', label: 'TODO', match: ['todo'] }, { id: 'done', label: 'DONE', match: ['done'] }],
  projects: [
    { file: 'test', prefix: 'TS', name: 'Test' },
    { file: 'other', prefix: 'OT', name: 'Other' },
  ],
};

// 判定は先頭バイトだけを見るので、最小限のヘッダ+適当なパディングで足りる
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 2)]);
const GIF = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(32, 3)]);
const WEBP = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4, 4), Buffer.from('WEBP', 'latin1'), Buffer.alloc(32, 4)]);

function createTestDb() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-dashboard-test-'));
  const db = new DatabaseSync(path.join(directory, 'backlog.sqlite3'));
  createSchema(db);
  db.prepare('INSERT INTO counters (workspace, prefix, next_seq) VALUES (?, ?, ?)').run('test', 'TS', 1);
  db.prepare('INSERT INTO counters (workspace, prefix, next_seq) VALUES (?, ?, ?)').run('other', 'OT', 1);
  return { db, directory, attachmentsDir: path.join(directory, 'attachments') };
}

function cleanup({ db, directory }) {
  db.close();
  fs.rmSync(directory, { recursive: true, force: true });
}

function errorOf(fn) {
  try { fn(); } catch (e) { return e; }
  assert.fail('expected an error');
}

test('createSchema adds task_attachments to an existing DB without touching tasks and is re-runnable', () => {
  const f = createTestDb();
  try {
    const task = tasksRepo.create(f.db, { workspace: 'test', title: 'keep me', status: 'todo' });
    f.db.exec('DROP TABLE task_attachments;');

    createSchema(f.db);
    createSchema(f.db);

    const names = f.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
    assert.ok(names.includes('task_attachments'));
    const columns = f.db.prepare('PRAGMA table_info(tasks)').all().map(c => c.name);
    assert.ok(!columns.some(c => c.includes('attach')), 'tasks table must not gain attachment columns');
    assert.equal(f.db.prepare('SELECT title FROM tasks WHERE id = ?').get(task.id).title, 'keep me');
  } finally {
    cleanup(f);
  }
});

test('sniffImage recognizes png/jpeg/gif/webp by magic bytes and rejects everything else (incl. svg)', () => {
  assert.deepEqual(attachmentsRepo.sniffImage(PNG), { mime: 'image/png', ext: 'png' });
  assert.deepEqual(attachmentsRepo.sniffImage(JPEG), { mime: 'image/jpeg', ext: 'jpg' });
  assert.deepEqual(attachmentsRepo.sniffImage(GIF), { mime: 'image/gif', ext: 'gif' });
  assert.deepEqual(attachmentsRepo.sniffImage(WEBP), { mime: 'image/webp', ext: 'webp' });
  assert.equal(attachmentsRepo.sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
  assert.equal(attachmentsRepo.sniffImage(Buffer.from('plain text, definitely not an image')), null);
  assert.equal(attachmentsRepo.sniffImage(Buffer.from([0x89, 0x50])), null, 'too short');
  assert.equal(attachmentsRepo.sniffImage('not a buffer'), null);
});

test('addAttachment stores the file under attachments/<internal id>/, keeps metadata, and stays silent', () => {
  const f = createTestDb();
  try {
    const task = tasksRepo.create(f.db, { workspace: 'test', title: 't', status: 'todo' });
    const before = f.db.prepare('SELECT updated_at, updated_by FROM tasks WHERE id = ?').get(task.id);
    const eventsBefore = f.db.prepare('SELECT COUNT(*) AS n FROM task_events').get().n;

    const { attachment, attachmentCount } = attachmentsRepo.addAttachment(f.db, f.attachmentsDir, task.display_id, {
      buffer: PNG, filename: 'C:\\Users\\x\\スクショ 1.png', actor: 'claude-code',
    });
    assert.equal(attachmentCount, 1);
    assert.equal(attachment.name, 'スクショ 1.png', 'directory part is stripped, Japanese is kept');
    assert.equal(attachment.mime, 'image/png');
    assert.equal(attachment.sizeBytes, PNG.length);
    assert.equal(attachment.createdBy, 'claude-code');
    assert.match(attachment.url, new RegExp(`^/api/task-image/${task.id}/[0-9a-f-]{36}\\.png$`));

    const stored = path.join(f.attachmentsDir, String(task.id), attachment.url.split('/').pop());
    assert.ok(fs.readFileSync(stored).equals(PNG), 'file content is stored as is');

    const after = f.db.prepare('SELECT updated_at, updated_by FROM tasks WHERE id = ?').get(task.id);
    assert.deepEqual({ ...after }, { ...before }, 'attachment must not change updated_at/updated_by');
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM task_events').get().n, eventsBefore, 'attachment must not create task_events');
  } finally {
    cleanup(f);
  }
});

test('addAttachment rejects non-images, oversize, empty data and unknown tasks without leaving files', () => {
  const f = createTestDb();
  try {
    const task = tasksRepo.create(f.db, { workspace: 'test', title: 't', status: 'todo' });
    const add = (id, buffer) => () => attachmentsRepo.addAttachment(f.db, f.attachmentsDir, id, { buffer, filename: 'x' });

    assert.equal(errorOf(add(task.display_id, Buffer.from('<svg></svg>--------------'))).code, 'unsupported_type');
    assert.equal(errorOf(add(task.display_id, Buffer.alloc(0))).code, 'invalid_body');
    assert.equal(errorOf(add(task.display_id, 'text')).code, 'invalid_body');
    assert.equal(errorOf(add('TS-999', PNG)).code, 'not_found');

    const big = Buffer.concat([PNG, Buffer.alloc(attachmentsRepo.MAX_BYTES, 0)]);
    assert.equal(errorOf(add(task.display_id, big)).code, 'too_large');
    // ちょうど上限は通る
    const exact = Buffer.concat([PNG, Buffer.alloc(attachmentsRepo.MAX_BYTES - PNG.length, 0)]);
    assert.equal(exact.length, attachmentsRepo.MAX_BYTES);
    attachmentsRepo.addAttachment(f.db, f.attachmentsDir, task.display_id, { buffer: exact, filename: 'exact.png' });

    assert.equal(attachmentsRepo.listAttachments(f.db, task.display_id).attachments.length, 1);
    assert.equal(fs.readdirSync(path.join(f.attachmentsDir, String(task.id))).length, 1, 'rejected uploads leave no file');
  } finally {
    cleanup(f);
  }
});

test('addAttachment rejects logically deleted tasks', () => {
  const f = createTestDb();
  try {
    const task = tasksRepo.create(f.db, { workspace: 'test', title: 't', status: 'todo' });
    tasksRepo.softDelete(f.db, task.display_id);
    const e = errorOf(() => attachmentsRepo.addAttachment(f.db, f.attachmentsDir, task.display_id, { buffer: PNG, filename: 'a.png' }));
    assert.equal(e.code, 'not_found');
  } finally {
    cleanup(f);
  }
});

test('cleanOriginalName strips paths and control characters, trims length, falls back to a default', () => {
  assert.equal(attachmentsRepo.cleanOriginalName('../../etc/passwd'), 'passwd');
  assert.equal(attachmentsRepo.cleanOriginalName('a\u0000b\nc.png'), 'abc.png');
  assert.equal(attachmentsRepo.cleanOriginalName(''), 'image');
  assert.equal(attachmentsRepo.cleanOriginalName(null), 'image');
  assert.equal([...attachmentsRepo.cleanOriginalName('あ'.repeat(500))].length, 200);
});

test('listAttachments returns attachments in upload order and unknown tasks are not_found', () => {
  const f = createTestDb();
  try {
    const task = tasksRepo.create(f.db, { workspace: 'test', title: 't', status: 'todo' });
    for (const [buffer, filename] of [[PNG, 'first.png'], [JPEG, 'second.jpg'], [GIF, 'third.gif'], [WEBP, 'fourth.webp']]) {
      attachmentsRepo.addAttachment(f.db, f.attachmentsDir, task.display_id, { buffer, filename });
    }
    const { taskId, attachments } = attachmentsRepo.listAttachments(f.db, task.display_id);
    assert.equal(taskId, task.display_id);
    assert.deepEqual(attachments.map(a => a.name), ['first.png', 'second.jpg', 'third.gif', 'fourth.webp']);
    assert.deepEqual(attachments.map(a => a.mime), ['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
    assert.equal(errorOf(() => attachmentsRepo.listAttachments(f.db, 'TS-999')).code, 'not_found');
  } finally {
    cleanup(f);
  }
});

test('deleteAttachment removes the row and the file, tolerates a missing file, and reports unknown ids', () => {
  const f = createTestDb();
  try {
    const task = tasksRepo.create(f.db, { workspace: 'test', title: 't', status: 'todo' });
    const a = attachmentsRepo.addAttachment(f.db, f.attachmentsDir, task.display_id, { buffer: PNG, filename: 'a.png' }).attachment;
    const b = attachmentsRepo.addAttachment(f.db, f.attachmentsDir, task.display_id, { buffer: JPEG, filename: 'b.jpg' }).attachment;

    const aFile = path.join(f.attachmentsDir, String(task.id), a.url.split('/').pop());
    assert.deepEqual(attachmentsRepo.deleteAttachment(f.db, f.attachmentsDir, a.id), { taskId: task.display_id, attachmentCount: 1 });
    assert.ok(!fs.existsSync(aFile));

    // ファイルが先に消えていてもDBの行は消せる
    fs.unlinkSync(path.join(f.attachmentsDir, String(task.id), b.url.split('/').pop()));
    assert.deepEqual(attachmentsRepo.deleteAttachment(f.db, f.attachmentsDir, b.id), { taskId: task.display_id, attachmentCount: 0 });

    assert.equal(errorOf(() => attachmentsRepo.deleteAttachment(f.db, f.attachmentsDir, 9999)).code, 'attachment_not_found');
  } finally {
    cleanup(f);
  }
});

test('resolveImage only resolves registered attachments (no path traversal, no other task)', () => {
  const f = createTestDb();
  try {
    const t1 = tasksRepo.create(f.db, { workspace: 'test', title: 't1', status: 'todo' });
    const t2 = tasksRepo.create(f.db, { workspace: 'test', title: 't2', status: 'todo' });
    const a = attachmentsRepo.addAttachment(f.db, f.attachmentsDir, t1.display_id, { buffer: PNG, filename: 'a.png' }).attachment;
    const stored = a.url.split('/').pop();

    const ok = attachmentsRepo.resolveImage(f.db, f.attachmentsDir, t1.id, stored);
    assert.equal(ok.mime, 'image/png');
    assert.equal(ok.filePath, path.join(f.attachmentsDir, String(t1.id), stored));

    assert.equal(attachmentsRepo.resolveImage(f.db, f.attachmentsDir, t2.id, stored), null, 'other task id');
    assert.equal(attachmentsRepo.resolveImage(f.db, f.attachmentsDir, t1.id, '../backlog.sqlite3'), null);
    assert.equal(attachmentsRepo.resolveImage(f.db, f.attachmentsDir, t1.id, 'missing.png'), null);
    assert.equal(attachmentsRepo.resolveImage(f.db, f.attachmentsDir, '1/../../x', stored), null);
    assert.equal(attachmentsRepo.resolveImage(f.db, f.attachmentsDir, t1.id, undefined), null);
  } finally {
    cleanup(f);
  }
});

test('board items carry attachmentCount only, and the detail carries the attachment list', () => {
  const f = createTestDb();
  try {
    const parent = tasksRepo.create(f.db, { workspace: 'test', title: 'epic', status: 'todo' });
    const child = tasksRepo.create(f.db, { workspace: 'test', title: 'child', status: 'todo', parentDisplayId: parent.display_id });
    const plain = tasksRepo.create(f.db, { workspace: 'test', title: 'plain', status: 'todo' });
    attachmentsRepo.addAttachment(f.db, f.attachmentsDir, child.display_id, { buffer: PNG, filename: 'a.png' });
    attachmentsRepo.addAttachment(f.db, f.attachmentsDir, child.display_id, { buffer: JPEG, filename: 'b.jpg' });

    const items = buildBoardFromDb(f.db, CONFIG, 'test').columns.find(c => c.id === 'todo').items;
    const epicItem = items.find(i => i.id === parent.display_id);
    const plainItem = items.find(i => i.id === plain.display_id);
    assert.ok(epicItem && plainItem, 'items are found in the board');
    assert.equal(epicItem.attachmentCount, 0, 'epic counts only its own attachments');
    assert.equal(epicItem.children[0].attachmentCount, 2);
    assert.equal(plainItem.attachmentCount, 0);
    assert.equal('attachments' in epicItem.children[0], false, 'board does not carry the list');

    const detail = buildTaskDetail(f.db, CONFIG, child.display_id);
    assert.equal(detail.attachmentCount, 2);
    assert.deepEqual(detail.attachments.map(a => a.name), ['a.png', 'b.jpg']);
    const parentDetail = buildTaskDetail(f.db, CONFIG, parent.display_id);
    assert.deepEqual(parentDetail.attachments, []);
    assert.equal(parentDetail.children[0].attachmentCount, 2);
  } finally {
    cleanup(f);
  }
});

test('attachments follow the task when it moves to another workspace (keyed by internal id)', () => {
  const f = createTestDb();
  try {
    const task = tasksRepo.create(f.db, { workspace: 'test', title: 't', status: 'todo' });
    const a = attachmentsRepo.addAttachment(f.db, f.attachmentsDir, task.display_id, { buffer: PNG, filename: 'a.png' }).attachment;

    const moved = tasksRepo.moveWorkspace(f.db, task.display_id, 'other', CONFIG.projects);
    assert.notEqual(moved.newId, task.display_id, 'display id is renumbered');

    const list = attachmentsRepo.listAttachments(f.db, moved.newId).attachments;
    assert.equal(list.length, 1);
    assert.equal(list[0].url, a.url, 'url is unchanged because it uses the internal id');
    assert.ok(attachmentsRepo.resolveImage(f.db, f.attachmentsDir, task.id, a.url.split('/').pop()));
  } finally {
    cleanup(f);
  }
});
