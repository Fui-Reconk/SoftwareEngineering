const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { createHarness } = require('./filter-harness.cjs');

const script = path.join(__dirname, '../../src/taces/presentation/static/js/pages/courses.js');
const tick = () => new Promise(setImmediate);
const activeTeacher = { user_id: 'teacher-1', username: 'li', display_name: '李老师', role: 'teacher', is_active: true };
const secondTeacher = { user_id: 'teacher-2', username: 'wang', display_name: '王老师', role: 'teacher', is_active: true };
const disabledTeacher = { user_id: 'teacher-3', username: 'disabled', display_name: '停用教师', role: 'teacher', is_active: false };

function node() {
  let text = '';
  const classes = new Set();
  return {
    children: [], events: {}, attributes: {}, dataset: {}, hidden: false, disabled: false, open: false, checked: false, value: '',
    style: {}, classList: { toggle(name, active) { if (active) classes.add(name); else classes.delete(name); },
      contains(name) { return classes.has(name); } },
    get textContent() { return text; },
    set textContent(value) { text = value; this.children = []; },
    append(...children) { this.children.push(...children); },
    appendChild(child) { this.children.push(child); },
    addEventListener(name, handler) { this.events[name] = handler; },
    setAttribute(name, value) { this.attributes[name] = value; },
    removeAttribute(name) { delete this.attributes[name]; },
    focus() { this.focused = true; },
    scrollIntoView() {},
    getBoundingClientRect() { return this.bounds || { top: 100, bottom: 140 }; },
    remove() { this.removed = true; },
    showModal() { this.open = true; },
    close() { if (this.open) { this.open = false; this.events.close?.(); } },
  };
}

async function render({ role = 'admin', accounts = [activeTeacher, secondTeacher, disabledTeacher],
  courses = [{ course_id: 'c1', name: '数据结构', teacher_id: 'teacher-1', term: '2026秋',
    closes_at: Math.floor(Date.now() / 1000) + 86400, dimensions: [{ name: '内容', weight: 1 }] }],
  terms = ['2026秋'], failure = null, saveFailure = null, postWait = null, reloadFailure = null,
  codeFailure = null, termFailure = null, termWait = null } = {}) {
  assert.ok(existsSync(script), 'course management page script is missing');
  let data = courses.map(course => ({ ...course }));
  const termData = [...terms];
  const elements = new Map();
  const requests = [];
  const redirects = [];
  const windowEvents = {};
  const documentEvents = {};
  const filters = createHarness();
  function element(id) {
    if (!elements.has(id)) elements.set(id, node());
    return elements.get(id);
  }
  ['courseClosesAt', 'courseUseCustom', 'courseDimensionRows', 'courseDimensionSummary',
   'courseAddDimension', 'codeDialog', 'codeForm', 'codeCount', 'codeValues', 'codeResult',
   'codeClose', 'codeCopy', 'codeDownload'].forEach(element);
  element('courseDialog').bounds = { top: 0, bottom: 768 };
  element('courseTermPicker').bounds = { top: 150, bottom: 190 };
  const api = {
    async get(route) {
      requests.push({ method: 'GET', route });
      if (failure) { const error = failure; failure = null; throw error; }
      if (route === '/api/courses' || route === '/api/admin/courses') return { courses: data.map(course => ({ ...course })) };
      if (route === '/api/admin/terms') return { terms: [...termData] };
      if (route.startsWith('/api/admin/accounts?')) {
        const params = new URLSearchParams(route.split('?')[1]);
        const offset = Number(params.get('offset'));
        const limit = Number(params.get('limit'));
        return { accounts: accounts.slice(offset, offset + limit).map(account => ({ ...account })) };
      }
      throw new Error('Unexpected request: ' + route);
    },
    async post(route, body) {
      requests.push({ method: 'POST', route, body: JSON.parse(JSON.stringify(body)) });
      if (route === '/api/admin/terms') {
        if (termFailure) throw termFailure;
        if (termWait) await termWait;
        const term = `${String(body.year).padStart(4, '0')}${body.season}`;
        const created = !termData.includes(term);
        if (created) termData.push(term);
        return { term, created };
      }
      if (route.endsWith('/evaluation-codes')) {
        if (codeFailure) throw codeFailure;
        if (postWait) await postWait;
        return { codes: ['a'.repeat(32), 'b'.repeat(32)].slice(0, body.count) };
      }
      if (saveFailure) throw saveFailure;
      if (postWait) await postWait;
      data.push({ ...body });
      if (reloadFailure) { failure = reloadFailure; reloadFailure = null; }
      return { course: { ...body } };
    },
    async patch(route, body) {
      requests.push({ method: 'PATCH', route, body: JSON.parse(JSON.stringify(body)) });
      if (saveFailure) throw saveFailure;
      const id = decodeURIComponent(route.split('/').pop());
      const course = data.find(item => item.course_id === id);
      Object.assign(course, body);
      return { course: { ...course } };
    },
  };
  const context = vm.createContext({
    document: { getElementById: element, createElement: node,
      addEventListener(name, handler) { documentEvents[name] = handler; } },
    window: { innerHeight: 768, SHELL: { ready: Promise.resolve({ account: { role } }) }, API: api,
      TacesTableFilters: filters.api,
      location: { replace(url) { redirects.push(url); } },
      confirm() { return false; }, addEventListener(name, handler) { windowEvents[name] = handler; },
      navigator: { clipboard: { async writeText() {} } } },
    URLSearchParams,
  });
  vm.runInContext(readFileSync(script, 'utf8'), context);
  await tick();
  await tick();
  return { elements, requests, redirects, windowEvents, documentEvents, window: context.window, filters,
    async submit() { await element('courseForm').events.submit({ preventDefault() {} }); await tick(); },
    async issue() { await element('codeForm').events.submit({ preventDefault() {} }); await tick(); },
    async click(id) { await element(id).events.click(); await tick(); } };
}

