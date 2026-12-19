(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.tileDropLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /**
   * BT-507: ドラッグ中のカードをどのカードの前後へ挿入するかを決める。
   * rects は、ドラッグ中のカードを除いた各カードの矩形({top,bottom,left,right})をDOM順に並べたもの。
   * 縦1列(isGrid=false)はカードの縦の中央より上かどうかだけで判定する(従来どおり)。
   * 正方形タイルのグリッド(isGrid=true)は、読む順(左→右、上→下)で「ポインタより後ろにある最初のカード」の前に挿入する。
   * 戻り値は { index, position } で、index は rects の添字、position は 'above'(そのカードの前) か 'below'(最後のカードの後ろ)。
   * カードが1枚も無ければ null を返す。
   */
  function pickDropTarget(rects, x, y, isGrid) {
    if (!rects || rects.length === 0) return null;
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (isGrid) {
        if (y < r.top) return { index: i, position: 'above' };
        if (y <= r.bottom && x < (r.left + r.right) / 2) return { index: i, position: 'above' };
      } else if (y < r.top + (r.bottom - r.top) / 2) {
        return { index: i, position: 'above' };
      }
    }
    return { index: rects.length - 1, position: 'below' };
  }

  return { pickDropTarget };
});
