const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const filters = require('../../src/taces/presentation/static/js/table-filters.js');

const columns = [
  { key: 'role', value: row => row.role },
  { key: 'status', value: row => row.status },
];
const records = [
  { name: '张老师', role: '教师', status: '启用' },
  { name: '李老师', role: '教师', status: '停用' },
  { name: '王老师', role: '审计员', status: '启用' },
  { name: '管理员', role: '管理员', status: '启用' },
];

test('selected values in one column are alternatives and different columns intersect', () => {
  const result = filters.matchingRows(records, columns, {
    role: new Set(['教师', '审计员']), status: new Set(['启用']),
  });
  assert.deepEqual(result.map(row => row.name), ['张老师', '王老师']);
  assert.deepEqual(filters.matchingRows(records, columns, { role: new Set() }), records);
});

test('option search finds all substring matches without selecting them', () => {
  const options = filters.matchingOptions([
    { value: 'a', label: '2026春' },
    { value: 'b', label: '2026秋' },
    { value: 'c', label: '2027春' },
  ], '2026');
  assert.deepEqual(options.map(option => option.value), ['a', 'b']);
  assert.deepEqual(filters.matchingOptions([{ value: 'alice', label: 'Alice' }], 'LI')
    .map(option => option.value), ['alice']);
});

function browser() {
  const elements = new Map();
  function element(tag) {
    let text = '', id = '';
    const item = {
      tag, children: [], events: {}, attributes: {}, style: {}, value: '', hidden: false,
      classList: { toggle() {} },
      get textContent() { return text; },
      set textContent(value) { text = value; this.children = []; },
      get id() { return id; },
      set id(value) { id = value; elements.set(value, this); },
      append(...children) { this.children.push(...children); },
      appendChild(child) { this.children.push(child); return child; },
      addEventListener(name, handler) { this.events[name] = handler; },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      removeAttribute(name) { delete this.attributes[name]; },
      getBoundingClientRect() { return { left: 10, top: 10, bottom: 40, right: 40 }; },
      contains(target) { return target === this || this.children.some(child => child.contains?.(target)); },
      focus() { this.focused = true; document.activeElement = this; },
    };
    return item;
  }
  const document = {
    events: {}, body: element('body'),
    createElement: element,
    getElementById: id => elements.get(id),
    addEventListener(name, handler) { this.events[name] = handler; },
  };
  const window = { document, innerWidth: 800, innerHeight: 600, addEventListener() {} };
  const context = vm.createContext({ window, document });
  const script = path.join(__dirname, '../../src/taces/presentation/static/js/table-filters.js');
  vm.runInContext(readFileSync(script, 'utf8'), context);
  return { document, window, element, elements };
}

test('filter button loads all choices, searches them and applies only checked values', async () => {
  const view = browser();
  const roleButton = view.element('button'); roleButton.id = 'roleFilter';
  let finishLoading;
  const loading = new Promise(resolve => { finishLoading = resolve; });
  let changes = 0;
  const control = view.window.TacesTableFilters.create({
    columns: [{ key: 'role', title: '角色', button: 'roleFilter', value: row => row.role }],
    getRows: () => records,
    ensureRows: () => loading,
    onChange: () => { changes++; },
  });
  const opened = roleButton.events.click();
  assert.equal(view.elements.get('tableFilterSearch').disabled, true);
  finishLoading();
  await opened;
  const input = view.elements.get('tableFilterSearch');
  input.value = '师';
  input.events.input();
  const list = view.elements.get('tableFilterList');
  assert.equal(list.children.length, 1);
  assert.equal(changes, 0);
  const checkbox = list.children[0].children[0];
  checkbox.checked = true;
  checkbox.events.change();
  assert.equal(changes, 1);
  assert.equal(view.elements.get('tableFilterClear').disabled, false);
  assert.deepEqual(Array.from(control.apply(records), row => row.name), ['张老师', '李老师']);
  view.elements.get('tableFilterClear').events.click();
  assert.equal(control.apply(records).length, 4);
});

