// BT-543: 取り込み一覧の並べ替え・絞り込み(DOMに触れない部分)。
// 行の値は {id:number, title, state, labels:[], updated:'YYYY-MM-DD', ...} の形で受け取る。
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.importListLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const FILTER_TYPES = {
    id: 'text', title: 'text', taskid: 'text',
    labels: 'set', state: 'set', imported: 'set', backlog: 'set', assignee: 'set', version: 'set',
    updated: 'date', due: 'date',
  };
  const BACKLOG_ORDER = ['TODO', 'READY', 'DO', 'DONE'];

  // ISO日時を、このブラウザの日付(YYYY-MM-DD)にする。値が無い・不正なら空文字
  function toLocalDate(value) {
    const d = value ? new Date(value) : null;
    if (!d || Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  // 複数の値を持つ列(ラベルなど)は配列、それ以外は1件の配列にする。空は['']
  function toList(value) {
    const list = (Array.isArray(value) ? value : [value]).map((v) => (v === null || v === undefined ? '' : String(v)));
    return list.length ? list : [''];
  }

  function isActive(filter) {
    if (!filter) return false;
    return !!((filter.text || '').trim() || (filter.values && filter.values.length) || filter.days || filter.from || filter.to);
  }

  function matchesColumn(value, filter, type, today) {
    if (!isActive(filter)) return true;
    if (type === 'text') {
      const needle = filter.text.trim().toLowerCase().replace(/^#/, '');
      return toList(value).some((v) => v.toLowerCase().includes(needle));
    }
    if (type === 'set') return toList(value).some((v) => filter.values.includes(v));
    const date = String(value || '');
    if (!date) return false;
    if (filter.days) {
      const since = new Date(`${today}T00:00:00`);
      since.setDate(since.getDate() - (filter.days - 1)); // 今日を含む直近N日
      return date >= toLocalDate(since);
    }
    return (!filter.from || date >= filter.from) && (!filter.to || date <= filter.to);
  }

  // 列どうしはAND、同じ列で複数選んだ値はOR
  function matches(values, filters, today = toLocalDate(new Date())) {
    return Object.entries(filters || {}).every(([key, filter]) => matchesColumn(values[key], filter, FILTER_TYPES[key] || 'text', today));
  }

  function sortValue(values, key) {
    const list = toList(values[key]).filter((v) => v !== '');
    if (!list.length) return null;
    if (key === 'id') return Number(list[0]);
    if (key === 'backlog') return Math.min(...list.map((v) => BACKLOG_ORDER.indexOf(v)));
    return [...list].sort((a, b) => a.localeCompare(b, 'ja', { numeric: true })).join('\n');
  }

  // groups: [{issue, children:[issue]}]。親子のどれかが条件に合えば、親子をまとめて残す。
  // 並べ替えは親の値で行い、値が無い行は昇順・降順のどちらでも末尾にする。同じ値は元の順
  function applyView(groups, { filters = {}, sort = null } = {}, valuesOf, today) {
    const kept = groups.filter((g) => [g.issue, ...(g.children || [])].some((i) => matches(valuesOf(i), filters, today)));
    if (!sort) return kept;
    const sign = sort.dir === 'desc' ? -1 : 1;
    return kept
      .map((group, index) => ({ group, index, value: sortValue(valuesOf(group.issue), sort.key) }))
      .sort((a, b) => {
        if (a.value === null || b.value === null) {
          if (a.value === b.value) return a.index - b.index;
          return a.value === null ? 1 : -1;
        }
        const diff = typeof a.value === 'number'
          ? a.value - b.value
          : a.value.localeCompare(b.value, 'ja', { numeric: true });
        return diff ? diff * sign : a.index - b.index;
      })
      .map((entry) => entry.group);
  }

  // 見出しクリックのたびに 昇順 → 降順 → 元の順
  function nextSort(sort, key) {
    if (!sort || sort.key !== key) return { key, dir: 'asc' };
    return sort.dir === 'asc' ? { key, dir: 'desc' } : null;
  }

  // 複数選択フィルタの候補。選択中の値は、一覧から消えても解除できるように残す
  function setOptions(valuesList, key, selected = []) {
    const counts = new Map(selected.map((v) => [v, 0]));
    for (const values of valuesList) {
      for (const v of new Set(toList(values[key]))) counts.set(v, (counts.get(v) || 0) + 1);
    }
    return [...counts.entries()]
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => {
        if (!a.value || !b.value) return a.value ? -1 : b.value ? 1 : 0;
        if (key === 'backlog') return BACKLOG_ORDER.indexOf(a.value) - BACKLOG_ORDER.indexOf(b.value);
        return a.value.localeCompare(b.value, 'ja', { numeric: true });
      });
  }

  return { FILTER_TYPES, toLocalDate, isActive, matches, applyView, nextSort, setOptions };
});
