(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.attachmentLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  // タスクの画像添付(BT-514)の純粋ロジック。DOM操作・通信はattachments.js側に置き、ここはnode --testで
  // 単体テストできるよう関数だけにする(comment-logic.jsと同じ構成)。

  const MAX_BYTES = 10 * 1024 * 1024; // サーバー(db/attachments-repo.js MAX_BYTES)と揃える。最終判定はサーバー
  const ALLOWED_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  const EXT_BY_TYPE = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
  const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

  // 説明欄のMarkdownで画像として描画してよいURL。サーバーが配信する添付だけを許可し、
  // 外部URLの画像は従来どおり描画しない(BT-462。外部サーバーへ勝手にアクセスさせないため)。
  const ATTACHMENT_URL_RE = /^\/api\/task-image\/\d+\/[0-9a-f-]{36}\.(?:png|jpg|gif|webp)$/i;

  // AIの追記ヘッダ(BT-560)のアバター。同じサーバーが配信する固定のURLだけ
  const AVATAR_URL_RE = /^\/api\/avatar\/(?:claude-code|codex|kiro|kiro-crew|user)$/;

  function isAvatarImageUrl(url) {
    return typeof url === 'string' && AVATAR_URL_RE.test(url);
  }

  function escapeText(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /** サーバーが配信する添付画像のURLか。 */
  function isAttachmentImageUrl(url) {
    return typeof url === 'string' && ATTACHMENT_URL_RE.test(url);
  }

  /** 登録フォームで、アップロード前の画像を仮に見せるためのblob URLか(自分のページで作ったものだけ)。 */
  function isPendingImageUrl(url) {
    return typeof url === 'string' && /^blob:/i.test(url);
  }

  /** 説明欄の画像として描画してよいURLか(添付のURL、または登録フォームの仮URL)。 */
  function isRenderableImageUrl(url) {
    return isAttachmentImageUrl(url) || isPendingImageUrl(url);
  }

  function formatSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  /**
   * 貼り付けたスクリーンショットは名前が「image.png」で区別が付かないため、日時入りの名前にする。
   * ファイルとして選んだ・ドロップしたものは元の名前を残す。
   */
  function nameForFile(file, now = new Date(), index = 0) {
    const type = file && file.type;
    const ext = EXT_BY_TYPE[type] || 'png';
    const raw = file && typeof file.name === 'string' ? file.name.trim() : '';
    if (raw && !/^image\.[a-z0-9]+$/i.test(raw)) return raw;
    const jst = new Date(now.getTime() + JST_OFFSET_MS);
    const stamp = `${jst.getUTCFullYear()}${pad2(jst.getUTCMonth() + 1)}${pad2(jst.getUTCDate())}-${pad2(jst.getUTCHours())}${pad2(jst.getUTCMinutes())}${pad2(jst.getUTCSeconds())}`;
    return `貼り付け-${stamp}${index > 0 ? `-${index + 1}` : ''}.${ext}`;
  }

  /**
   * ファイル一覧から、添付できる画像だけを選ぶ。画像以外(テキスト・SVG等)は黙って無視し、
   * 画像なのに大きすぎるものだけ理由つきで返す(利用者に知らせる対象)。
   * @returns {{accepted: Array, tooLarge: Array}}
   */
  function pickImageFiles(files) {
    const accepted = [];
    const tooLarge = [];
    for (const file of Array.from(files || [])) {
      if (!file || !ALLOWED_TYPES.includes(file.type)) continue;
      if (file.size > MAX_BYTES) tooLarge.push(file);
      else accepted.push(file);
    }
    return { accepted, tooLarge };
  }

  /** 貼り付け・ドロップのDataTransferに、添付できる画像が含まれるか(画像の貼り付けか、文字の貼り付けかの判定)。 */
  function hasImageFiles(dataTransfer) {
    if (!dataTransfer) return false;
    return Array.from(dataTransfer.files || []).some(f => f && ALLOWED_TYPES.includes(f.type));
  }

  /** 説明欄に差し込むMarkdown。名前の[]は壊れるため取り除く。 */
  function markdownFor(name, url) {
    const safe = String(name == null ? '' : name).replace(/[\[\]\r\n]/g, '').trim() || '画像';
    return `![${safe}](${url})`;
  }

  /**
   * valueのselStart〜selEndをsnippetで置き換える。画像は前後が文章とつながらないよう、
   * 行の途中に入れる時は前後に改行を足す。
   * @returns {{value: string, cursor: number}} cursorは差し込み後の次の入力位置
   */
  function insertAtCursor(value, selStart, selEnd, snippet) {
    const text = String(value == null ? '' : value);
    const start = Math.min(Math.max(Number.isInteger(selStart) ? selStart : text.length, 0), text.length);
    const end = Math.min(Math.max(Number.isInteger(selEnd) ? selEnd : start, start), text.length);
    const before = text.slice(0, start);
    const after = text.slice(end);
    const lead = before === '' || before.endsWith('\n') ? '' : '\n';
    const trail = after === '' || after.startsWith('\n') ? '' : '\n';
    const inserted = `${lead}${snippet}${trail}`;
    return { value: before + inserted + after, cursor: before.length + lead.length + snippet.length + trail.length };
  }

  /** 登録フォームの仮URLを、アップロード後の本物のURLに置き換える(mapは 仮URL → 本物のURL)。 */
  function replaceImageUrls(text, map) {
    let out = String(text == null ? '' : text);
    for (const [from, to] of Object.entries(map || {})) {
      out = out.split(`](${from})`).join(`](${to})`);
    }
    return out;
  }

  /** アップロードに失敗した仮URLの参照を、後から気付ける文言に置き換える。 */
  function replaceFailedImages(text, failedUrls) {
    let out = String(text == null ? '' : text);
    for (const url of failedUrls || []) {
      const re = new RegExp(`!\\[([^\\]]*)\\]\\(${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`, 'g');
      out = out.replace(re, (_, name) => `（画像のアップロードに失敗: ${name}）`);
    }
    return out;
  }

  /**
   * 説明欄から、指定したURLの画像(![…](url))への参照を取り除く。その画像だけで1行を占めていればその行ごと消し、
   * 文章の途中にあれば参照だけを消す。登録フォームの帯で×を押した時に使う。
   */
  function removeImageReference(text, url) {
    const escaped = String(url).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const whole = new RegExp(`^!\\[[^\\]]*\\]\\(${escaped}\\)$`);
    const inline = new RegExp(`!\\[[^\\]]*\\]\\(${escaped}\\)`, 'g');
    const out = [];
    for (const line of String(text == null ? '' : text).split('\n')) {
      if (whole.test(line.trim())) continue;
      out.push(line.replace(inline, ''));
    }
    return out.join('\n');
  }

  /** 登録フォームの仮保持画像(Map: 仮URL → {file,name})を、帯に出す一覧の形にする。idは仮URL。 */
  function pendingToAttachments(pending) {
    return Array.from(pending || [], ([url, { file, name }]) => ({ id: url, name, url, sizeBytes: file && file.size }));
  }

  /** 登録フォーム用の帯の外枠(タスクがまだ無いのでtaskIdは持たず、data-pendingで見分ける)。 */
  function buildPendingStripHtml() {
    return `<div class="attachment-strip" data-pending="1" aria-label="添付画像">${buildStripInnerHtml([])}</div>`;
  }

  /**
   * 添付のサムネイルの帯の中身(固定領域に置く)。1枚ずつ、クリックで拡大・×で削除。
   * 末尾は常に「追加」ボタン兼ドロップ先。attachmentsがnullなら取得中。
   */
  function buildStripInnerHtml(attachments) {
    const addBtn = '<button type="button" class="attachment-add-btn" title="画像を追加（説明欄にCtrl+Vで貼り付け、またはここへドロップもできるよ）"><span class="material-icon icon-image"></span><span class="attachment-add-label">画像を追加</span></button>';
    if (attachments === null) return `<span class="attachment-loading">画像を読み込み中...</span>${addBtn}`;
    const thumbs = attachments.map(a => {
      const label = `${a.name}（${formatSize(a.sizeBytes)}）`;
      return `<span class="attachment-thumb" data-attachment-id="${escapeText(a.id)}">`
        + `<img src="${escapeText(a.url)}" alt="${escapeText(a.name)}" title="${escapeText(label)}" loading="lazy" draggable="false">`
        + `<button type="button" class="attachment-delete-btn" title="この画像を削除" aria-label="この画像を削除">×</button>`
        + `</span>`;
    }).join('');
    return thumbs + addBtn;
  }

  /** 帯の外枠。taskIdで、同じタスクの帯をまとめて更新する。 */
  function buildStripHtml(taskId, attachments) {
    return `<div class="attachment-strip" data-task-id="${escapeText(taskId)}" aria-label="添付画像">${buildStripInnerHtml(attachments)}</div>`;
  }

  /**
   * 表示に使う添付一覧と、再取得が要るかを返す。
   * 帯への追加・削除はキャッシュに即反映するため、キャッシュがあればそれを正とする(保存後の再描画などで
   * 古い詳細item.attachmentsが渡されても、新しい内容を巻き戻さない)。item.attachments(詳細取得の結果)は、
   * キャッシュがまだ無い時の初期値としてだけ使う。boardの軽量itemは件数(attachmentCount)しか持たないため、
   * キャッシュの件数と合わなければ(他の画面で増減した)再取得する。
   * @returns {{attachments: Array|null, needsFetch: boolean}}
   */
  function resolveAttachments(item, cached) {
    const hasList = !!item && Array.isArray(item.attachments);
    if (Array.isArray(cached)) {
      if (hasList) return { attachments: cached, needsFetch: false };
      const n = item && Number.isInteger(item.attachmentCount) ? item.attachmentCount : null;
      return { attachments: cached, needsFetch: n !== null && n !== cached.length };
    }
    if (hasList) return { attachments: item.attachments, needsFetch: false };
    const count = item && Number.isInteger(item.attachmentCount) ? item.attachmentCount : null;
    if (count === 0) return { attachments: [], needsFetch: false };
    return { attachments: null, needsFetch: true };
  }

  return {
    MAX_BYTES, ALLOWED_TYPES,
    isAttachmentImageUrl, isPendingImageUrl, isRenderableImageUrl, isAvatarImageUrl,
    formatSize, nameForFile, pickImageFiles, hasImageFiles,
    markdownFor, insertAtCursor, replaceImageUrls, replaceFailedImages,
    removeImageReference, pendingToAttachments,
    buildStripInnerHtml, buildStripHtml, buildPendingStripHtml, resolveAttachments,
  };
});
