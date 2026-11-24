const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { createHarness } = require('./filter-harness.cjs');

const scriptPath = path.join(__dirname, '../../src/taces/presentation/static/js/pages/accounts.js');
const tick = () => new Promise(setImmediate);

function node() {
  let text = '';
  return {
    children: [], events: {}, attributes: {}, hidden: false, disabled: false, open: false, value: '',
    get textContent() { return text; },
    set textContent(value) { text = value; this.children = []; },
    append(...children) { this.children.push(...children); },
    appendChild(child) { this.children.push(child); },
    addEventListener(name, handler) { this.events[name] = handler; },
    setAttribute(name, value) { this.attributes[name] = value; },
    focus() { this.focused = true; },
    showModal() { this.open = true; },
    close() { if (this.open) { this.open = false; this.events.close?.(); } },
  };
}

async function render({ role = 'admin', accounts, patchFailure = null, getFailures = [], postWait = null, snapshotWait = null } = {}) {
  assert.ok(existsSync(scriptPath), 'account management page script is missing');
  let data = (accounts || [
    { user_id: 'self', username: 'admin', display_name: '管理员', role: 'admin', is_active: true },
    { user_id: 'teacher-1', username: 'teacher', display_name: '张老师', role: 'teacher', is_active: true },
  ]).map(account => ({ ...account }));
  const elements = new Map();
  const requests = [];
  const redirects = [];
  const filters = createHarness();
  let currentSessionFailure = null, lastSignal = null;
  function element(id) {
    if (!elements.has(id)) elements.set(id, node());
    return elements.get(id);
  }
  element('accountRole').value = 'teacher';
  element('accountStatus').value = 'true';
  const api = {
    async get(route, options) {
      requests.push({ method: 'GET', route });
      if (route === '/api/auth/me') {
        if (currentSessionFailure) throw currentSessionFailure;
        return { account: { user_id: 'self', role } };
      }
      const failure = getFailures.shift();
      if (failure) throw failure;
      if (route.startsWith('/api/admin/accounts/filter-snapshot')) {
        lastSignal = options?.signal;
        if (snapshotWait) { const wait = snapshotWait; snapshotWait = null; await wait; }
        return { accounts: data.map(item => ({ ...item })) };
      }
      const params = new URLSearchParams(route.split('?')[1]);
      const offset = Number(params.get('offset'));
      const limit = Number(params.get('limit'));
      return { accounts: data.slice(offset, offset + limit).map(item => ({ ...item })) };
    },
    async post(route, body) {
      requests.push({ method: 'POST', route, body: JSON.parse(JSON.stringify(body)) });
      if (postWait) await postWait;
      const account = { user_id: 'created', username: body.username, display_name: body.display_name, role: body.role, is_active: true };
      data.push(account);
      return { account };
    },
    async patch(route, body) {
      requests.push({ method: 'PATCH', route, body: JSON.parse(JSON.stringify(body)) });
      if (patchFailure) throw patchFailure;
      const id = decodeURIComponent(route.split('/').pop());
      const account = data.find(item => item.user_id === id);
      if ('username' in body) account.username = body.username;
      if ('display_name' in body) account.display_name = body.display_name;
      if ('role' in body) account.role = body.role;
      if ('is_active' in body) account.is_active = body.is_active;
      return { account: { ...account } };
    },
  };
  const context = vm.createContext({
    document: { getElementById: element, createElement: node },
    window: { SHELL: { ready: Promise.resolve({ account: { user_id: 'self', role } }) }, API: api,
      TacesTableFilters: filters.api,
      location: { replace(url) { redirects.push(url); } } },
    URLSearchParams, AbortController,
  });
  vm.runInContext(readFileSync(scriptPath, 'utf8'), context);
  await tick();
  return { elements, requests, redirects, filters, mutateAccounts(change) { change(data); },
    failNext(failure) { getFailures.push(failure); }, pauseSnapshot(wait) { snapshotWait = wait; },
    failCurrentSession(failure) { currentSessionFailure = failure; }, get signal() { return lastSignal; }, async submit() {
    await element('accountForm').events.submit({ preventDefault() {} });
    await tick();
  }, async click(id) { await element(id).events.click(); await tick(); } };
}