test('course filters combine selected semesters and teachers across columns', async () => {
  const view = await render({ courses: [
    { course_id: 'c1', name: '数据结构', term: '2026秋', teacher_id: 'teacher-1' },
    { course_id: 'c2', name: '软件工程', term: '2026春', teacher_id: 'teacher-1' },
    { course_id: 'c3', name: '计算机网络', term: '2026秋', teacher_id: 'teacher-2' },
  ] });
  view.filters.set('term', ['2026春', '2026秋']);
  view.filters.set('teacher', ['teacher-1']);
  assert.deepEqual(view.elements.get('courseRows').children.map(row => row.children[0].children[0].textContent),
    ['数据结构', '软件工程']);
  view.filters.set('term', ['2026秋']);
  assert.deepEqual(view.elements.get('courseRows').children.map(row => row.children[0].children[0].textContent), ['数据结构']);
});

function editButton(view, index = 0) {
  return view.elements.get('courseRows').children[index].children[3].children[0];
}

function chooseTerm(view, value) {
  view.elements.get('courseTermInput').events.focus();
  const option = view.elements.get('courseTermOptions').children.find(item => item.dataset.value === value);
  assert.ok(option, `missing term option ${value}`);
  option.events.click();
}

test('admin can create a course assigned to an active teacher', async () => {
  const view = await render();
  assert.equal(view.elements.get('courseRows').children[0].children[2].textContent, '李老师（li）');
  await view.click('courseCreate');
  assert.equal(view.elements.get('courseDialog').open, true);
  assert.deepEqual(view.elements.get('courseTeacher').children.map(option => option.value), ['', 'teacher-1', 'teacher-2']);
  view.elements.get('courseId').value = 'CS202';
  view.elements.get('courseName').value = '软件工程';
  view.elements.get('courseTerm').value = '2026秋';
  view.elements.get('courseTeacher').value = 'teacher-2';
  await view.submit();
  assert.deepEqual(view.requests.find(request => request.method === 'POST'), {
    method: 'POST', route: '/api/admin/courses',
    body: { course_id: 'CS202', name: '软件工程', term: '2026秋', teacher_id: 'teacher-2' },
  });
  assert.equal(view.elements.get('courseDialog').open, false);
  assert.equal(view.elements.get('courseRows').children.length, 2);
  assert.equal(view.elements.get('courseSaved').hidden, false);
});

