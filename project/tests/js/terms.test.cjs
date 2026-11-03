const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const script = path.join(__dirname, '../../src/taces/presentation/static/js/pages/terms.js');
const tick = () => new Promise(setImmediate);

function node() {
  let text = '';
  return { children: [], events: {}, attributes: {}, value: '', hidden: false, disabled: false, open: false,
    get textContent() { return text; },
    set textContent(value) { text = value; this.children = []; },
    append(...children) { this.children.push(...children); },
    appendChild(child) { this.children.push(child); },
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener(name, handler) { this.events[name] = handler; },
    showModal() { this.open = true; },
    close() { this.open = false; },
    focus() { this.focused = true; },
  };
}

async function render({ role = 'admin', confirm = true, deleteFailure = null, reloadFailure = null } = {}) {
  assert.ok(existsSync(script), 'term management page script is missing');
  const elements = new Map(), requests = [], redirects = [];
  let terms = ['2028春', '2026秋'];
  let counts = { '2028春': 0, '2026秋': 2 };
  let getFailure = null;
  const legacy = [{ term: '旧学期', course_count: 3 }];
  const element = id => { if (!elements.has(id)) elements.set(id, node()); return elements.get(id); };
  const API = {
    async get(route) {
      requests.push({ method: 'GET', route });
      if (getFailure) { const error = getFailure; getFailure = null; throw error; }
      return { terms: [...terms], course_counts: { ...counts }, legacy_terms: [...legacy] };
    },
    async post(route, body) {
      requests.push({ method: 'POST', route, body: JSON.parse(JSON.stringify(body)) });
      const term = `${String(body.year).padStart(4, '0')}${body.season}`;
      const created = !terms.includes(term);
      if (created) { terms.unshift(term); counts[term] = 0; }
      return { term, created };
    },
    async delete(route) {
      requests.push({ method: 'DELETE', route });
      if (deleteFailure) throw deleteFailure;
      const term = decodeURIComponent(route.split('/').pop());
      terms = terms.filter(item => item !== term);
      delete counts[term];
      getFailure = reloadFailure;
      return { deleted: term };
    },
  };
  const context = vm.createContext({ document: { getElementById: element, createElement: node },
    window: { SHELL: { ready: Promise.resolve({ account: { role } }) }, API,
      location: { replace(url) { redirects.push(url); } }, confirm() { return confirm; } } });
  vm.runInContext(readFileSync(script, 'utf8'), context);
  await tick(); await tick();
  return { elements, requests, redirects,
    async click(id) { await element(id).events.click(); await tick(); },
    async submit() { await element('termForm').events.submit({ preventDefault() {} }); await tick(); } };
}

test('admin sees course counts including legacy terms and can filter the list', async () => {
  const view = await render();
  const rows = view.elements.get('termRows').children;
  assert.deepEqual(rows.map(row => row.children[0].textContent), ['2028春', '2026秋', '旧学期']);
  assert.deepEqual(rows.map(row => row.children[1].textContent), ['0 门', '2 门', '3 门']);
  assert.equal(rows[0].children[2].children[0].disabled, false);
  assert.equal(rows[1].children[2].children[0].disabled, true);
  assert.equal(rows[2].children[2].children[0].disabled, true);
  view.elements.get('termFilter').value = '2026 秋季';
  view.elements.get('termFilter').events.input();
  assert.deepEqual(view.elements.get('termRows').children.map(row => row.children[0].textContent), ['2026秋']);
});

test('admin can create a term from the management page', async () => {
  const view = await render();
  view.elements.get('termFilter').value = '2026';
  view.elements.get('termFilter').events.input();
  await view.click('termCreate');
  view.elements.get('termYear').value = '2029';
  view.elements.get('termSeason').value = '秋';
  await view.submit();
  assert.deepEqual(view.requests.find(item => item.method === 'POST'), {
    method: 'POST', route: '/api/admin/terms', body: { year: 2029, season: '秋' },
  });
  assert.equal(view.elements.get('termDialog').open, false);
  assert.equal(view.elements.get('termFilter').value, '');
  assert.equal(view.elements.get('termRows').children[0].children[0].textContent, '2029秋');
});

test('admin can delete an unused term after confirmation', async () => {
  const view = await render();
  await view.elements.get('termRows').children[0].children[2].children[0].events.click();
  await tick();
  assert.ok(view.requests.some(item => item.method === 'DELETE' && item.route.endsWith(encodeURIComponent('2028春'))));
  assert.deepEqual(view.elements.get('termRows').children.map(row => row.children[0].textContent), ['2026秋', '旧学期']);
});

test('cancelled deletion does not send a request', async () => {
  const view = await render({ confirm: false });
  await view.elements.get('termRows').children[0].children[2].children[0].events.click();
  assert.equal(view.requests.some(item => item.method === 'DELETE'), false);
});

test('stale course counts cannot hide a server refusal', async () => {
  const view = await render({ deleteFailure: { status: 409, message: '该学期仍有关联课程。' } });
  await view.elements.get('termRows').children[0].children[2].children[0].events.click();
  await tick();
  assert.match(view.elements.get('termActionError').textContent, /仍有关联课程/);
  assert.equal(view.elements.get('termActionError').hidden, false);
});

test('a failed reload cannot re-expose stale terms through filtering', async () => {
  const view = await render({ reloadFailure: { status: 503, message: '暂不可用' } });
  await view.elements.get('termRows').children[0].children[2].children[0].events.click();
  await tick();
  assert.equal(view.elements.get('termsRetry').hidden, false);
  assert.equal(view.elements.get('termFilter').disabled, true);
  view.elements.get('termFilter').value = '2026';
  view.elements.get('termFilter').events.input();
  assert.equal(view.elements.get('termRows').children.length, 0);
});

test('non-admin staff cannot load term management', async () => {
  const view = await render({ role: 'auditor' });
  assert.deepEqual(view.requests, []);
  assert.equal(view.elements.get('termDenied').hidden, false);
});