test('account filters load later pages and intersect role and status selections', async () => {
  const many = Array.from({ length: 50 }, (_, index) => ({
    user_id: `id-${index}`, username: `user-${index}`, display_name: `用户${index}`,
    role: 'teacher', is_active: true,
  }));
  many.push({ user_id: 'last', username: 'last', display_name: '最后一人', role: 'auditor', is_active: false });
  const view = await render({ accounts: many });
  await view.filters.ensure();
  view.filters.set('role', ['teacher', 'auditor']);
  view.filters.set('status', ['false']);
  assert.deepEqual(view.elements.get('accountRows').children.map(row => row.children[0].textContent), ['最后一人']);
  assert.ok(view.requests.some(request => request.route === '/api/admin/accounts/filter-snapshot'));
});

test('account options use a fresh snapshot when a later account changes sort position', async () => {
  const many = Array.from({ length: 51 }, (_, index) => ({
    user_id: `id-${index}`, username: `user_${String(index).padStart(3, '0')}`,
    display_name: `用户${index}`, role: 'teacher', is_active: true,
  }));
  const view = await render({ accounts: many });
  view.mutateAccounts(data => { data[50].username = 'aaa_late'; data.sort((a, b) => a.username.localeCompare(b.username)); });
  await view.filters.ensure();
  assert.equal(view.filters.rows.filter(account => account.user_id === 'id-50').length, 1);
  view.filters.set('username', ['aaa_late']);
  assert.equal(view.elements.get('accountRows').children[0].children[1].textContent, 'aaa_late');
});

test('opening another account filter reuses the same complete snapshot', async () => {
  const view = await render();
  await view.filters.ensure();
  await view.filters.ensure();
  assert.equal(view.requests.filter(request => request.route === '/api/admin/accounts/filter-snapshot').length, 1);
  view.mutateAccounts(data => data.push({ user_id: 'new', username: 'new_user', display_name: '新老师', role: 'teacher', is_active: true }));
  await view.filters.refreshData();
  assert.equal(view.requests.filter(request => request.route === '/api/admin/accounts/filter-snapshot').length, 2);
  assert.ok(view.filters.rows.some(account => account.username === 'new_user'));
});

test('a failed later page prevents presenting incomplete filter options', async () => {
  const many = Array.from({ length: 51 }, (_, index) => ({
    user_id: `id-${index}`, username: `user-${index}`, role: 'teacher', is_active: true,
  }));
  const view = await render({ accounts: many, getFailures: [null, { status: 503, message: '稍后重试' }] });
  await assert.rejects(view.filters.ensure());
  assert.equal(view.elements.get('accountsError').hidden, false);
  await view.filters.ensure();
  assert.equal(view.filters.rows.length, 51);
});

test('a snapshot failure leaves ordinary account pagination usable', async () => {
  const many = Array.from({ length: 51 }, (_, index) => ({
    user_id: `id-${index}`, username: `user-${index}`, role: 'teacher', is_active: true,
  }));
  const view = await render({ accounts: many, getFailures: [null, { status: 503, message: '暂不可用' }] });
  await assert.rejects(view.filters.ensure());
  assert.equal(view.elements.get('accountsError').hidden, false);
  assert.equal(view.elements.get('accountRows').children.length, 50);
  assert.equal(view.elements.get('accountsMore').hidden, false);
  await view.click('accountsMore');
  assert.equal(view.elements.get('accountRows').children.length, 51);
});

test('after a failed account refresh the user can clear filters and return to the list', async () => {
  const view = await render();
  await view.filters.ensure();
  view.filters.set('role', ['teacher']);
  view.failNext({ status: 503, message: '暂不可用' });
  await assert.rejects(view.filters.refreshData());
  assert.equal(view.elements.get('accountRows').children.length, 1);
  assert.equal(view.elements.get('accountsClearFilters').hidden, false);
  await view.click('accountsClearFilters');
  assert.equal(view.elements.get('accountRows').children.length, 2);
});

test('loading filter choices keeps long account lists paginated', async () => {
  const many = Array.from({ length: 120 }, (_, index) => ({
    user_id: `id-${index}`, username: `user-${index}`, display_name: `用户${index}`,
    role: 'teacher', is_active: true,
  }));
  const view = await render({ accounts: many });
  await view.filters.ensure();
  assert.equal(view.filters.rows.length, 120);
  assert.equal(view.elements.get('accountRows').children.length, 50);
  view.filters.set('role', ['teacher']);
  assert.equal(view.elements.get('accountsMore').hidden, false);
  await view.click('accountsMore');
  assert.equal(view.elements.get('accountRows').children.length, 100);
});

