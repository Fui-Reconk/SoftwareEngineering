const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { createHarness } = require('./filter-harness.cjs');

const tick = () => new Promise(setImmediate);

function node() {
  let text = '';
  const item = {
    children: [], events: {}, value: '', hidden: false,
    get textContent() { return text; },
    set textContent(value) { text = value; this.children = []; },
    appendChild(child) { this.children.push(child); },
    addEventListener(name, handler) { this.events[name] = handler; },
  };
  Object.defineProperty(item, 'options', { get() { return this.children; } });
  return item;
}

async function render({ failSnapshot = null, pauseSnapshot = false, pauseLabels = false, pauseSessionCheck = false, holdShell = false, sourceRecords = null, onFirstSnapshot = null, onLabelsCall = null } = {}) {
  const elements = new Map(), requests = [], redirects = [], exports = [], downloads = [];
  const filters = createHarness();
  const element = id => { if (!elements.has(id)) elements.set(id, node()); return elements.get(id); };
  const records = sourceRecords || Array.from({ length: 53 }, (_, index) => ({
    at: index === 52 ? '2026-11-02T10:00:00+08:00' : '2026-11-01T10:00:00+08:00',
    actor: index === 52 ? 'late-user' : 'other',
    action: index === 52 ? '发布统计' : '登录',
    target: index === 52 ? '软件工程' : '系统', epsCost: index === 52 ? 0.1 : 0,
  }));
  let release, releaseLabels, releaseSessionCheck;
  let releaseShell;
  let nextSnapshotFailure = failSnapshot, currentSessionFailure = null, lastSignal = null;
  let revision = 0, labelCalls = 0, csrfFailure = false;
  const csrfMeta = { content: 'csrf-old' };
  const paused = new Promise(resolve => { release = resolve; });
  const pausedLabels = new Promise(resolve => { releaseLabels = resolve; });
  const pausedSessionCheck = new Promise(resolve => { releaseSessionCheck = resolve; });
  const shell = holdShell ? new Promise(resolve => { releaseShell = resolve; }) : Promise.resolve({ account: { user_id: 'auditor-1', role: 'auditor' } });
  const API = { async get(route, options) {
    if (route === '/api/auth/me') {
      lastSignal = options?.signal;
      if (pauseSessionCheck) { pauseSessionCheck = false; await pausedSessionCheck; }
      if (currentSessionFailure) throw currentSessionFailure;
      return { account: { user_id: 'auditor-1', role: 'auditor' }, csrf_token: 'csrf-new' };
    }
    const params = new URLSearchParams(route.split('?')[1]);
    const offset = Number(params.get('offset'));
    requests.push(route);
    if (route.startsWith('/api/admin/audit/filter-snapshot')) {
      lastSignal = options?.signal;
      if (pauseSnapshot) { pauseSnapshot = false; await paused; }
      if (nextSnapshotFailure) { const failure = nextSnapshotFailure; nextSnapshotFailure = null; throw failure; }
      const watermark = params.get('watermark') || String(records.length);
      const before = params.get('before') || String(BigInt(watermark) + 1n);
      const scanned = records.map((entry, index) => ({ entry, id: BigInt(index + 1) }))
        .filter(item => item.id <= BigInt(watermark) && item.id < BigInt(before)).reverse();
      const chunk = scanned.slice(0, 20);
      const entries = chunk.filter(item => !params.get('from') || item.entry.at.slice(0, 10) >= params.get('from'))
        .map(({ entry, id }) => {
          const fraction = /\.(\d+)/.exec(entry.at)?.[1] || '';
          const micros = BigInt(Date.parse(entry.at)) * 1000n + BigInt((fraction.padEnd(6, '0').slice(3, 6) || '0'));
          return { ...entry, sortRowid: String(id), sortMicros: String(micros) };
        });
      if (onFirstSnapshot) { const insert = onFirstSnapshot; onFirstSnapshot = null; insert(records); revision++; }
      return { entries, next: scanned.length > 20 ? String(chunk.at(-1).id) : null, watermark, courses: [] };
    }
    const filtered = records.filter(entry => !params.get('from') || entry.at.slice(0, 10) >= params.get('from'));
    const page = filtered.slice(offset, offset + 50);
    return { entries: page, next: offset + page.length < filtered.length ? offset + page.length : null, courses: [] };
  }, async post(route, body, options) {
    requests.push(`POST ${route}`);
    lastSignal = options?.signal;
    if (pauseLabels) { pauseLabels = false; await pausedLabels; }
    if (csrfFailure) { csrfFailure = false; throw { status: 403, code: 'CSRF_REJECTED' }; }
    labelCalls++;
    if (onLabelsCall) { if (onLabelsCall(labelCalls, records)) revision++; }
    assert.ok(body.rowids.length <= 200);
    const accounts = Object.create(null), courses = Object.create(null);
    body.rowids.forEach(value => {
      const entry = records[Number(value) - 1];
      if (entry.actorId) {
        const current = records.find(item => item.actorId === entry.actorId);
        accounts[entry.actorId] = current.actor === '历史账号' ? null : current.actor;
      }
      if (entry.targetId && !entry.courseId && !(entry.targetId in accounts)) {
        const current = records.find(item => item.actorId === entry.targetId);
        accounts[entry.targetId] = current ? (current.actor === '历史账号' ? null : current.actor) : entry.targetAccountName ?? null;
      }
      if (entry.courseId) courses[entry.courseId] = records.find(item => item.courseId === entry.courseId).target;
    });
    return { accounts, courses, revision: String(revision).padStart(64, '0') };
  }, async downloadWithMetadata(route, body) {
    exports.push({ route, body: JSON.parse(JSON.stringify(body)) });
    return { blob: {}, filename: '审计留痕.csv' };
  } };
  const context = vm.createContext({ URLSearchParams, AbortController,
    document: { getElementById: element, querySelector: () => csrfMeta, body: node(),
      createElement(tag) {
        const created = node();
        if (tag === 'a') {
          created.click = () => downloads.push(created.download);
          created.remove = () => {};
        }
        return created;
      } },
    window: { SHELL: { ready: shell }, API, TacesTableFilters: filters.api,
      URL: { createObjectURL: () => 'blob:audit', revokeObjectURL() {} }, setTimeout(callback) { callback(); },
      location: { replace(url) { redirects.push(url); } } } });
  const script = path.join(__dirname, '../../taces/presentation/static/js/pages/audit.js');
  vm.runInContext(readFileSync(script, 'utf8'), context);
  await tick();
  return { elements, requests, redirects, exports, downloads, filters, release, releaseLabels, releaseSessionCheck, releaseShell,
    failSnapshot(failure) { nextSnapshotFailure = failure; }, pauseSnapshot() { pauseSnapshot = true; },
    failCurrentSession(failure) { currentSessionFailure = failure; }, mutateRecords(change) { change(records); revision++; },
    failLabelsCsrf() { csrfFailure = true; }, setCsrf(value) { csrfMeta.content = value; }, get csrf() { return csrfMeta.content; },
    get signal() { return lastSignal; } };
}

