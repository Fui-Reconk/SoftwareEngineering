const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

test('an aborted read passes its signal to fetch and reports cancellation', async () => {
  let received;
  const context = vm.createContext({ window: {}, URLSearchParams,
    document: { querySelector: () => null },
    fetch(route, options) {
      received = options.signal;
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          const error = new Error('aborted'); error.name = 'AbortError'; reject(error);
        });
      });
    },
  });
  vm.runInContext(readFileSync(path.join(__dirname, '../../src/taces/presentation/static/js/api.js'), 'utf8'), context);
  const controller = new AbortController();
  const request = context.window.API.get('/api/admin/audit/filter-snapshot', { signal: controller.signal });
  controller.abort();
  await assert.rejects(request, error => error.code === 'REQUEST_ABORTED');
  assert.equal(received, controller.signal);
});

test('cancellation while reading the response body is not swallowed', async () => {
  const context = vm.createContext({ window: {}, URLSearchParams,
    document: { querySelector: () => null },
    async fetch(route, options) {
      return { ok: true, json() {
        return new Promise((resolve, reject) => {
          options.signal.addEventListener('abort', () => {
            const error = new Error('aborted'); error.name = 'AbortError'; reject(error);
          });
        });
      } };
    },
  });
  vm.runInContext(readFileSync(path.join(__dirname, '../../src/taces/presentation/static/js/api.js'), 'utf8'), context);
  const controller = new AbortController();
  const request = context.window.API.get('/api/admin/audit/filter-snapshot', { signal: controller.signal });
  await new Promise(setImmediate);
  controller.abort();
  await assert.rejects(request, error => error.code === 'REQUEST_ABORTED');
});

test('a read-only label lookup can be cancelled while retaining CSRF', async () => {
  let received;
  const context = vm.createContext({ window: {}, URLSearchParams,
    document: { querySelector: () => ({ content: 'csrf-test' }) },
    fetch(route, options) {
      received = options;
      return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => {
        const error = new Error('aborted'); error.name = 'AbortError'; reject(error);
      }));
    },
  });
  vm.runInContext(readFileSync(path.join(__dirname, '../../src/taces/presentation/static/js/api.js'), 'utf8'), context);
  const controller = new AbortController();
  const request = context.window.API.post('/api/admin/audit/filter-labels', { accounts: [], courses: [] }, { signal: controller.signal });
  controller.abort();
  await assert.rejects(request, error => error.code === 'REQUEST_ABORTED');
  assert.equal(received.headers['X-CSRF-Token'], 'csrf-test');
  assert.equal(received.signal, controller.signal);
});
