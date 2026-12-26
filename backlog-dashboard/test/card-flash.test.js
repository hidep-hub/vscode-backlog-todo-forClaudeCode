const test = require('node:test');
const assert = require('node:assert');
const { createCardFlash, FLASH_CLASS, FLASH_MS, WAIT_MS } = require('../public/card-flash');

function fakeEl({ inModal = false, closedModal = false } = {}) {
  const classes = new Set();
  return {
    classes,
    scrolled: 0,
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) },
    closest(selector) {
      if (selector === '.modal-overlay:not(.modal-visible)') return closedModal ? {} : null;
      return inModal ? {} : null;
    },
    scrollIntoView() { this.scrolled += 1; },
  };
}

function setup(parents = {}) {
  const dom = new Map(); // taskId -> elements
  const timers = [];
  const frames = [];
  const doc = {
    querySelectorAll(selector) {
      const [, id, kinds] = selector.match(/data-task-id="([^"]+)"\]:is\((.*)\)/);
      const els = dom.get(id) || [];
      return kinds === '.card' ? els.filter((el) => !el.isRow) : els;
    },
  };
  const flash = createCardFlash({
    doc,
    parentOf: (id) => parents[id] || null,
    nextFrame: (fn) => frames.push(fn),
    setTimer: (fn, ms) => timers.push({ fn, ms }),
  });
  const render = () => frames.splice(0).forEach((fn) => fn());
  const elapse = (ms) => timers.filter((t) => t.ms === ms).splice(0).forEach((t) => t.fn());
  return { dom, flash, render, elapse };
}

test('a card that appears after start is flashed and scrolled once, even after re-render', () => {
  const { dom, flash, render } = setup();
  flash.start(['BT-1']);
  render(); // not on screen yet
  const card = fakeEl();
  dom.set('BT-1', [card]);
  flash.schedule();
  render();
  assert.ok(card.classes.has(FLASH_CLASS));
  const rebuilt = fakeEl();
  dom.set('BT-1', [rebuilt]);
  flash.schedule();
  render();
  assert.ok(rebuilt.classes.has(FLASH_CLASS));
  assert.strictEqual(card.scrolled + rebuilt.scrolled, 1);
});

test('the flash ends after FLASH_MS', () => {
  const { dom, flash, render, elapse } = setup();
  const card = fakeEl();
  dom.set('BT-1', [card]);
  flash.start(['BT-1']);
  render();
  elapse(FLASH_MS);
  assert.ok(!card.classes.has(FLASH_CLASS));
  assert.ok(!flash.has('BT-1'));
});

test('a task that never appears is given up after WAIT_MS', () => {
  const { flash, elapse } = setup();
  flash.start(['BT-1']);
  elapse(WAIT_MS);
  assert.ok(!flash.has('BT-1'));
});

test('the parent card is flashed when the child is not on screen', () => {
  const { dom, flash, render } = setup({ 'BT-2': 'BT-1' });
  const epic = fakeEl();
  dom.set('BT-1', [epic]);
  flash.start(['BT-2']);
  render();
  assert.ok(epic.classes.has(FLASH_CLASS));
});

test('cards left in a closed modal are ignored and the open modal is scrolled', () => {
  const { dom, flash, render } = setup();
  const stale = fakeEl({ inModal: true, closedModal: true });
  const board = fakeEl();
  const mini = fakeEl({ inModal: true });
  dom.set('BT-1', [stale, board, mini]);
  flash.start(['BT-1']);
  render();
  assert.ok(!stale.classes.has(FLASH_CLASS));
  assert.ok(board.classes.has(FLASH_CLASS));
  assert.strictEqual(mini.scrolled, 1);
  assert.strictEqual(board.scrolled, 0);
});