test('audit download carries the current range and all selected column filters', async () => {
  const view = await render();
  view.elements.get('fromDate').value = '2026-11-01';
  view.elements.get('toDate').value = '2026-11-02';
  view.elements.get('courseFilter').value = 'c1';
  await view.elements.get('fromDate').events.change();
  await view.filters.ensure();
  view.filters.set('action', ['发布统计', '读取统计']);
  view.filters.set('actor', ['label:late-user']);
  await view.elements.get('auditExport').events.click();
  assert.deepEqual(view.exports, [{ route: '/api/admin/audit/export', body: {
    from: '2026-11-01', to: '2026-11-02', course: 'c1',
    columns: { action: ['发布统计', '读取统计'], actor: ['label:late-user'] },
  } }]);
  assert.deepEqual(view.downloads, ['审计留痕.csv']);
});

test('audit filters remain disabled until the session and first page finish loading', async () => {
  const view = await render({ holdShell: true });
  assert.equal(view.filters.disabled, true);
  assert.equal(view.requests.length, 0);
  view.elements.get('fromDate').value = '2026-11-02';
  await view.elements.get('fromDate').events.change();
  assert.equal(view.requests.length, 0);
  view.releaseShell({ account: { user_id: 'auditor-1', role: 'auditor' } });
  await tick(); await tick();
  assert.equal(view.filters.disabled, false);
  assert.ok(view.requests[0].includes('from=2026-11-02'));
});

test('audit filters cover later pages and intersect multiple columns', async () => {
  const view = await render();
  await view.filters.ensure();
  view.filters.set('action', ['发布统计', '读取统计']);
  view.filters.set('actor', ['label:late-user']);
  const rows = view.elements.get('auditRows').children;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].children[3].textContent, '软件工程');
  assert.ok(view.requests.some(route => route.startsWith('/api/admin/audit/filter-snapshot')));
});

