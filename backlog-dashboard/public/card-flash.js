(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.cardFlashLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const FLASH_CLASS = 'card-flash';
  const FLASH_MS = 4000;
  const WAIT_MS = 10000; // 対象がこの時間内に画面へ出なければ諦める(絞り込み中・非表示の列など)

  /**
   * BT-532: タスクのカード(または子の行)を数秒光らせる共通部品。
   * 画面は再描画のたびに作り直されるため、「どのタスクを光らせ中か」をここで持ち、
   * 描画のあとに schedule() を呼んで付け直す。
   * parentOf(taskId) は、対象が画面に無い時に代わりに光らせる親EPICのIDを返す(無ければ null)。
   */
  function createCardFlash({ doc, parentOf = () => null, nextFrame, setTimer }) {
    const active = new Map(); // taskId -> { shown }
    let scheduled = false;

    const escapeId = (id) => String(id).replace(/["\\]/g, '\\$&');

    // 閉じているモーダルに残った古いカードは対象にしない
    function find(taskId, selector) {
      return [...doc.querySelectorAll(`[data-task-id="${escapeId(taskId)}"]:is(${selector})`)]
        .filter((el) => !el.closest('.modal-overlay:not(.modal-visible)'));
    }

    function targetsOf(taskId) {
      const own = find(taskId, '.card, .list-child');
      if (own.length > 0) return own;
      const parentId = parentOf(taskId);
      return parentId ? find(parentId, '.card') : [];
    }

    function expire(taskId, entry) {
      if (active.get(taskId) !== entry) return; // 光らせ直した場合は新しい方の期限に任せる
      active.delete(taskId);
      for (const el of targetsOf(taskId)) el.classList.remove(FLASH_CLASS);
    }

    function apply() {
      scheduled = false;
      let scrollTo = null;
      for (const [taskId, entry] of active) {
        const targets = targetsOf(taskId);
        if (targets.length === 0) continue;
        for (const el of targets) el.classList.add(FLASH_CLASS);
        if (entry.shown) continue;
        entry.shown = true;
        // モーダル(EPIC画面)が開いていれば、手前にあるそちらを見せる
        if (!scrollTo) scrollTo = targets.find((el) => el.closest('.modal-overlay')) || targets[0];
        setTimer(() => expire(taskId, entry), FLASH_MS);
      }
      if (scrollTo) scrollTo.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }

    function schedule() {
      if (scheduled || active.size === 0) return;
      scheduled = true;
      nextFrame(apply);
    }

    function start(taskIds) {
      for (const taskId of taskIds) {
        if (!taskId) continue;
        const entry = { shown: false };
        active.set(taskId, entry);
        setTimer(() => { if (!entry.shown) expire(taskId, entry); }, WAIT_MS);
      }
      schedule();
    }

    return { start, schedule, has: (taskId) => active.has(taskId) };
  }

  return { createCardFlash, FLASH_CLASS, FLASH_MS, WAIT_MS };
});