test('closing the account filter cancels its pending snapshot', async () => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const many = Array.from({ length: 51 }, (_, index) => ({
    user_id: `id-${index}`, username: `user-${index}`, role: 'teacher', is_active: true,
  }));
  const view = await render({ accounts: many, snapshotWait: wait });
  const pending = view.filters.ensure();
  await tick();
  view.filters.close();
  assert.equal(view.filters.disabled, false);
  assert.equal(view.signal.aborted, true);
  release();
  await assert.rejects(pending);
  assert.equal(view.elements.get('accountRows').children.length, 50);
  assert.equal(view.elements.get('accountsError').hidden, true);
  assert.equal(view.filters.disabled, false);
  assert.equal(view.requests.filter(request => request.route.startsWith('/api/admin/accounts/filter-snapshot')).length, 1);
});

test('cancelled account refresh keeps the previous complete filtered list usable', async () => {
  const many = Array.from({ length: 120 }, (_, index) => ({
    user_id: `id-${index}`, username: `user-${index}`, role: 'teacher', is_active: true,
  }));
  const view = await render({ accounts: many });
  await view.filters.ensure();
  view.filters.set('role', ['teacher']);
  let release;
  view.pauseSnapshot(new Promise(resolve => { release = resolve; }));
  const pending = view.filters.refreshData();
  await tick();
  view.filters.close();
  assert.equal(view.filters.disabled, false);
  release();
  await assert.rejects(pending);
  await view.click('accountsMore');
  assert.equal(view.elements.get('accountRows').children.length, 100);
});

test('an authentication failure after cancelling an account scan still redirects', async () => {
  let reject;
  const view = await render({ snapshotWait: new Promise((_, fail) => { reject = fail; }) });
  const pending = view.filters.ensure();
  await tick();
  view.filters.close();
  reject({ status: 401 });
  await assert.rejects(pending);
  assert.equal(view.redirects.length, 1);
});

test('a permission failure after cancelling clears the account list', async () => {
  let reject;
  const view = await render({ snapshotWait: new Promise((_, fail) => { reject = fail; }) });
  const pending = view.filters.ensure();
  await tick();
  view.filters.close();
  reject({ status: 403 });
  await assert.rejects(pending);
  assert.equal(view.elements.get('accountWorkspace').hidden, true);
  assert.equal(view.elements.get('accountDenied').hidden, false);
  assert.equal(view.elements.get('accountRows').children.length, 0);
});

test('an old cancelled account request cannot override a newer authenticated snapshot', async () => {
  let reject;
  const view = await render({ snapshotWait: new Promise((_, fail) => { reject = fail; }) });
  const old = view.filters.ensure();
  await tick();
  view.filters.close();
  await view.filters.ensure();
  reject({ status: 401 });
  await assert.rejects(old);
  assert.equal(view.redirects.length, 0);
  assert.equal(view.elements.get('accountRows').children.length, 2);
});

test('a delayed account 401 checks the current session even after a newer success', async () => {
  let reject;
  const view = await render({ snapshotWait: new Promise((_, fail) => { reject = fail; }) });
  const old = view.filters.ensure();
  await tick();
  view.filters.close();
  await view.filters.ensure();
  view.failCurrentSession({ status: 401 });
  reject({ status: 401 });
  await assert.rejects(old);
  assert.equal(view.redirects.length, 1);
});

function editButton(view, index) {
  return view.elements.get('accountRows').children[index].children[4].children[0];
}

test('admin can create an account with the fields required by the real API', async () => {
  const view = await render();
  await view.click('accountCreate');
  view.elements.get('accountUsername').value = 'new_teacher';
  view.elements.get('accountDisplayName').value = '李老师';
  view.elements.get('accountRole').value = 'teacher';
  view.elements.get('accountPassword').value = 'Long-password-2026!';
  await view.submit();
  assert.deepEqual(view.requests.find(request => request.method === 'POST'), {
    method: 'POST', route: '/api/admin/accounts', body: {
      username: 'new_teacher', display_name: '李老师', role: 'teacher', password: 'Long-password-2026!',
    },
  });
  assert.equal(view.elements.get('accountPassword').value, '');
  assert.equal(view.elements.get('accountRows').children.length, 3);
  assert.equal(view.elements.get('accountSaved').hidden, false);
  assert.equal(view.elements.get('accountDialog').open, false);
});