test('one combobox shows all substring matches and requires an explicit choice', async () => {
  const view = await render({ terms: ['2028秋', '2026春', '2026秋', '2025春'] });
  await view.click('courseCreate');
  const input = view.elements.get('courseTermInput');
  input.value = '2026';
  input.events.input();
  assert.equal(view.elements.get('courseTermPopup').hidden, false);
  assert.deepEqual(view.elements.get('courseTermOptions').children.map(item => item.dataset.value),
    ['2026春', '2026秋', '__new__']);
  assert.equal(view.elements.get('courseTerm').value, '');
  view.elements.get('courseTermOptions').children[1].events.click();
  assert.equal(view.elements.get('courseTerm').value, '2026秋');
  assert.equal(input.value, '2026秋');
  assert.equal(view.elements.get('courseTermPopup').hidden, true);
});

test('Enter never chooses a suggestion until the user navigates to it', async () => {
  const view = await render({ terms: ['2028秋', '2026秋'] });
  editButton(view).events.click();
  view.elements.get('courseName').value = '尚未保存的修改';
  const input = view.elements.get('courseTermInput');
  input.value = '2028';
  input.events.input();
  let prevented = false;
  input.events.keydown({ key: 'Enter', preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(view.elements.get('courseTerm').value, '');
  assert.equal(view.elements.get('courseDialog').open, true);
  assert.equal(view.requests.some(item => item.method === 'PATCH'), false);
  input.events.keydown({ key: 'ArrowDown', preventDefault() {} });
  input.events.keydown({ key: 'Enter', preventDefault() {} });
  assert.equal(view.elements.get('courseTerm').value, '2028秋');
});

test('combobox does not intercept input-method composition keys', async () => {
  const view = await render();
  await view.click('courseCreate');
  const input = view.elements.get('courseTermInput');
  input.value = '春';
  input.events.input();
  for (const event of [{ key: 'Enter', isComposing: true }, { key: 'ArrowDown', isComposing: true },
    { key: 'Enter', keyCode: 229 }]) {
    let prevented = false;
    input.events.keydown({ ...event, preventDefault() { prevented = true; } });
    assert.equal(prevented, false);
  }
  assert.equal(view.elements.get('courseTerm').value, '');
});

test('losing input focus to the list scrollbar keeps options open; outside clicks close them', async () => {
  const view = await render();
  await view.click('courseCreate');
  const picker = view.elements.get('courseTermPicker');
  picker.contains = () => false;
  view.elements.get('courseTermInput').events.focus();
  picker.events.focusout?.({ relatedTarget: null });
  assert.equal(view.elements.get('courseTermPopup').hidden, false);
  view.documentEvents.pointerdown({ target: {} });
  assert.equal(view.elements.get('courseTermPopup').hidden, true);
});

test('moving focus after scrollbar interaction closes the option list', async () => {
  const view = await render();
  await view.click('courseCreate');
  const picker = view.elements.get('courseTermPicker');
  picker.contains = target => target === view.elements.get('courseTermInput');
  view.elements.get('courseTermInput').events.focus();
  view.documentEvents.focusin({ target: view.elements.get('courseDialog') });
  assert.equal(view.elements.get('courseTermPopup').hidden, false);
  view.documentEvents.focusin({ target: view.elements.get('courseName') });
  assert.equal(view.elements.get('courseTermPopup').hidden, true);
});

test('Escape after scrollbar interaction closes only the options, not the course form', async () => {
  const view = await render();
  await view.click('courseCreate');
  view.elements.get('courseTermInput').events.focus();
  let prevented = false;
  view.elements.get('courseDialog').events.cancel({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(view.elements.get('courseTermPopup').hidden, true);
  assert.equal(view.elements.get('courseDialog').open, true);
});

test('the option popup fits inside a short dialog and opens upward when needed', async () => {
  const view = await render();
  view.window.innerHeight = 320;
  view.elements.get('courseDialog').bounds = { top: 16, bottom: 304 };
  view.elements.get('courseTermPicker').bounds = { top: 140, bottom: 180 };
  await view.click('courseCreate');
  view.elements.get('courseTermInput').events.focus();
  const popup = view.elements.get('courseTermPopup');
  assert.match(popup.style.maxHeight, /112px/);
  assert.equal(popup.classList.contains('opens-up'), false);
  view.elements.get('courseTermPicker').bounds = { top: 250, bottom: 290 };
  view.windowEvents.resize();
  assert.equal(popup.classList.contains('opens-up'), true);
});

test('legacy and canonical matches are both offered without changing the old value automatically', async () => {
  const view = await render({ terms: ['2026秋'], courses: [{ course_id: 'c1', name: '旧课', teacher_id: 'teacher-1',
    term: '2026秋（合成演示）', closes_at: 0, dimensions: [] }] });
  editButton(view).events.click();
  const input = view.elements.get('courseTermInput');
  input.value = '2026秋';
  input.events.input();
  assert.deepEqual(view.elements.get('courseTermOptions').children.map(item => item.dataset.value),
    ['__legacy__', '2026秋', '__new__']);
  assert.equal(view.elements.get('courseTermSearchEmpty').hidden, true);
  input.events.keydown({ key: 'Enter', preventDefault() {} });
  assert.equal(view.elements.get('courseTerm').value, '');
  view.elements.get('courseTermOptions').children[0].events.click();
  assert.equal(view.elements.get('courseTerm').value, '__legacy__');
});

test('admin can create a reusable term from the course selector', async () => {
  const view = await render();
  await view.click('courseCreate');
  const term = view.elements.get('courseTerm');
  chooseTerm(view, '__new__');
  assert.equal(view.elements.get('termCreateFields').hidden, false);
  view.elements.get('termYear').value = '2029';
  view.elements.get('termSeason').value = '春';
  await view.click('termCreateButton');
  assert.deepEqual(view.requests.find(item => item.route === '/api/admin/terms' && item.method === 'POST'), {
    method: 'POST', route: '/api/admin/terms', body: { year: 2029, season: '春' },
  });
  assert.equal(term.value, '2029春');
  assert.equal(view.elements.get('termCreateFields').hidden, true);
  await view.click('courseCancel');
  await view.click('courseCreate');
  view.elements.get('courseTermInput').events.focus();
  assert.ok(view.elements.get('courseTermOptions').children.some(option => option.dataset.value === '2029春'));
});

test('creating from a search carries the typed year and season without submitting automatically', async () => {
  const view = await render();
  await view.click('courseCreate');
  const input = view.elements.get('courseTermInput');
  input.value = '2031秋';
  input.events.input();
  view.elements.get('courseTermOptions').children[0].events.click();
  assert.equal(view.elements.get('termYear').value, '2031');
  assert.equal(view.elements.get('termSeason').value, '秋');
  assert.equal(view.requests.some(item => item.route === '/api/admin/terms' && item.method === 'POST'), false);
});

test('term creation rejects an invalid year or missing season without sending a request', async () => {
  const view = await render();
  await view.click('courseCreate');
  chooseTerm(view, '__new__');
  view.elements.get('termYear').value = '0';
  view.elements.get('termSeason').value = '春';
  await view.click('termCreateButton');
  assert.equal(view.requests.some(item => item.route === '/api/admin/terms' && item.method === 'POST'), false);
  assert.equal(view.elements.get('termCreateError').hidden, false);
  view.elements.get('termYear').value = '2028';
  view.elements.get('termSeason').value = '';
  await view.click('termCreateButton');
  assert.equal(view.requests.some(item => item.route === '/api/admin/terms' && item.method === 'POST'), false);
});

test('a pending term creation cannot be repeated or dismissed', async () => {
  let release;
  const view = await render({ termWait: new Promise(resolve => { release = resolve; }) });
  await view.click('courseCreate');
  const term = view.elements.get('courseTerm');
  chooseTerm(view, '__new__');
  view.elements.get('termYear').value = '2030';
  view.elements.get('termSeason').value = '秋';
  const pending = view.click('termCreateButton');
  await tick();
  await view.click('termCreateButton');
  await view.click('courseCancel');
  assert.equal(view.elements.get('courseDialog').open, true);
  assert.equal(view.requests.filter(item => item.route === '/api/admin/terms' && item.method === 'POST').length, 1);
  release();
  await pending;
  assert.equal(term.value, '2030秋');
});

test('an interrupted term creation leaves the form available for retry', async () => {
  const view = await render({ termFailure: { status: 0 } });
  await view.click('courseCreate');
  chooseTerm(view, '__new__');
  view.elements.get('termYear').value = '2030';
  view.elements.get('termSeason').value = '秋';
  await view.click('termCreateButton');
  assert.match(view.elements.get('termCreateError').textContent, /无法确认.*重试/);
  assert.equal(view.elements.get('termCreateFields').hidden, false);
  assert.equal(view.elements.get('termCreateButton').disabled, false);
});

test('the course cannot be submitted while a new term has not been created', async () => {
  const view = await render();
  await view.click('courseCreate');
  view.elements.get('courseId').value = 'new-course';
  view.elements.get('courseName').value = '课程';
  view.elements.get('courseTeacher').value = 'teacher-1';
  chooseTerm(view, '__new__');
  await view.submit();
  assert.equal(view.requests.some(item => item.route === '/api/admin/courses' && item.method === 'POST'), false);
  assert.match(view.elements.get('courseFormError').textContent, /先创建/);
});

test('editing a legacy term keeps it unless the administrator selects a new term', async () => {
  const view = await render({ courses: [{ course_id: 'c1', name: '旧课', teacher_id: 'teacher-1',
    term: '2025-2026 第一学期', closes_at: 0, dimensions: [] }] });
  editButton(view).events.click();
  assert.equal(view.elements.get('courseTerm').value, '__legacy__');
  assert.match(view.elements.get('courseTermLegacy').textContent, /旧学期/);
  view.elements.get('courseName').value = '新课名';
  await view.submit();
  assert.deepEqual(view.requests.find(item => item.method === 'PATCH').body, { name: '新课名' });
  editButton(view).events.click();
  view.elements.get('courseTerm').value = '2026秋';
  await view.submit();
  assert.deepEqual(view.requests.filter(item => item.method === 'PATCH').at(-1).body, { term: '2026秋' });
});

test('editing an empty legacy term can preserve it while changing other fields', async () => {
  const view = await render({ courses: [{ course_id: 'c1', name: '旧课', teacher_id: 'teacher-1',
    term: '', closes_at: 0, dimensions: [] }] });
  editButton(view).events.click();
  assert.equal(view.elements.get('courseTerm').value, '__legacy__');
  view.elements.get('courseName').value = '新课名';
  await view.submit();
  assert.deepEqual(view.requests.find(item => item.method === 'PATCH').body, { name: '新课名' });
});

test('typing into an empty legacy term requires an explicit choice before saving', async () => {
  const view = await render({ courses: [{ course_id: 'c1', name: '旧课', teacher_id: 'teacher-1',
    term: '', closes_at: 0, dimensions: [] }] });
  editButton(view).events.click();
  view.elements.get('courseName').value = '尚未保存';
  const input = view.elements.get('courseTermInput');
  input.value = '2026';
  input.events.input();
  await view.submit();
  assert.equal(view.requests.some(item => item.method === 'PATCH'), false);
  assert.match(view.elements.get('courseFormError').textContent, /请选择/);
});

test('editing a course transfers only the changed teacher and refreshes the list', async () => {
  const view = await render();
  editButton(view).events.click();
  assert.equal(view.elements.get('courseDialog').open, true);
  assert.equal(view.elements.get('courseId').readOnly, true);
  assert.equal(view.elements.get('courseTeacher').value, 'teacher-1');
  view.elements.get('courseTeacher').value = 'teacher-2';
  await view.submit();
  assert.deepEqual(view.requests.find(request => request.method === 'PATCH'), {
    method: 'PATCH', route: '/api/admin/courses/c1', body: { teacher_id: 'teacher-2' },
  });
  assert.equal(view.elements.get('courseRows').children[0].children[2].textContent, '王老师（wang）');
  assert.equal(view.elements.get('courseDialog').open, false);
});

test('only enabled teachers can be chosen even when a current teacher is disabled', async () => {
  const view = await render({ accounts: [disabledTeacher], courses: [
    { course_id: 'c1', name: '课程', teacher_id: 'teacher-3', term: '2026秋' },
  ] });
  assert.match(view.elements.get('courseRows').children[0].children[2].textContent, /disabled.*停用/);
  editButton(view).events.click();
  assert.equal(view.elements.get('courseTeacher').value, '');
  assert.equal(view.elements.get('courseTeacherHint').hidden, false);
  await view.submit();
  assert.equal(view.requests.some(request => request.method === 'PATCH'), false);
  assert.equal(view.elements.get('courseFormError').hidden, false);
});

test('teacher choices include accounts on later API pages', async () => {
  const others = Array.from({ length: 100 }, (_, index) => ({
    user_id: `admin-${index}`, username: `admin-${index}`, role: 'admin', is_active: true,
  }));
  const view = await render({ accounts: [...others, secondTeacher] });
  await view.click('courseCreate');
  assert.deepEqual(view.elements.get('courseTeacher').children.map(option => option.value), ['', 'teacher-2']);
  assert.ok(view.requests.some(request => request.route.endsWith('offset=100')));
});

test('a failed save leaves the edit dialog and error available', async () => {
  const view = await render({ saveFailure: { status: 409, message: '课程标识已存在。' } });
  await view.click('courseCreate');
  view.elements.get('courseId').value = 'c1';
  view.elements.get('courseName').value = '课程';
  view.elements.get('courseTerm').value = '2026秋';
  view.elements.get('courseTeacher').value = 'teacher-1';
  await view.submit();
  assert.equal(view.elements.get('courseDialog').open, true);
  assert.match(view.elements.get('courseFormError').textContent, /已存在/);
});

test('failed loading can be retried without exposing incomplete assignment choices', async () => {
  const view = await render({ failure: { status: 503, message: '暂不可用' } });
  assert.equal(view.elements.get('courseCreate').disabled, true);
  assert.equal(view.elements.get('coursesRetry').hidden, false);
  await view.click('coursesRetry');
  assert.equal(view.elements.get('courseCreate').disabled, false);
  assert.equal(view.elements.get('courseRows').children.length, 1);
});

test('non-admin accounts do not request courses or teacher accounts', async () => {
  const view = await render({ role: 'teacher' });
  assert.deepEqual(view.requests, []);
  assert.equal(view.elements.get('courseWorkspace').hidden, true);
  assert.equal(view.elements.get('courseDenied').hidden, false);
});


test('an unchanged course is not submitted', async () => {
  const view = await render();
  editButton(view).events.click();
  await view.submit();
  assert.equal(view.requests.some(request => request.method === 'PATCH'), false);
  assert.match(view.elements.get('courseFormError').textContent, /没有需要保存/);
  assert.equal(view.elements.get('courseDialog').open, true);
});

test('saving blocks duplicate requests and prevents closing until it settles', async () => {
  let release;
  const postWait = new Promise(resolve => { release = resolve; });
  const view = await render({ postWait });
  await view.click('courseCreate');
  view.elements.get('courseId').value = 'CS202';
  view.elements.get('courseName').value = '软件工程';
  view.elements.get('courseTerm').value = '2026秋';
  view.elements.get('courseTeacher').value = 'teacher-1';
  const pending = view.submit();
  await tick();
  await view.submit();
  await view.click('courseCancel');
  let prevented = false;
  view.elements.get('courseDialog').events.cancel({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(view.elements.get('courseDialog').open, true);
  assert.equal(view.requests.filter(request => request.method === 'POST').length, 1);
  release();
  await pending;
  assert.equal(view.elements.get('courseDialog').open, false);
});

test('a successful save with a failed refresh offers retry and disables stale actions', async () => {
  const view = await render({ reloadFailure: { status: 503, message: '重新加载失败' } });
  await view.click('courseCreate');
  view.elements.get('courseId').value = 'CS202';
  view.elements.get('courseName').value = '软件工程';
  view.elements.get('courseTerm').value = '2026秋';
  view.elements.get('courseTeacher').value = 'teacher-1';
  await view.submit();
  assert.equal(view.elements.get('courseSaved').hidden, false);
  assert.equal(view.elements.get('courseCreate').disabled, true);
  assert.equal(editButton(view).disabled, true);
  assert.equal(view.elements.get('coursesRetry').hidden, false);
  await view.click('coursesRetry');
  assert.equal(view.elements.get('courseRows').children.length, 2);
  assert.equal(view.elements.get('courseCreate').disabled, false);
});

test('an expired session returns to login from course management', async () => {
  const view = await render({ failure: { status: 401 } });
  assert.deepEqual(view.redirects, ['/login?next=%2Fadmin%2Fcourses']);
});


test('admin can create a course with a custom deadline and weighted dimensions', async () => {
  const view = await render();
  await view.click('courseCreate');
  view.elements.get('courseId').value = 'custom';
  view.elements.get('courseName').value = '课程';
  view.elements.get('courseTerm').value = '2026秋';
  view.elements.get('courseTeacher').value = 'teacher-1';
  view.elements.get('courseClosesAt').value = '2027-01-05T12:00';
  view.elements.get('courseUseCustom').checked = true;
  assert.equal(typeof view.elements.get('courseUseCustom').events.change, 'function');
  view.elements.get('courseUseCustom').events.change();
  const rows = view.elements.get('courseDimensionRows').children;
  rows[0].children[0].children[1].value = '实践';
  rows[0].children[1].children[1].value = '0.7';
  await view.click('courseAddDimension');
  rows[1].children[0].children[1].value = '反馈';
  rows[1].children[1].children[1].value = '0.3';
  await view.submit();
  const request = view.requests.find(item => item.method === 'POST');
  assert.equal(request.body.closes_at, Math.floor(new Date('2027-01-05T12:00').getTime() / 1000));
  assert.deepEqual(request.body.dimensions, [{ name: '实践', weight: 0.7 }, { name: '反馈', weight: 0.3 }]);
});

test('editing the evaluation deadline preserves the existing dimensions', async () => {
  const view = await render();
  editButton(view).events.click();
  assert.match(view.elements.get('courseDimensionSummary').textContent, /内容/);
  view.elements.get('courseClosesAt').value = '2027-01-05T12:00';
  await view.submit();
  const request = view.requests.find(item => item.method === 'PATCH');
  assert.deepEqual(request.body, { closes_at: Math.floor(new Date('2027-01-05T12:00').getTime() / 1000) });
});

test('issuing evaluation codes shows the one-time result and avoids closing before saving', async () => {
  const view = await render();
  const issue = view.elements.get('courseRows').children[0].children[3].children[1];
  assert.equal(typeof issue?.events.click, 'function', 'course row needs an issue-code action');
  issue.events.click();
  view.elements.get('codeCount').value = '2';
  await view.issue();
  assert.deepEqual(view.requests.find(item => item.route.endsWith('/evaluation-codes')), {
    method: 'POST', route: '/api/admin/courses/c1/evaluation-codes', body: { count: 2 } });
  assert.equal(view.elements.get('codeValues').value, `${'a'.repeat(32)}\n${'b'.repeat(32)}`);
  assert.equal(view.elements.get('codeResult').hidden, false);
  await view.click('codeClose');
  assert.equal(view.elements.get('codeDialog').open, true);
  await view.click('codeCopy');
  await view.click('codeClose');
  assert.equal(view.elements.get('codeDialog').open, false);
  assert.equal(view.elements.get('codeValues').value, '');
});

test('custom weights that do not total one are not sent', async () => {
  const view = await render();
  await view.click('courseCreate');
  view.elements.get('courseId').value = 'custom';
  view.elements.get('courseName').value = '课程';
  view.elements.get('courseTerm').value = '2026秋';
  view.elements.get('courseTeacher').value = 'teacher-1';
  view.elements.get('courseUseCustom').checked = true;
  assert.equal(typeof view.elements.get('courseUseCustom').events.change, 'function');
  view.elements.get('courseUseCustom').events.change();
  const row = view.elements.get('courseDimensionRows').children[0];
  row.children[0].children[1].value = '实践';
  row.children[1].children[1].value = '0.7';
  await view.submit();
  assert.equal(view.requests.some(item => item.method === 'POST'), false);
  assert.match(view.elements.get('courseFormError').textContent, /权重/);
});


test('codes can expire before the course deadline', async () => {
  const view = await render();
  view.elements.get('courseRows').children[0].children[3].children[1].events.click();
  const date = new Date(Date.now() + 3600000);
  const pad = value => String(value).padStart(2, '0');
  const value = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  view.elements.get('codeExpiresAt').value = value;
  await view.issue();
  const request = view.requests.find(item => item.route.endsWith('/evaluation-codes'));
  assert.deepEqual(request.body, { count: 1, expires_at: Math.floor(new Date(value).getTime() / 1000) });
});

test('a closed course cannot issue codes until its deadline is changed', async () => {
  const view = await render({ courses: [{ course_id: 'c1', name: '已关闭', teacher_id: 'teacher-1',
    term: '秋', closes_at: 0, dimensions: [{ name: '内容', weight: 1 }] }] });
  view.elements.get('courseRows').children[0].children[3].children[1].events.click();
  assert.equal(view.elements.get('codeIssue').disabled, true);
  assert.match(view.elements.get('codeWindow').textContent, /调整截止时间/);
  await view.issue();
  assert.equal(view.requests.some(item => item.route.endsWith('/evaluation-codes')), false);
});

test('a pending issue request cannot be repeated or closed', async () => {
  let release;
  const view = await render({ postWait: new Promise(resolve => { release = resolve; }) });
  view.elements.get('courseRows').children[0].children[3].children[1].events.click();
  const pending = view.issue();
  await tick();
  await view.issue();
  await view.click('codeClose');
  assert.equal(view.elements.get('codeDialog').open, true);
  assert.equal(view.requests.filter(item => item.route.endsWith('/evaluation-codes')).length, 1);
  release();
  await pending;
});

test('a network interruption explains that issuance might already have happened', async () => {
  const view = await render({ codeFailure: { status: 0 } });
  view.elements.get('courseRows').children[0].children[3].children[1].events.click();
  await view.issue();
  assert.match(view.elements.get('codeError').textContent, /无法确认/);
  assert.match(view.elements.get('codeError').textContent, /生成新码/);
});


test('leaving while codes are being issued warns before a response can be lost', async () => {
  let release;
  const view = await render({ postWait: new Promise(resolve => { release = resolve; }) });
  view.elements.get('courseRows').children[0].children[3].children[1].events.click();
  const pending = view.issue();
  await tick();
  const event = { prevented: false, preventDefault() { this.prevented = true; } };
  view.windowEvents.beforeunload(event);
  assert.equal(event.prevented, true);
  release();
  await pending;
});
