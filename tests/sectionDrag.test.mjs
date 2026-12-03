/**
 * Section drag-and-drop (frontend/dragdrop.js): a section stays draggable after a drag, a document row's drag does not
 * switch its section off, and a section can be dropped on the first section (0000) as on any other.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeDocument } from './fakeDom.mjs';

globalThis.document = new FakeDocument();
globalThis.window ??= globalThis;

const { handleSectionDragStart, handleSectionDragEnd, handleSectionDrop, handleSectionDragOver, handleDragEnd } =
  await import('../public/js/frontend/dragdrop.js');
const { state } = await import('../public/js/frontend/state.js');

function table(ids) {
  const tbodys = ids.map((id) => ({
    id: `tbody-section-${id}`, draggable: true, style: {},
    classList: { add() {}, remove() {} },
  }));
  const parent = {
    children: [...tbodys],
    querySelectorAll: () => parent.children.slice(),
    insertBefore(node, ref) {
      parent.children = parent.children.filter((n) => n !== node);
      const at = ref ? parent.children.indexOf(ref) : parent.children.length;
      parent.children.splice(at, 0, node);
    },
  };
  for (const t of tbodys) t.parentNode = parent;
  Object.defineProperty(parent, 'order', { get: () => parent.children.map((t) => t.id.slice(-4)) });
  Object.defineProperty(tbodys[0].parentNode, 'nextSibling', { value: null });
  tbodys.forEach((t, i) => Object.defineProperty(t, 'nextSibling', { get: () => parent.children[parent.children.indexOf(t) + 1] ?? null }));
  return { tbodys, parent };
}
const ev = (target) => ({ target, preventDefault() {}, stopPropagation() {}, dataTransfer: {} });

test('a section is still draggable after it has been dragged once', () => {
  const { tbodys } = table(['0000', '0001']);
  const [a] = tbodys;
  handleSectionDragStart.call(a, ev(a));
  handleSectionDragEnd.call(a, ev(a));
  assert.equal(a.draggable, true);
});

test('a document row\'s dragend bubbling to its section leaves the section draggable and mid-drag state alone', () => {
  const { tbodys } = table(['0000', '0001']);
  const [a, b] = tbodys;
  handleSectionDragStart.call(b, ev(b));
  handleSectionDragEnd.call(a, ev({ some: 'row' }));
  assert.equal(a.draggable, true);
  assert.equal(state.draggedSection, b, 'the section being dragged is unchanged by a row event');
  handleSectionDragEnd.call(b, ev(b));
});

test('a section can be dropped on the first section, 0000', () => {
  const { tbodys, parent } = table(['0000', '0001', '0002']);
  const [first, , third] = tbodys;
  state.draggedSection = third;
  handleSectionDragOver.call(first, ev(first));
  handleSectionDrop.call(first, ev(first));
  assert.deepEqual(parent.order, ['0002', '0000', '0001']);
  state.draggedSection = null;
  handleDragEnd.call({ style: {} });
});
