
// BT-514: 画像添付の純粋ロジック(public/attachment-logic.js)を検証する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const logic = require('../public/attachment-logic');

const UUID = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';
const file = (type, size = 100, name = 'a.png') => ({ type, size, name });

test('isAttachmentImageUrl accepts only the server-served attachment URL, not external or traversal URLs', () => {
  assert.equal(logic.isAttachmentImageUrl(`/api/task-image/12/${UUID}.png`), true);
  assert.equal(logic.isAttachmentImageUrl(`/api/task-image/12/${UUID}.JPG`.replace('JPG', 'jpg')), true);
  assert.equal(logic.isAttachmentImageUrl(`/api/task-image/12/${UUID}.webp`), true);
  assert.equal(logic.isAttachmentImageUrl(`https://example.com/api/task-image/12/${UUID}.png`), false);
  assert.equal(logic.isAttachmentImageUrl('https://example.com/a.png'), false);
  assert.equal(logic.isAttachmentImageUrl(`//evil.example/api/task-image/12/${UUID}.png`), false);
  assert.equal(logic.isAttachmentImageUrl(`/api/task-image/12/../${UUID}.png`), false);
  assert.equal(logic.isAttachmentImageUrl(`/api/task-image/12/${UUID}.svg`), false);
  assert.equal(logic.isAttachmentImageUrl(`/api/task-image/12/${UUID}.png?x=1`), false);
  assert.equal(logic.isAttachmentImageUrl('javascript:alert(1)'), false);
  assert.equal(logic.isAttachmentImageUrl(undefined), false);
});

test('isRenderableImageUrl also allows the add form blob URLs but nothing external', () => {
  assert.equal(logic.isRenderableImageUrl('blob:http://localhost:3333/1234-abcd'), true);
  assert.equal(logic.isRenderableImageUrl(`/api/task-image/1/${UUID}.gif`), true);
  assert.equal(logic.isRenderableImageUrl('http://localhost:3333/x.png'), false);
  assert.equal(logic.isRenderableImageUrl('data:image/png;base64,AAAA'), false);
});

