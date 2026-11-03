const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

test('term deletion sends the current CSRF token and session credentials', async () => {
  const requests = [];
  const context = vm.createContext({ window: {}, URLSearchParams,
    document: { querySelector: () => ({ content: 'csrf-test' }) },
    async fetch(route, options) {
      requests.push({ route, options });
      return { ok: true, async json() { return { data: { deleted: '2027春' } }; } };
    } });
  vm.runInContext(readFileSync(path.join(__dirname, '../../src/taces/presentation/static/js/api.js'), 'utf8'), context);
  const result = await context.window.API.delete('/api/admin/terms/2027%E6%98%A5');
  assert.equal(result.deleted, '2027春');
  assert.equal(requests[0].options.method, 'DELETE');
  assert.equal(requests[0].options.credentials, 'include');
  assert.equal(requests[0].options.headers['X-CSRF-Token'], 'csrf-test');
});
