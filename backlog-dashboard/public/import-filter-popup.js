// BT-543: 取り込み一覧の列見出しの漏斗アイコンで開く絞り込みの小窓。入力のたびに onChange(filter) を呼ぶ。
(function (root) {
  let pop = null;
  let openKey = null;

  function close() {
    if (pop) pop.remove();
    pop = null;
    openKey = null;
  }

  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  }

  function textFields(filter, onChange) {
    const input = el('input', { type: 'text', value: filter.text || '', placeholder: '含まれる文字', ariaLabel: '含まれる文字' });
    input.addEventListener('input', () => onChange({ text: input.value }));
    return [el('label', {}, input)];
  }

  function setFields(filter, options, onChange) {
    const selected = new Set(filter.values || []);
    return options.map(({ value, count }) => {
      const box = el('input', { type: 'checkbox', checked: selected.has(value) });
      box.addEventListener('change', () => {
        if (box.checked) selected.add(value);
        else selected.delete(value);
        onChange({ values: [...selected] });
      });
      return el('label', {}, box, el('span', { textContent: value || '（なし）' }), el('span', { className: 'import-filter-count', textContent: count }));
    });
  }

  function dateFields(key, filter, onChange) {
    const from = el('input', { type: 'date', value: filter.from || '' });
    const to = el('input', { type: 'date', value: filter.to || '' });
    const nodes = [];
    let preset = null;
    if (key === 'updated') {
      preset = el('select', { ariaLabel: '期間' },
        ...[['', '期間を指定しない'], ['7', '7日以内'], ['30', '30日以内'], ['90', '90日以内']]
          .map(([value, textContent]) => el('option', { value, textContent })));
      preset.value = filter.days ? String(filter.days) : '';
      preset.addEventListener('change', () => {
        from.value = '';
        to.value = '';
        onChange({ days: Number(preset.value) || 0 });
      });
      nodes.push(el('label', {}, preset));
    }
    for (const input of [from, to]) {
      input.addEventListener('change', () => {
        if (preset) preset.value = '';
        onChange({ from: from.value, to: to.value });
      });
    }
    nodes.push(el('label', {}, '開始', from), el('label', {}, '終了', to));
    return nodes;
  }

  function open({ anchor, host, key, type, filter, options, onChange }) {
    const rect = anchor.getBoundingClientRect();
    const sameKey = openKey === key;
    close();
    if (sameKey) return; // 同じアイコンをもう一度押したら閉じる
    openKey = key;

    const build = (current) => {
      if (type === 'set') return setFields(current, options, onChange);
      if (type === 'date') return dateFields(key, current, onChange);
      return textFields(current, onChange);
    };
    const clear = el('button', { type: 'button', className: 'import-filter-clear', textContent: 'この列の絞り込みを解除' });
    clear.addEventListener('click', () => {
      onChange(undefined);
      close();
    });
    pop = el('div', { className: 'import-filter-pop' }, ...build(filter || {}), clear);
    host.appendChild(pop);
    pop.style.left = `${Math.max(8, Math.min(rect.left - 100, window.innerWidth - pop.offsetWidth - 8))}px`;
    pop.style.top = `${Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - pop.offsetHeight - 8))}px`;
    const first = pop.querySelector('input, select');
    if (first) first.focus();
  }

  // 小窓の外を押したら閉じる(開き直しはアイコンのクリック側が処理する)
  document.addEventListener('pointerdown', (e) => {
    if (pop && !pop.contains(e.target) && !e.target.closest('.import-filter-btn')) close();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (!pop || e.key !== 'Escape') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    close();
  }, true);

  root.importFilterPopup = { open, close, isOpen: () => pop !== null };
})(window);