test('loading all filter choices does not render every audit page at once', async () => {
  const view = await render();
  await view.filters.ensure();
  assert.equal(view.filters.rows.length, 53);
  assert.equal(view.elements.get('auditRows').children.length, 50);
  assert.equal(view.elements.get('loadMore').hidden, false);
  await view.elements.get('loadMore').events.click();
  assert.equal(view.elements.get('auditRows').children.length, 53);
});

test('audit filters reuse a snapshot until the date or course changes', async () => {
  const view = await render();
  await view.filters.ensure();
  await view.filters.ensure();
  const initialRequests = view.requests.filter(route => route.startsWith('/api/admin/audit/filter-snapshot')).length;
  assert.equal(initialRequests, 3);
  await view.filters.refreshData();
  assert.equal(view.requests.filter(route => route.startsWith('/api/admin/audit/filter-snapshot')).length, 6);
  view.elements.get('fromDate').value = '2026-11-02';
  await view.elements.get('fromDate').events.change();
  await view.filters.ensure();
  assert.equal(view.requests.filter(route => route.startsWith('/api/admin/audit/filter-snapshot')).length, 9);
});

test('audit collection fixes membership at the first page even while new records arrive', async () => {
  const view = await render({ onFirstSnapshot(records) {
    records.push({ at: '2026-11-03T10:00:00+08:00', actor: 'new-user', action: '登录', target: '系统', epsCost: 0 });
  } });
  await view.filters.ensure();
  assert.equal(view.filters.rows.length, 53);
  assert.equal(view.filters.rows.some(entry => entry.actor === 'new-user'), false);
  await view.filters.refreshData();
  assert.equal(view.filters.rows.length, 54);
});

test('empty filtered scan windows do not end audit collection early', async () => {
  const view = await render();
  view.elements.get('fromDate').value = '2026-11-02';
  await view.elements.get('fromDate').events.change();
  await view.filters.ensure();
  assert.equal(view.filters.rows.length, 1);
  assert.equal(view.filters.rows[0].actor, 'late-user');
  assert.equal(view.requests.filter(route => route.startsWith('/api/admin/audit/filter-snapshot')).length, 3);
});

test('audit collection sorts microseconds exactly and unifies renamed identities', async () => {
  const id = 'a'.repeat(32);
  const view = await render({ sourceRecords: [
    { at: '2026-11-02T10:00:00.000002+08:00', actor: '新账号', actorId: id, action: '登录', target: '较新', epsCost: 0 },
    { at: '2026-11-02T10:00:00.000001+08:00', actor: '旧账号', actorId: id, action: '登录', target: '较早', epsCost: 0 },
  ] });
  await view.filters.ensure();
  assert.deepEqual(Array.from(view.filters.rows, entry => entry.target), ['较新', '较早']);
  assert.deepEqual(Array.from(view.filters.rows, entry => entry.actor), ['新账号', '新账号']);
});

test('final witnessed labels resolve account swaps between audit chunks', async () => {
  const a = 'a'.repeat(32), b = 'b'.repeat(32);
  const sourceRecords = Array.from({ length: 21 }, (_, index) => ({
    at: '2026-11-02T10:00:00+08:00', actor: '系统', action: '登录', target: '系统', epsCost: 0,
    ...(index === 0 ? { actor: 'other', actorId: b } : index === 20 ? { actor: 'old', actorId: a } : {}),
  }));
  const view = await render({ sourceRecords, onFirstSnapshot(records) {
    records[20].actor = 'new'; records[0].actor = 'old';
  } });
  await view.filters.ensure();
  assert.equal(view.filters.rows.find(entry => entry.actorId === a).actor, 'new');
  assert.equal(view.filters.rows.find(entry => entry.actorId === b).actor, 'old');
});

test('label batches restart when account names change between batches', async () => {
  const sourceRecords = Array.from({ length: 201 }, (_, index) => ({
    at: '2026-11-02T10:00:00+08:00', actor: `user_${index}`,
    actorId: index.toString(16).padStart(32, '0'), action: '登录', target: '系统', epsCost: 0,
  }));
  const view = await render({ sourceRecords, onLabelsCall(count, records) {
    if (count !== 2) return false;
    records[0].actor = 'renamed';
    return true;
  } });
  await view.filters.ensure();
  assert.equal(view.requests.filter(route => route === 'POST /api/admin/audit/filter-labels').length, 4);
  assert.equal(view.filters.rows.find(entry => entry.actorId === '0'.repeat(32)).actor, 'renamed');
});

