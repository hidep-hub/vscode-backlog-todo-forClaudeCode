(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.settingsIntegrationLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // BT-495: 設定画面の連携(GitHub/Redmine/GitLab)を折りたたんでも、設定済みかどうかが
  // 見出しで分かるようにするための純粋ロジック。DOM操作はapp.js側に置く。

  /**
   * 連携の設定状態を返す。
   * - configured: URLとトークンの両方がある
   * - partial: どちらか片方だけ(保存しても連携は動かない)
   * - none: どちらも無い
   * - unavailable: このワークスペースは連携の対象外(prefix無し)
   */
  function describeIntegrationState({ available = true, url = '', hasToken = false } = {}) {
    if (!available) return { state: 'unavailable', label: '対象外' };
    const hasUrl = String(url == null ? '' : url).trim() !== '';
    if (hasUrl && hasToken) return { state: 'configured', label: '設定済み' };
    if (hasUrl || hasToken) return { state: 'partial', label: '一部のみ' };
    return { state: 'none', label: '未設定' };
  }

  return { describeIntegrationState };
});