test('pickImageFiles keeps png/jpeg/gif/webp, ignores everything else, and reports oversize images', () => {
  const big = file('image/png', logic.MAX_BYTES + 1, 'big.png');
  const exact = file('image/png', logic.MAX_BYTES, 'exact.png');
  const { accepted, tooLarge } = logic.pickImageFiles([
    file('image/png'), file('image/jpeg'), file('image/gif'), file('image/webp'),
    file('image/svg+xml'), file('text/plain'), file(''), big, exact, null,
  ]);
  assert.deepEqual(accepted.map(f => f.type), ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/png']);
  assert.deepEqual(tooLarge, [big]);
  assert.deepEqual(logic.pickImageFiles(null), { accepted: [], tooLarge: [] });
});

test('hasImageFiles tells an image paste/drop from a text paste', () => {
  assert.equal(logic.hasImageFiles({ files: [file('image/png')] }), true);
  assert.equal(logic.hasImageFiles({ files: [file('text/plain')] }), false);
  assert.equal(logic.hasImageFiles({ files: [] }), false);
  assert.equal(logic.hasImageFiles(null), false);
});

test('nameForFile keeps real file names but gives pasted screenshots a dated name (JST)', () => {
  const now = new Date('2026-12-20T12:34:56Z'); // JST 21:34:56
  assert.equal(logic.nameForFile({ type: 'image/png', name: '設計メモ.png' }, now), '設計メモ.png');
  assert.equal(logic.nameForFile({ type: 'image/png', name: 'image.png' }, now), '貼り付け-20261220-213456.png');
  assert.equal(logic.nameForFile({ type: 'image/jpeg', name: '' }, now), '貼り付け-20261220-213456.jpg');
  assert.equal(logic.nameForFile({ type: 'image/png', name: 'image.png' }, now, 2), '貼り付け-20261220-213456-3.png');
  // 日付をまたぐ(UTC 15:00 以降はJSTでは翌日)
  assert.equal(logic.nameForFile({ type: 'image/webp' }, new Date('2026-12-31T15:00:00Z')), '貼り付け-20270101-000000.webp');
});

test('markdownFor strips characters that would break the image syntax', () => {
  assert.equal(logic.markdownFor('スクショ.png', '/u'), '![スクショ.png](/u)');
  assert.equal(logic.markdownFor('a[1]\nb.png', '/u'), '![a1b.png](/u)');
  assert.equal(logic.markdownFor('', '/u'), '![画像](/u)');
});

test('insertAtCursor puts the image on its own line and returns the next cursor', () => {
  const snippet = '![a](/u)';
  // 空の説明欄
  assert.deepEqual(logic.insertAtCursor('', 0, 0, snippet), { value: snippet, cursor: snippet.length });
  // 行の途中: 前後に改行を足す
  const mid = logic.insertAtCursor('前の文後の文', 3, 3, snippet);
  assert.equal(mid.value, `前の文\n${snippet}\n後の文`);
  assert.equal(mid.cursor, `前の文\n${snippet}\n`.length);
  // 行頭・行末は余計な改行を足さない
  assert.equal(logic.insertAtCursor('一行目\n', 4, 4, snippet).value, `一行目\n${snippet}`);
  assert.equal(logic.insertAtCursor('\n二行目', 0, 0, snippet).value, `${snippet}\n二行目`);
  // 選択範囲は置き換える
  assert.equal(logic.insertAtCursor('abcdef', 2, 4, snippet).value, `ab\n${snippet}\nef`);
  // カーソル位置が不明/範囲外なら末尾
  assert.equal(logic.insertAtCursor('abc', undefined, undefined, snippet).value, `abc\n${snippet}`);
  assert.equal(logic.insertAtCursor('abc', 99, 99, snippet).value, `abc\n${snippet}`);
});

test('replaceImageUrls swaps pending blob URLs for uploaded ones, only inside image links', () => {
  const text = '![a](blob:x/1)\n文中の blob:x/1 はそのまま\n![b](blob:x/2)';
  assert.equal(
    logic.replaceImageUrls(text, { 'blob:x/1': '/api/task-image/1/u.png', 'blob:x/2': '/api/task-image/1/v.png' }),
    '![a](/api/task-image/1/u.png)\n文中の blob:x/1 はそのまま\n![b](/api/task-image/1/v.png)',
  );
  assert.equal(logic.replaceImageUrls('abc', {}), 'abc');
  assert.equal(logic.replaceImageUrls(null, null), '');
});

test('replaceFailedImages turns references to failed uploads into a visible note', () => {
  assert.equal(
    logic.replaceFailedImages('前\n![shot.png](blob:http://h/a.b)\n後', ['blob:http://h/a.b']),
    '前\n（画像のアップロードに失敗: shot.png）\n後',
  );
  assert.equal(logic.replaceFailedImages('![k](blob:ok)', ['blob:other']), '![k](blob:ok)');
});

test('buildStripHtml renders thumbnails with delete buttons, an add button, and escapes names', () => {
  const html = logic.buildStripHtml('BT-1', [
    { id: 3, name: '<b>x</b>.png', url: `/api/task-image/9/${UUID}.png`, sizeBytes: 2048 },
  ]);
  assert.match(html, /class="attachment-strip" data-task-id="BT-1"/);
  assert.match(html, /data-attachment-id="3"/);
  assert.match(html, /class="attachment-delete-btn"/);
  assert.match(html, /class="attachment-add-btn"/);
  assert.match(html, /2KB/);
  assert.ok(!html.includes('<b>x</b>'), 'names must be escaped');
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt;\.png/);
  // 添付が無くても追加ボタン(ドロップ先)は残る。取得中は読み込み表示
  assert.match(logic.buildStripHtml('BT-1', []), /attachment-add-btn/);
  assert.ok(!logic.buildStripHtml('BT-1', []).includes('attachment-thumb'));
  assert.match(logic.buildStripHtml('BT-1', null), /attachment-loading/);
});