test('account rows and edit form distinguish name from staff number', async () => {
  const view = await render();
  const row = view.elements.get('accountRows').children[1];
  assert.equal(row.children[0].textContent, '张老师');
  assert.equal(row.children[1].textContent, 'teacher');
  editButton(view, 1).events.click();
  assert.equal(view.elements.get('accountDisplayName').value, '张老师');
  assert.equal(view.elements.get('accountUsername').readOnly, false);
  view.elements.get('accountDisplayName').value = '张小明';
  view.elements.get('accountUsername').value = '002222';
  await view.submit();
  assert.deepEqual(view.requests.find(request => request.method === 'PATCH').body,
    { username: '002222', display_name: '张小明' });
});

test('editing another account sends only changed role, status and password', async () => {
  const view = await render();
  editButton(view, 1).events.click();
  assert.equal(view.elements.get('accountDialog').open, true);
  view.elements.get('accountRole').value = 'auditor';
  view.elements.get('accountStatus').value = 'false';
  view.elements.get('accountPassword').value = 'Reset-password-2026!';
  await view.submit();
  assert.deepEqual(view.requests.find(request => request.method === 'PATCH'), {
    method: 'PATCH', route: '/api/admin/accounts/teacher-1', body: {
      role: 'auditor', is_active: false, password: 'Reset-password-2026!',
    },
  });
  assert.equal(view.elements.get('accountPassword').value, '');
});

test('saving an unchanged account does not revoke its sessions', async () => {
  const view = await render();
  editButton(view, 1).events.click();
  await view.submit();
  assert.equal(view.requests.some(request => request.method === 'PATCH'), false);
  assert.match(view.elements.get('accountFormError').textContent, /没有.*更改/);
});

test('saving the current admin account asks for login after session revocation', async () => {
  const view = await render();
  editButton(view, 0).events.click();
  view.elements.get('accountPassword').value = 'New-password-2026!';
  await view.submit();
  assert.equal(view.elements.get('accountSessionEnded').hidden, false);
  assert.equal(view.elements.get('accountWorkspace').hidden, true);
  assert.equal(view.requests.filter(request => request.method === 'GET').length, 1);
});

test('backend conflicts remain visible and leave the edit form available', async () => {
  const view = await render({ patchFailure: { status: 409, message: '请先转移该教师的课程，再修改角色。' } });
  editButton(view, 1).events.click();
  view.elements.get('accountRole').value = 'auditor';
  await view.submit();
  assert.match(view.elements.get('accountFormError').textContent, /先转移/);
  assert.equal(view.elements.get('accountFormError').hidden, false);
  assert.equal(view.elements.get('accountFields').disabled, false);
  assert.equal(view.elements.get('accountDialog').open, true);
});

test('non-admin roles cannot load or use account management', async () => {
  const view = await render({ role: 'auditor' });
  assert.equal(view.requests.length, 0);
  assert.equal(view.elements.get('accountDenied').hidden, false);
  assert.equal(view.elements.get('accountWorkspace').hidden, true);
});

test('account lists can load beyond the first API page', async () => {
  const many = Array.from({ length: 51 }, (_, index) => ({
    user_id: `id-${index}`, username: `user-${index}`, role: 'teacher', is_active: true,
  }));
  const view = await render({ accounts: many });
  assert.equal(view.elements.get('accountRows').children.length, 50);
  assert.equal(view.elements.get('accountsMore').hidden, false);
  await view.click('accountsMore');
  assert.equal(view.elements.get('accountRows').children.length, 51);
  assert.equal(view.elements.get('accountsMore').hidden, true);
  assert.match(view.requests[1].route, /offset=50/);
});


test('a failed initial list request can be retried', async () => {
  const view = await render({ getFailures: [{ status: 0, message: '连不上服务，请重试。' }] });
  assert.match(view.elements.get('accountsError').textContent, /连不上服务/);
  assert.equal(view.elements.get('accountsRetry').hidden, false);
  await view.click('accountsRetry');
  assert.equal(view.elements.get('accountRows').children.length, 2);
  assert.equal(view.elements.get('accountsError').hidden, true);
  assert.equal(view.elements.get('accountsRetry').hidden, true);
});