test('closing during label lookup aborts it and stops later batches', async () => {
  const sourceRecords = Array.from({ length: 201 }, (_, index) => ({
    at: '2026-11-02T10:00:00+08:00', actor: `user_${index}`,
    actorId: index.toString(16).padStart(32, '0'), action: '登录', target: '系统', epsCost: 0,
  }));
  const view = await render({ sourceRecords, pauseLabels: true });
  const pending = view.filters.ensure();
  await tick(); await tick();
  assert.equal(view.requests.filter(route => route === 'POST /api/admin/audit/filter-labels').length, 1);
  view.filters.close();
  assert.equal(view.signal.aborted, true);
  assert.equal(view.filters.disabled, false);
  view.releaseLabels();
  await assert.rejects(pending);
  assert.equal(view.requests.filter(route => route === 'POST /api/admin/audit/filter-labels').length, 1);
  assert.equal(view.elements.get('auditRows').children.length, 50);
});

test('a renewed same-user session refreshes CSRF once for label lookup', async () => {
  const view = await render({ sourceRecords: [
    { at: '2026-11-02T10:00:00+08:00', actor: 'teacher', actorId: 'a'.repeat(32), action: '登录', target: '系统', epsCost: 0 },
  ] });
  view.failLabelsCsrf();
  await view.filters.ensure();
  assert.equal(view.csrf, 'csrf-new');
  assert.equal(view.requests.filter(route => route === 'POST /api/admin/audit/filter-labels').length, 2);
});

test('cancelling during CSRF revalidation cannot overwrite a newer token', async () => {
  const view = await render({ pauseSessionCheck: true, sourceRecords: [
    { at: '2026-11-02T10:00:00+08:00', actor: 'teacher', actorId: 'a'.repeat(32), action: '登录', target: '系统', epsCost: 0 },
  ] });
  view.failLabelsCsrf();
  const pending = view.filters.ensure();
  await tick(); await tick();
  view.filters.close();
  assert.equal(view.signal.aborted, true);
  view.setCsrf('newer-token');
  view.releaseSessionCheck();
  await assert.rejects(pending);
  assert.equal(view.csrf, 'newer-token');
});

test('a course identifier named __proto__ remains a valid filter option', async () => {
  const view = await render({ sourceRecords: [
    { at: '2026-11-02T10:00:00+08:00', actor: 'teacher', action: '读取统计', target: '课程', courseId: '__proto__', epsCost: 0 },
  ] });
  await view.filters.ensure();
  view.filters.set('target', ['course:__proto__']);
  assert.equal(view.elements.get('auditRows').children.length, 1);
});

test('missing account targets do not rename historical actors as the system', async () => {
  const id = 'b'.repeat(32);
  const view = await render({ sourceRecords: [
    { at: '2026-11-02T10:00:00+08:00', actor: '历史账号', actorId: id, action: '登录', target: '系统', epsCost: 0 },
    { at: '2026-11-02T11:00:00+08:00', actor: 'admin', action: '修改账号', target: '系统',
      targetId: id, targetAccountName: null, epsCost: 0 },
  ] });
  await view.filters.ensure();
  const historical = view.filters.rows.find(entry => entry.actorId === id);
  assert.equal(historical.actor, '历史账号');
});

test('audit actor selection follows the same identity after an account rename', async () => {
  const id = 'a'.repeat(32);
  const view = await render({ sourceRecords: [
    { at: '2026-11-02T10:00:00+08:00', actor: 'old', actorId: id, action: '登录', target: '系统', epsCost: 0 },
  ] });
  await view.filters.ensure();
  view.filters.set('actor', [`account:${id}`]);
  view.mutateRecords(records => { records[0].actor = 'new'; });
  await view.filters.refreshData();
  assert.equal(view.elements.get('auditRows').children.length, 1);
  assert.match(view.elements.get('auditRows').children[0].children[1].textContent, /^new/);
});

test('audit course selection follows a renamed course', async () => {
  const view = await render({ sourceRecords: [
    { at: '2026-11-02T10:00:00+08:00', actor: 'teacher', action: '读取统计',
      target: '旧课程名', courseId: 'c1', epsCost: 0 },
  ] });
  await view.filters.ensure();
  view.filters.set('target', ['course:c1']);
  view.mutateRecords(records => { records[0].target = '新课程名'; });
  await view.filters.refreshData();
  assert.equal(view.elements.get('auditRows').children.length, 1);
  assert.equal(view.elements.get('auditRows').children[0].children[3].textContent, '新课程名 · c1');
});

