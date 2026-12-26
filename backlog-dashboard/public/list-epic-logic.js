(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.listEpicLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const STORAGE_KEY = 'collapsedListEpics';

  // BT-534: リスト表示のEPIC枠には、完了していない子だけを並べる
  function openChildren(children) {
    return (Array.isArray(children) ? children : []).filter((child) => child.statusCode !== 'done');
  }

  // BT-522: 畳んだEPICのIDをブラウザに記憶する(既定は開いた状態)
  function loadCollapsed(storage) {
    try {
      const saved = JSON.parse(storage.getItem(STORAGE_KEY) || '[]');
      return new Set(Array.isArray(saved) ? saved : []);
    } catch {
      return new Set();
    }
  }

  function toggleCollapsed(storage, collapsed, epicId) {
    if (!collapsed.delete(epicId)) collapsed.add(epicId);
    try { storage.setItem(STORAGE_KEY, JSON.stringify([...collapsed])); } catch { /* 保存できなくても表示は切り替える */ }
  }

  return { openChildren, loadCollapsed, toggleCollapsed };
});
