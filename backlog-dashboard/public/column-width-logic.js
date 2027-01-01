(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.columnWidthLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /**
   * BT-565: ボードの列幅は、列ID → flex-growの比率で持つ(画面幅が変わっても崩れないようにpxでは持たない)。
   * 既定値は100。1未満にならないようにするのは、flex-growの合計が1未満だと行を埋めきらないため。
   */
  const DEFAULT_WEIGHT = 100;

  function parseWeights(raw) {
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return Object.fromEntries(Object.entries(parsed).filter(([, v]) => Number.isFinite(v) && v >= 1));
    } catch {
      return {};
    }
  }

  // 境界をdx動かした時の左右の幅。合計は変えず、どちらも最小幅を割らない。
  // 2列合わせて最小幅の合計に満たない場合は動かさない。
  function resizePair(left, right, dx, minLeft, minRight) {
    const total = left + right;
    if (total < minLeft + minRight) return { left, right };
    const next = Math.min(Math.max(left + dx, minLeft), total - minRight);
    return { left: next, right: total - next };
  }

  /**
   * ドラッグ後の実幅(px)から、保存する比率を作る。
   * columns は表示中の列 [{id, width, compact}]、draggedIds は境界の左右2列のID。
   * 完了列(compact)は幅の上限を持つため、自分が動かされた(または以前に動かされた)時だけ比率を持つ。
   * 持たない間は既定値(=他の列の平均)のままになり、他の列を動かしても完了列の幅は変わらない。
   */
  function weightsFromWidths(columns, saved, draggedIds) {
    const custom = columns.filter(c => !c.compact || draggedIds.includes(c.id) || saved[c.id] !== undefined);
    const mean = custom.reduce((sum, c) => sum + c.width, 0) / custom.length;
    if (!(mean > 0)) return { ...saved };
    const next = { ...saved };
    for (const c of custom) next[c.id] = Math.max(1, Math.round((c.width / mean) * DEFAULT_WEIGHT * 10) / 10);
    return next;
  }

  return { DEFAULT_WEIGHT, parseWeights, resizePair, weightsFromWidths };
});