test('same-named courses have distinguishable audit filter choices', async () => {
  const view = await render({ sourceRecords: [
    { at: '2026-11-02T10:00:00+08:00', actor: 'teacher', action: '读取统计', target: '数学', courseId: 'c1', epsCost: 0 },
    { at: '2026-11-02T10:00:00+08:00', actor: 'teacher', action: '读取统计', target: '数学', courseId: 'c2', epsCost: 0 },
  ] });
  await view.filters.ensure();
  assert.deepEqual(Array.from(view.filters.options('target'), option => option.label).sort(), ['数学 · c1', '数学 · c2']);
  view.filters.set('target', ['course:c1']);
  assert.equal(view.elements.get('auditRows').children.length, 1);
  assert.equal(view.elements.get('auditRows').children[0].children[3].textContent, '数学 · c1');
});

test('audit filter does not offer an incomplete set after a snapshot fails', async () => {
  const view = await render({ failSnapshot: { status: 503 } });
  await assert.rejects(view.filters.ensure());
  await view.filters.ensure();
  assert.equal(view.filters.rows.length, 53);
});

test('a snapshot failure leaves ordinary audit pagination usable', async () => {
  const view = await render({ failSnapshot: { status: 503 } });
  await assert.rejects(view.filters.ensure());
  assert.equal(view.elements.get('auditError').hidden, false);
  assert.equal(view.elements.get('auditRows').children.length, 50);
  assert.equal(view.elements.get('loadMore').hidden, false);
  await view.elements.get('loadMore').events.click();
  assert.equal(view.elements.get('auditRows').children.length, 53);
});

test('after a failed audit refresh the user can clear filters and return to the list', async () => {
  const view = await render();
  await view.filters.ensure();
  view.filters.set('action', ['发布统计']);
  view.failSnapshot({ status: 503 });
  await assert.rejects(view.filters.refreshData());
  assert.equal(view.elements.get('auditRows').children.length, 1);
  assert.equal(view.elements.get('auditClearFilters').hidden, false);
  await view.elements.get('auditClearFilters').events.click();
  assert.equal(view.elements.get('auditRows').children.length, 50);
});

test('a snapshot timeout explains how to retry while ordinary browsing remains available', async () => {
  const view = await render({ failSnapshot: { status: 503, message: '读取留痕耗时过长，请先按日期或课程缩小范围后再筛选。' } });
  await assert.rejects(view.filters.ensure());
  assert.match(view.elements.get('auditError').textContent, /日期或课程/);
  assert.equal(view.elements.get('auditRows').children.length, 50);
});

test('changing the date while loading a snapshot ignores the old data', async () => {
  const view = await render({ pauseSnapshot: true });
  const loading = view.filters.ensure();
  await tick();
  view.elements.get('fromDate').value = '2026-11-02';
  const changed = view.elements.get('fromDate').events.change();
  await tick();
  view.release();
  await assert.rejects(loading);
  await changed;
  await tick();
  const rows = view.elements.get('auditRows').children;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].children[1].textContent, 'late-user');
});

test('closing the popup stops collecting further audit pages without losing ordinary browsing', async () => {
  const view = await render({ pauseSnapshot: true });
  const pending = view.filters.ensure();
  await tick();
  view.filters.close();
  assert.equal(view.filters.disabled, false);
  assert.equal(view.signal.aborted, true);
  view.release();
  await assert.rejects(pending);
  assert.equal(view.elements.get('auditRows').children.length, 50);
  assert.equal(view.elements.get('auditError').hidden, true);
  assert.equal(view.filters.disabled, false);
  assert.equal(view.requests.filter(route => route.startsWith('/api/admin/audit/filter-snapshot')).length, 1);
});

test('cancelled audit refresh keeps the previous complete filtered list usable', async () => {
  const view = await render();
  await view.filters.ensure();
  view.filters.set('action', ['登录']);
  view.pauseSnapshot();
  const pending = view.filters.refreshData();
  await tick();
  view.filters.close();
  assert.equal(view.filters.disabled, false);
  view.release();
  await assert.rejects(pending);
  await view.elements.get('loadMore').events.click();
  assert.equal(view.elements.get('auditRows').children.length, 52);
});