test('failed loading never presents partial options as complete', async () => {
  const view = browser();
  const button = view.element('button'); button.id = 'roleFilter';
  view.window.TacesTableFilters.create({
    columns: [{ key: 'role', title: '角色', button: 'roleFilter', value: row => row.role }],
    getRows: () => records.slice(0, 1),
    ensureRows: async () => { throw new Error('加载失败'); },
    onChange() {},
  });
  await button.events.click();
  assert.equal(view.elements.get('tableFilterList').children.length, 0);
  assert.equal(view.elements.get('tableFilterSearch').disabled, true);
  assert.match(view.elements.get('tableFilterStatus').textContent, /加载失败/);
});

test('a short viewport reserves usable space for filter options', async () => {
  const view = browser();
  view.window.innerHeight = 320;
  const button = view.element('button'); button.id = 'roleFilter';
  button.getBoundingClientRect = () => ({ left: 20, right: 48, top: 190, bottom: 220 });
  view.window.TacesTableFilters.create({
    columns: [{ key: 'role', title: '角色', button: 'roleFilter', value: row => row.role }],
    getRows: () => records, onChange() {},
  });
  await button.events.click();
  const panel = view.elements.get('tableFilterPanel');
  assert.ok(parseInt(panel.style.maxHeight, 10) >= 280);
  assert.ok(parseInt(panel.style.top, 10) >= 0);
});

test('leaving the filter with the keyboard closes its popup', async () => {
  const view = browser();
  const button = view.element('button'); button.id = 'roleFilter';
  view.window.TacesTableFilters.create({
    columns: [{ key: 'role', title: '角色', button: 'roleFilter', value: row => row.role }],
    getRows: () => records, onChange() {},
  });
  await button.events.click();
  view.document.events.focusin({ target: view.element('button') });
  assert.equal(view.elements.get('tableFilterPanel').hidden, true);
  assert.equal(button.attributes['aria-expanded'], 'false');
});

test('scrolling the anchor outside the viewport closes the popup', async () => {
  const view = browser();
  const button = view.element('button'); button.id = 'roleFilter';
  let top = 10;
  button.getBoundingClientRect = () => ({ left: 10, right: 40, top, bottom: top + 30 });
  view.window.TacesTableFilters.create({
    columns: [{ key: 'role', title: '角色', button: 'roleFilter', value: row => row.role }],
    getRows: () => records, onChange() {},
  });
  await button.events.click();
  top = -50;
  view.document.events.scroll();
  assert.equal(view.elements.get('tableFilterPanel').hidden, true);
});

test('opening and closing while later pages load keeps keyboard focus available', async () => {
  const view = browser();
  const button = view.element('button'); button.id = 'roleFilter';
  const sheet = view.element('main'); sheet.id = 'sheet';
  let finishLoading;
  const loading = new Promise(resolve => { finishLoading = resolve; });
  let control;
  control = view.window.TacesTableFilters.create({
    columns: [{ key: 'role', title: '角色', button: 'roleFilter', value: row => row.role }],
    getRows: () => records,
    ensureRows: () => { control.setDisabled(true); return loading; },
    onChange() {},
  });
  const opened = button.events.click();
  assert.equal(view.elements.get('tableFilterClose').focused, true);
  view.elements.get('tableFilterClose').events.click();
  assert.equal(view.elements.get('tableFilterPanel').hidden, true);
  assert.equal(sheet.focused, true);
  finishLoading();
  await opened;
  assert.equal(view.elements.get('tableFilterPanel').hidden, true);
});

test('a mobile keyboard shrinking the visual viewport keeps the focused popup open', async () => {
  const view = browser();
  view.window.innerWidth = 390; view.window.innerHeight = 844;
  const viewport = { width: 390, height: 844, offsetLeft: 0, offsetTop: 0, events: {},
    addEventListener(name, handler) { this.events[name] = handler; } };
  view.window.visualViewport = viewport;
  const button = view.element('button'); button.id = 'roleFilter';
  button.getBoundingClientRect = () => ({ left: 20, right: 48, top: 600, bottom: 630 });
  view.window.TacesTableFilters.create({
    columns: [{ key: 'role', title: '角色', button: 'roleFilter', value: row => row.role }],
    getRows: () => records, onChange() {},
  });
  await button.events.click();
  viewport.height = 350;
  viewport.events.resize({ type: 'resize', target: viewport });
  assert.equal(view.elements.get('tableFilterPanel').hidden, false);
  assert.ok(parseInt(view.elements.get('tableFilterPanel').style.top, 10) < viewport.height);
});