test('retrying a failed next page preserves previously loaded accounts', async () => {
  const many = Array.from({ length: 51 }, (_, index) => ({
    user_id: `id-${index}`, username: `user-${index}`, role: 'teacher', is_active: true,
  }));
  const view = await render({ accounts: many, getFailures: [null, { status: 0, message: '加载失败' }] });
  await view.click('accountsMore');
  assert.equal(view.elements.get('accountRows').children.length, 50);
  assert.equal(view.elements.get('accountsRetry').hidden, false);
  await view.click('accountsRetry');
  assert.equal(view.elements.get('accountRows').children.length, 51);
  assert.deepEqual(view.requests.map(request => new URLSearchParams(request.route.split('?')[1]).get('offset')),
    ['0', '50', '50']);
  assert.equal(view.elements.get('accountsRetry').hidden, true);
});

test('an expired session returns the administrator to login', async () => {
  const view = await render({ patchFailure: { status: 401, message: '会话已过期。' } });
  editButton(view, 1).events.click();
  view.elements.get('accountStatus').value = 'false';
  await view.submit();
  assert.deepEqual(view.redirects, ['/login?next=%2Fadmin%2Faccounts']);
});


test('disabling the current account explains how it can be restored', async () => {
  const view = await render();
  editButton(view, 0).events.click();
  view.elements.get('accountStatus').value = 'false';
  await view.submit();
  assert.match(view.elements.get('accountSessionMessage')?.textContent || '', /停用.*其他管理员.*启用/);
  assert.equal(view.elements.get('accountSessionLogin')?.href, '/login');
});

test('changing the current admin role returns to the workspace after login', async () => {
  const view = await render();
  editButton(view, 0).events.click();
  view.elements.get('accountRole').value = 'auditor';
  await view.submit();
  assert.match(view.elements.get('accountSessionMessage')?.textContent || '', /角色.*重新登录/);
  assert.equal(view.elements.get('accountSessionLogin')?.href, '/login?next=%2Fworkspace');
});


test('create opens a fresh dialog and cancel clears sensitive input', async () => {
  const view = await render();
  assert.equal(view.elements.get('accountDialog').open, false);
  await view.click('accountCreate');
  assert.equal(view.elements.get('accountDialog').open, true);
  assert.equal(view.elements.get('accountFormTitle').textContent, '新建账号');
  view.elements.get('accountUsername').value = 'draft';
  view.elements.get('accountPassword').value = 'Draft-password-2026!';
  await view.click('accountCancel');
  assert.equal(view.elements.get('accountDialog').open, false);
  assert.equal(view.elements.get('accountPassword').value, '');
  await view.click('accountCreate');
  assert.equal(view.elements.get('accountUsername').value, '');
  assert.equal(view.elements.get('accountPassword').value, '');
});

test('editing opens a populated dialog and close returns to the list', async () => {
  const view = await render();
  editButton(view, 1).events.click();
  assert.equal(view.elements.get('accountDialog').open, true);
  assert.equal(view.elements.get('accountUsername').value, 'teacher');
  assert.equal(view.elements.get('accountFormTitle').textContent, '编辑账号');
  await view.click('accountClose');
  assert.equal(view.elements.get('accountDialog').open, false);
  assert.equal(view.requests.some(request => request.method === 'PATCH'), false);
});

test('Escape can close the dialog and clears the password', async () => {
  const view = await render();
  await view.click('accountCreate');
  view.elements.get('accountPassword').value = 'Draft-password-2026!';
  let prevented = false;
  view.elements.get('accountDialog').events.cancel({ preventDefault() { prevented = true; } });
  if (!prevented) view.elements.get('accountDialog').close();
  assert.equal(prevented, false);
  assert.equal(view.elements.get('accountDialog').open, false);
  assert.equal(view.elements.get('accountPassword').value, '');
});

test('a pending save prevents closing the dialog until the request settles', async () => {
  let release;
  const postWait = new Promise(resolve => { release = resolve; });
  const view = await render({ postWait });
  await view.click('accountCreate');
  view.elements.get('accountUsername').value = 'new_teacher';
  view.elements.get('accountPassword').value = 'Long-password-2026!';
  const pending = view.submit();
  await tick();
  let prevented = false;
  view.elements.get('accountDialog').events.cancel({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(view.elements.get('accountClose').disabled, true);
  assert.equal(view.elements.get('accountDialog').open, true);
  release();
  await pending;
  assert.equal(view.elements.get('accountDialog').open, false);
});
