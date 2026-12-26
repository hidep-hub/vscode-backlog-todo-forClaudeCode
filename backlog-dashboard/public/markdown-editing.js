(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.markdownEditing = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  // 説明欄のMarkdown入力補助(BT-536): スマートインデント・箇条書きの自動継続・Tabでの段下げ。
  // enterEdit/tabEdit は本文と選択位置から「どこを何に置き換えるか」を返すだけの純粋関数。
  // 動くのはEnter/Tabを押した時だけで、文字入力(inputイベント)には何も足さない(入力を重くしないため)。

  // 字下げ / 記号 / 記号後の空白 / チェックボックス
  const LIST_RE = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(\[[ xX]\](?:[ \t]+|$))?/;
  const RULE_RE = /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/; // 区切り線(- - - など)はリストではない
  const FENCE_RE = /^[ \t]*(`{3,}(?=[^`]*$)|~{3,})/;

  function parseListLine(line) {
    if (RULE_RE.test(line)) return null;
    const m = LIST_RE.exec(line);
    if (!m) return null;
    const [prefix, indent, marker, space, checkbox] = m;
    const ordered = /\d/.test(marker);
    return { prefix, indent, marker, space, checkbox: checkbox || '', ordered };
  }

  // 各行がコードブロックの中(フェンス行を含む)かを返す。閉じているブロックだけを対象にする
  // (閉じ忘れや書きかけの ``` より下で、リストの入力補助が全部止まらないようにするため)
  function fencedLines(lines) {
    const fenced = lines.map(() => false);
    for (let i = 0; i < lines.length; i++) {
      const open = FENCE_RE.exec(lines[i]);
      if (!open) continue;
      const mark = open[1];
      for (let j = i + 1; j < lines.length; j++) {
        const close = lines[j].trim();
        if (close.length >= mark.length && close === mark[0].repeat(close.length)) {
          fenced.fill(true, i, j + 1);
          i = j;
          break;
        }
      }
    }
    return fenced;
  }

  const lineStartOf = (value, pos) => (pos <= 0 ? 0 : value.lastIndexOf('\n', pos - 1) + 1);
  const lineEndOf = (value, pos) => {
    const i = value.indexOf('\n', pos);
    return i < 0 ? value.length : i;
  };
  const nextNumber = (marker) => `${parseInt(marker, 10) + 1}${marker.slice(-1)}`;

  // index の行より上で、同じリストの中から条件に合う項目を探す。字下げのない地の文まで来たらリストの外
  function findAbove(lines, index, match) {
    for (let i = index - 1; i >= 0; i--) {
      const item = parseListLine(lines[i]);
      if (item) {
        const found = match(item);
        if (found !== undefined) return found;
      } else if (lines[i].trim() && !/^[ \t]/.test(lines[i])) {
        break;
      }
    }
    return null;
  }

  const parentOf = (lines, index, width) =>
    findAbove(lines, index, (item) => (item.indent.length < width ? item : undefined));
  // 同じ深さの直前の項目(親より上へは遡らない)
  const siblingOf = (lines, index, width) => {
    const found = findAbove(lines, index, (item) => (item.indent.length <= width ? item : undefined));
    return found && found.indent.length === width ? found : null;
  };

  /** Enterを押した時の編集。ブラウザ標準の改行に任せる場合は null。 */
  function enterEdit(value, selStart, selEnd) {
    if (selStart !== selEnd) return null;
    const start = lineStartOf(value, selStart);
    const end = lineEndOf(value, selStart);
    const line = value.slice(start, end);
    const column = selStart - start;
    const indent = /^[ \t]*/.exec(line)[0];
    const item = parseListLine(line);
    if (!item && (!indent || column < indent.length)) return null;

    const lines = value.slice(0, end).split('\n');
    const index = lines.length - 1;
    const insert = (text) => ({ start: selStart, end: selStart, text, selStart: selStart + text.length, selEnd: selStart + text.length });

    if (!item || fencedLines(value.split('\n'))[index]) return indent && column >= indent.length ? insert(`\n${indent}`) : null;
    if (column < item.prefix.length) return null;

    if (!line.slice(item.prefix.length).trim()) {
      // 中身が空の項目: 1段浅くする(親の記号に合わせる)。最も浅ければ記号を消してリストを抜ける
      let text = '';
      if (item.indent) {
        const parent = parentOf(lines, index, item.indent.length);
        const base = parent || { ...item, indent: '' };
        const marker = parent && parent.ordered ? nextNumber(parent.marker) : base.marker;
        text = `${base.indent}${marker}${base.space}${base.checkbox ? '[ ] ' : ''}`;
      }
      return { start, end, text, selStart: start + text.length, selEnd: start + text.length };
    }

    const marker = item.ordered ? nextNumber(item.marker) : item.marker;
    return insert(`\n${item.indent}${marker}${item.space}${item.checkbox ? '[ ] ' : ''}`);
  }

  /** Tab / Shift+Tab を押した時の編集。リスト行を含まなければ null(フォーカス移動に任せる)。 */
  function tabEdit(value, selStart, selEnd, outdent) {
    const start = lineStartOf(value, selStart);
    // 行頭で終わる複数行の選択は、その行を含めない
    const last = selEnd > selStart && value[selEnd - 1] === '\n' ? selEnd - 1 : selEnd;
    const end = lineEndOf(value, last);
    const lines = value.slice(0, end).split('\n');
    const first = value.slice(0, start).split('\n').length - 1;
    const fenced = fencedLines(value.split('\n'));

    let target = -1;
    for (let i = first; i < lines.length && target < 0; i++) {
      if (!fenced[i] && parseListLine(lines[i])) target = i;
    }
    if (target < 0) return null;

    // 段の幅は先頭の項目で決めて、選択中の行は同じ幅だけずらす(相対的な深さを保つ)
    const head = parseListLine(lines[target]);
    const width = head.indent.length;
    let delta;
    if (outdent) {
      const parent = parentOf(lines, target, width);
      delta = (parent ? parent.indent.length : 0) - width;
    } else {
      // 直前の兄弟があれば、その本文の開始桁にそろえる(Markdownで入れ子と解釈される幅)
      const sibling = siblingOf(lines, target, width);
      const base = sibling || head;
      delta = base.marker.length + base.space.length;
    }

    let oldOffset = start;
    let newOffset = start;
    let nextStart = selStart;
    let nextEnd = selEnd;
    for (let i = first; i < lines.length; i++) {
      const line = lines[i];
      let next = line;
      if (delta && line.trim()) {
        const indent = /^[ \t]*/.exec(line)[0];
        const newIndent = delta > 0 ? indent + ' '.repeat(delta) : indent.slice(0, Math.max(0, indent.length + delta));
        next = newIndent + line.slice(indent.length);
        const item = !fenced[i] && parseListLine(line);
        if (item && item.ordered && newIndent !== indent) {
          // 移った先の並びに番号を合わせる(入れ子の番号リストは1始まりでないと認識されない)
          const sibling = siblingOf(lines, i, newIndent.length);
          const marker = sibling && sibling.ordered ? nextNumber(sibling.marker) : `1${item.marker.slice(-1)}`;
          next = newIndent + marker + line.slice(indent.length + item.marker.length);
        }
      }
      const move = (pos) => {
        if (pos < oldOffset || pos > oldOffset + line.length) return null;
        const column = pos - oldOffset;
        if (column === 0 && selStart !== selEnd) return newOffset;
        return newOffset + Math.max(0, column + next.length - line.length);
      };
      const movedStart = move(selStart);
      const movedEnd = move(selEnd);
      if (movedStart !== null) nextStart = movedStart;
      if (movedEnd !== null) nextEnd = movedEnd;
      oldOffset += line.length + 1;
      newOffset += next.length + 1;
      lines[i] = next;
    }
    // 末尾の改行の直後で終わる選択は、行が伸び縮みした分だけずらす
    if (selEnd > end) nextEnd = selEnd + (newOffset - oldOffset);

    return { start, end, text: lines.slice(first).join('\n'), selStart: nextStart, selEnd: nextEnd };
  }

  // Ctrl+Zで戻せるように execCommand で置き換える(value への代入は取り消し履歴が消える)
  function applyEdit(textarea, edit) {
    if (textarea.value.slice(edit.start, edit.end) !== edit.text) {
      textarea.setSelectionRange(edit.start, edit.end);
      const done = edit.text
        ? document.execCommand('insertText', false, edit.text)
        : document.execCommand('delete');
      if (!done) {
        textarea.setRangeText(edit.text, edit.start, edit.end);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
    textarea.setSelectionRange(edit.selStart, edit.selEnd);
  }

  function onKeyDown(e) {
    if (e.key !== 'Enter' && e.key !== 'Tab') return;
    // IMEの変換確定には反応しない
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey || e.metaKey || e.altKey || (e.key === 'Enter' && e.shiftKey)) return;
    const textarea = e.currentTarget;
    if (textarea.readOnly || textarea.disabled) return;
    const { value, selectionStart, selectionEnd } = textarea;
    const edit = e.key === 'Enter'
      ? enterEdit(value, selectionStart, selectionEnd)
      : tabEdit(value, selectionStart, selectionEnd, e.shiftKey);
    if (!edit) return;
    e.preventDefault();
    applyEdit(textarea, edit);
  }

  function wire(textarea) {
    textarea.addEventListener('keydown', onKeyDown);
  }

  return { enterEdit, tabEdit, wire };
});