test('a selected value stays visible and removable when refreshed data no longer contains it', async () => {
  const view = browser();
  const button = view.element('button'); button.id = 'roleFilter';
  let rows = records;
  view.window.TacesTableFilters.create({
    columns: [{ key: 'role', title: '角色', button: 'roleFilter', value: row => row.role }],
    getRows: () => rows, onChange() {},
  });
  await button.events.click();
  const list = view.elements.get('tableFilterList');
  const teacher = list.children.find(item => item.children[1].textContent === '教师').children[0];
  teacher.checked = true; teacher.events.change();
  view.elements.get('tableFilterClose').events.click();
  rows = records.filter(row => row.role !== '教师');
  await button.events.click();
  const retained = list.children.find(item => item.children[1].textContent.startsWith('教师'));
  assert.ok(retained);
  assert.equal(retained.children[0].checked, true);
  retained.children[0].checked = false;
  retained.children[0].events.change();
  assert.equal(view.elements.get('tableFilterClear').disabled, true);
});

test('a selected identity retains its latest label if it later disappears', async () => {
  const view = browser();
  const button = view.element('button'); button.id = 'teacherFilter';
  let rows = [{ id: 't1', name: '旧姓名' }];
  view.window.TacesTableFilters.create({
    columns: [{ key: 'teacher', title: '教师', button: 'teacherFilter', value: row => row.id, label: row => row.name }],
    getRows: () => rows,
    refreshRows: async () => { rows = [{ id: 't1', name: '新姓名' }]; },
    onChange() {},
  });
  await button.events.click();
  const list = view.elements.get('tableFilterList');
  list.children[0].children[0].checked = true;
  list.children[0].children[0].events.change();
  await view.elements.get('tableFilterRefresh').events.click();
  view.elements.get('tableFilterClose').events.click();
  rows = [];
  await button.events.click();
  assert.match(list.children[0].children[1].textContent, /^新姓名/);
});

test('refreshing options fetches new data and retains selected values', async () => {
  const view = browser();
  const button = view.element('button'); button.id = 'roleFilter';
  let rows = records, reloads = 0;
  view.window.TacesTableFilters.create({
    columns: [{ key: 'role', title: '角色', button: 'roleFilter', value: row => row.role }],
    getRows: () => rows,
    refreshRows: async () => { reloads++; rows = [{ name: '新老师', role: '新角色', status: '启用' }]; },
    onChange() {},
  });
  await button.events.click();
  const list = view.elements.get('tableFilterList');
  const teacher = list.children.find(item => item.children[1].textContent === '教师').children[0];
  teacher.checked = true; teacher.events.change();
  await view.elements.get('tableFilterRefresh').events.click();
  assert.equal(reloads, 1);
  assert.ok(list.children.some(item => item.children[1].textContent === '新角色'));
  assert.ok(list.children.some(item => item.children[1].textContent.startsWith('教师') && item.children[0].checked));
});

test('typing searches cached choices instead of rescanning the whole table each keystroke', async () => {
  const view = browser();
  const button = view.element('button'); button.id = 'roleFilter';
  let scans = 0;
  view.window.TacesTableFilters.create({
    columns: [{ key: 'role', title: '角色', button: 'roleFilter', value: row => row.role }],
    getRows: () => { scans++; return records; }, onChange() {},
  });
  await button.events.click();
  const input = view.elements.get('tableFilterSearch');
  input.value = '教'; input.events.input();
  input.value = '教师'; input.events.input();
  assert.equal(scans, 1);
});