test('an authentication failure after cancelling an audit scan still redirects', async () => {
  const view = await render({ pauseSnapshot: true });
  const pending = view.filters.ensure();
  await tick();
  view.filters.close();
  view.failSnapshot({ status: 401 });
  view.release();
  await assert.rejects(pending);
  assert.equal(view.redirects.length, 1);
});

test('a permission failure after cancelling clears the audit list', async () => {
  const view = await render({ pauseSnapshot: true });
  const pending = view.filters.ensure();
  await tick();
  view.filters.close();
  view.failSnapshot({ status: 403 });
  view.release();
  await assert.rejects(pending);
  assert.equal(view.elements.get('auditRows').children.length, 0);
  assert.equal(view.elements.get('auditError').hidden, false);
});

test('an old cancelled audit request cannot override a newer authenticated snapshot', async () => {
  const view = await render({ pauseSnapshot: true });
  const old = view.filters.ensure();
  await tick();
  view.filters.close();
  await view.filters.ensure();
  view.failSnapshot({ status: 401 });
  view.release();
  await assert.rejects(old);
  assert.equal(view.redirects.length, 0);
  assert.equal(view.elements.get('auditRows').children.length, 50);
});

test('a delayed audit 401 checks the current session even after a newer success', async () => {
  const view = await render({ pauseSnapshot: true });
  const old = view.filters.ensure();
  await tick();
  view.filters.close();
  await view.filters.ensure();
  view.failCurrentSession({ status: 401 });
  view.failSnapshot({ status: 401 });
  view.release();
  await assert.rejects(old);
  assert.equal(view.redirects.length, 1);
});

test('snapshot permission failure cannot be hidden by clearing a selected filter', async () => {
  const view = await render();
  await view.filters.ensure();
  view.filters.set('action', ['发布统计']);
  view.failSnapshot({ status: 403 });
  view.elements.get('fromDate').value = '2026-11-02';
  await view.elements.get('fromDate').events.change();
  assert.equal(view.elements.get('auditError').hidden, false);
  assert.equal(view.elements.get('auditRows').children.length, 0);
  view.filters.set('action', []);
  assert.equal(view.elements.get('auditError').hidden, false);
  assert.equal(view.elements.get('auditRows').children.length, 0);
  assert.equal(view.elements.get('loadMore').hidden, true);
});

test('demo audit mode supports the same complete filtered snapshot', () => {
  const context = vm.createContext({ window: {}, URLSearchParams });
  const script = path.join(__dirname, '../../taces/presentation/static/js/mock.js');
  vm.runInContext(readFileSync(script, 'utf8'), context);
  const snapshot = context.window.MOCK['/api/admin/audit/filter-snapshot'];
  assert.equal(typeof snapshot, 'function');
  const result = snapshot(undefined, 'GET', new URLSearchParams({ course: 'SE201-03' }));
  assert.equal(result.next, null);
  assert.ok(result.entries.length > 0);
  assert.ok(result.entries.every(entry => entry.target === '数据结构'));
  const labels = context.window.MOCK['/api/admin/audit/filter-labels'];
  assert.equal(typeof labels, 'function');
  const names = labels({ rowids: [result.entries[0].sortRowid] });
  assert.equal(names.courses['SE201-03'], '数据结构');
});

test('demo audit page can select a course through the complete filter flow', async () => {
  const elements = new Map(), filters = createHarness();
  const element = id => { if (!elements.has(id)) elements.set(id, node()); return elements.get(id); };
  const window = { SHELL: { ready: Promise.resolve({ account: { user_id: 'mock', role: 'auditor' } }) },
    TacesTableFilters: filters.api };
  const context = vm.createContext({ window, URLSearchParams,
    document: { getElementById: element, createElement: node, querySelector: () => ({ content: 'mock' }) } });
  const base = path.join(__dirname, '../../taces/presentation/static/js');
  vm.runInContext(readFileSync(path.join(base, 'mock.js'), 'utf8'), context);
  window.API = {
    async get(route) {
      const [pathName, query] = route.split('?');
      return window.MOCK[pathName](undefined, 'GET', new URLSearchParams(query || ''));
    },
    async post(route, body) { return window.MOCK[route](body, 'POST', new URLSearchParams()); },
  };
  vm.runInContext(readFileSync(path.join(base, 'pages/audit.js'), 'utf8'), context);
  await tick();
  await filters.ensure();
  filters.set('target', ['course:SE201-03']);
  assert.ok(elements.get('auditRows').children.length > 0);
  assert.ok(elements.get('auditRows').children.every(row => row.children[3].textContent === '数据结构 · SE201-03'));
});