test('resolveAttachments treats the cache as the truth and only seeds it from a detail item', () => {
  const list = [{ id: 1 }];
  const fresh = [{ id: 1 }, { id: 2 }];
  // キャッシュが無い時は詳細itemの一覧を使う(取得は不要)
  assert.deepEqual(logic.resolveAttachments({ attachments: list, attachmentCount: 1 }, undefined), { attachments: list, needsFetch: false });
  // キャッシュがある時は、古い詳細itemが渡されてもキャッシュを正とする(保存後の再描画で巻き戻さない)
  assert.deepEqual(logic.resolveAttachments({ attachments: [], attachmentCount: 0 }, fresh), { attachments: fresh, needsFetch: false });
  // boardの軽量item: 件数0なら取得不要、件数があって未取得なら取得
  assert.deepEqual(logic.resolveAttachments({ attachmentCount: 0 }, undefined), { attachments: [], needsFetch: false });
  assert.deepEqual(logic.resolveAttachments({ attachmentCount: 2 }, undefined), { attachments: null, needsFetch: true });
  // 軽量itemの件数がキャッシュと合う間は再取得しない。ずれたら(他の画面で増減した)再取得
  assert.deepEqual(logic.resolveAttachments({ attachmentCount: 1 }, list), { attachments: list, needsFetch: false });
  assert.deepEqual(logic.resolveAttachments({ attachmentCount: 3 }, list), { attachments: list, needsFetch: true });
  assert.deepEqual(logic.resolveAttachments({}, list), { attachments: list, needsFetch: false });
});

test('formatSize prints human friendly sizes', () => {
  assert.equal(logic.formatSize(512), '512B');
  assert.equal(logic.formatSize(2048), '2KB');
  assert.equal(logic.formatSize(5 * 1024 * 1024 + 512 * 1024), '5.5MB');
  assert.equal(logic.formatSize(-1), '');
  assert.equal(logic.formatSize(undefined), '');
});

test('removeImageReference removes the whole line for a stand-alone image, only the reference inside a sentence', () => {
  const ref = '![a.png](blob:x/1)';
  assert.equal(logic.removeImageReference(`前\n${ref}\n後`, 'blob:x/1'), '前\n後');
  assert.equal(logic.removeImageReference(ref, 'blob:x/1'), '');
  assert.equal(logic.removeImageReference(`文の途中${ref}の続き`, 'blob:x/1'), '文の途中の続き');
  // 他の画像・文中のblob URLそのものは触らない
  assert.equal(
    logic.removeImageReference('![b](blob:x/2)\n![a](blob:x/1)\nblob:x/1 はそのまま', 'blob:x/1'),
    '![b](blob:x/2)\nblob:x/1 はそのまま',
  );
  // 同じ画像を複数回貼っていても全部消す。URLに正規表現の記号が入っていても壊れない
  assert.equal(logic.removeImageReference('![a](blob:h/a.b)\nx\n![a](blob:h/a.b)', 'blob:h/a.b'), 'x');
  assert.equal(logic.removeImageReference('![a](blob:h/aXb)', 'blob:h/a.b'), '![a](blob:h/aXb)');
  assert.equal(logic.removeImageReference(null, 'blob:x/1'), '');
});

test('pendingToAttachments turns the add form pending map into strip items keyed by the blob URL', () => {
  const pending = new Map([['blob:x/1', { file: { size: 2048 }, name: 'a.png' }], ['blob:x/2', { file: { size: 10 }, name: 'b.jpg' }]]);
  assert.deepEqual(logic.pendingToAttachments(pending), [
    { id: 'blob:x/1', name: 'a.png', url: 'blob:x/1', sizeBytes: 2048 },
    { id: 'blob:x/2', name: 'b.jpg', url: 'blob:x/2', sizeBytes: 10 },
  ]);
  assert.deepEqual(logic.pendingToAttachments(undefined), []);
  const html = logic.buildStripInnerHtml(logic.pendingToAttachments(pending));
  assert.match(html, /data-attachment-id="blob:x\/1"/);
  assert.match(html, /attachment-add-btn/);
});

test('buildPendingStripHtml marks the strip as pending and has no task id', () => {
  const html = logic.buildPendingStripHtml();
  assert.match(html, /class="attachment-strip" data-pending="1"/);
  assert.ok(!html.includes('data-task-id'));
  assert.match(html, /attachment-add-btn/);
});
