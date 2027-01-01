(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.avatarLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  // BT-548: AI・ユーザーのアバター定義はここだけに持つ(実行中ストリップ・コメント・履歴・ホームで共通)。
  // 差し替え画像はサーバーのoverview(avatars)で受け取り、初期画像より優先する。

  const DEFAULTS = {
    'claude-code': { label: 'Claude Code', icon: 'claude-icon.png' },
    codex: { label: 'Codex', icon: 'codex-icon.svg' },
    kiro: { label: 'Kiro', icon: 'kiro-run-icon.png' },
    'kiro-crew': { label: 'Kiro Crew', icon: 'kiro-crew-icon.png' },
    user: { label: 'User', icon: 'icons/person.svg' },
  };
  const AGENT_IDS = Object.keys(DEFAULTS);
  let custom = {};

  /** 差し替え画像の一覧({agent: url})を反映する。変化があればtrue。 */
  function setCustomAvatars(map) {
    const next = {};
    for (const id of AGENT_IDS) if (map && typeof map[id] === 'string') next[id] = map[id];
    const changed = JSON.stringify(next) !== JSON.stringify(custom);
    custom = next;
    return changed;
  }

  /** 表示情報。未登録のアクターはユーザーの画像(差し替え済みならそれ)にする。 */
  function agentMeta(agentId) {
    const known = Object.prototype.hasOwnProperty.call(DEFAULTS, agentId);
    const key = known ? agentId : 'user';
    const label = known ? DEFAULTS[agentId].label : (agentId || DEFAULTS.user.label);
    return { label, icon: custom[key] || DEFAULTS[key].icon, custom: Boolean(custom[key]) };
  }

  // --- 画像の位置・拡大の計算(正方形の枠stageに、幅w・高さhの画像を置く) ---
  const MAX_ZOOM = 4;

  /** zoom=1は枠いっぱい(cover)。最小は画像全体が収まる倍率(contain)。 */
  function minZoom(w, h) {
    return Math.min(w, h) / Math.max(w, h);
  }

  /** 枠内の描画位置。dx/dyは中央からのずれ(枠のpx)で、はみ出し(または余白)の範囲に収める。 */
  function computePlacement({ w, h, stage, zoom, dx = 0, dy = 0 }) {
    const z = Math.min(MAX_ZOOM, Math.max(minZoom(w, h), zoom));
    const scale = (stage / Math.min(w, h)) * z;
    const width = w * scale;
    const height = h * scale;
    const clamp = (v, size) => {
      const limit = Math.abs(size - stage) / 2;
      return Math.min(limit, Math.max(-limit, v)) || 0;
    };
    const cx = clamp(dx, width);
    const cy = clamp(dy, height);
    return { zoom: z, dx: cx, dy: cy, width, height, x: (stage - width) / 2 + cx, y: (stage - height) / 2 + cy };
  }

  // --- BT-549: カードに出す担当 ---
  /** 作成者。AIが起票した記録('claude')はClaude Codeにする。 */
  function creatorAgent(item) {
    const origin = item && item.origin;
    return origin === 'claude' ? 'claude-code' : (origin || 'user');
  }

  /** 担当=最後に実行した人(EPICは子を含めて一番新しいもの)。一度も実行していなければ作成者。 */
  function cardAgent(item) {
    let latest = null;
    for (const t of [item, ...(item.children || [])]) {
      if (t.lastAgentId && (!latest || String(t.lastRunAt) > String(latest.lastRunAt))) latest = t;
    }
    return latest ? latest.lastAgentId : creatorAgent(item);
  }

  /** カードの背景・リストに出すアバター。出さない場合はnull。 */
  function cardAvatarAgent(item, { show = true, hideOwn = false } = {}) {
    if (!show || item.statusCode === 'done') return null;
    const agent = cardAgent(item);
    return hideOwn && agent === 'user' && creatorAgent(item) === 'user' ? null : agent;
  }

  /** 実行中の表示に使う{since, agentId}。EPICは自身か子の実行中。 */
  function runningInfo(item) {
    const t = [item, ...(item.children || [])].find(x => x.running && x.runningSince);
    return t ? { since: t.runningSince, agentId: t.agentId || 'user' } : null;
  }

  /** 表示形式ごとの表示設定。BT-563より前の全体オン・オフ(cardAvatar)は3形式へ引き継ぐ。 */
  function cardAvatarOptions(settings) {
    const views = settings.cardAvatarViews || {};
    const fallback = settings.cardAvatar !== false;
    const pick = (key) => (typeof views[key] === 'boolean' ? views[key] : fallback);
    return { card: pick('card'), mini: pick('mini'), list: pick('list'), hideOwn: settings.cardAvatarHideOwn === true };
  }

  return { cardAvatarOptions, AGENT_IDS, MAX_ZOOM, setCustomAvatars, agentMeta, minZoom, computePlacement, creatorAgent, cardAgent, cardAvatarAgent, runningInfo };
});
