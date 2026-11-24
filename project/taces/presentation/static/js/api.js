/* 页面唯一的取数出口。默认连接真实后端，静态原型调试可手动启用 USE_MOCK。
   mock 的分支和 fetch 的分支返回同一种形状：接口的 data 部分，出错则抛 APIError。 */
window.API = (() => {
  'use strict';

  const USE_MOCK = false;
  const MOCK_LATENCY = 120;

  class APIError extends Error {
    constructor(status, code, message) {
      super(message);
      this.name = 'APIError';
      this.status = status;
      this.code = code;
    }
  }

  function csrfToken() {
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.content : '';
  }

  async function fromMock(path, method, body, options = {}) {
    if (options.signal?.aborted) throw new APIError(0, 'REQUEST_ABORTED', '请求已取消。');
    await new Promise((resolve) => setTimeout(resolve, MOCK_LATENCY));
    if (options.signal?.aborted) throw new APIError(0, 'REQUEST_ABORTED', '请求已取消。');
    // mock 的键是路径本身，查询串单独交给取值函数
    const [route, query] = path.split('?');
    const entry = window.MOCK ? window.MOCK[route] : undefined;
    if (entry === undefined) {
      throw new APIError(404, 'NOT_FOUND', '没有这个接口。');
    }
    const params = new URLSearchParams(query || '');
    const value = typeof entry === 'function' ? entry(body, method, params) : entry;
    if (value && value.__error) {
      throw new APIError(value.__error.status, value.__error.code, value.__error.message);
    }
    return value;
  }

  function attachmentFilename(disposition) {
    const extended = /(?:^|;)\s*filename\*\s*=\s*(?:"([^"]*)"|([^;]*))/i.exec(disposition);
    let name;
    if (extended) {
      const value = (extended[1] ?? extended[2]).trim();
      const encoded = /^UTF-8'[^']*'(.*)$/i.exec(value);
      if (!encoded) return null;
      try { name = decodeURIComponent(encoded[1]); } catch (ignored) { return null; }
    } else {
      const plain = /(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(disposition);
      if (!plain) return null;
      name = plain[1] ?? plain[2];
    }
    if (!name || name.startsWith('.') || !/\.(?:csv|pdf)$/i.test(name)
        || /[\\/:*?"<>|\p{Cc}\p{Cf}\p{Cs}]/u.test(name)) return null;
    return name;
  }

  async function fromServer(path, method, body, binary = false, options = {}) {
    const headers = { 'X-TACES-Request': '1' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    // 学生端的写接口没有会话可绑 CSRF（见 API_CONTRACT.md），没 token 就不发这个头
    const token = csrfToken();
    if (method !== 'GET' && token) headers['X-CSRF-Token'] = token;

    let response;
    try {
      response = await fetch(path, {
        method,
        headers,
        credentials: 'include',
        body: body === undefined ? undefined : JSON.stringify(body),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (cause) {
      if (options.signal?.aborted || cause?.name === 'AbortError') {
        throw new APIError(0, 'REQUEST_ABORTED', '请求已取消。');
      }
      throw new APIError(0, 'NETWORK_ERROR', '连不上服务，检查网络后重试。');
    }

    async function readJson() {
      try { return await response.json(); }
      catch (cause) {
        if (options.signal?.aborted || cause?.name === 'AbortError') {
          throw new APIError(0, 'REQUEST_ABORTED', '请求已取消。');
        }
        return {};
      }
    }

    if (!response.ok) {
      const payload = await readJson();
      const error = payload.error || {};
      throw new APIError(
        response.status,
        error.code || `HTTP_${response.status}`,
        error.message || '请求失败，请稍后重试。',
      );
    }
    if (binary) {
      let blob;
      try { blob = await response.blob(); }
      catch (cause) {
        if (options.signal?.aborted || cause?.name === 'AbortError') {
          throw new APIError(0, 'REQUEST_ABORTED', '请求已取消。');
        }
        throw cause;
      }
      if (binary !== 'metadata') return blob;
      const disposition = response.headers.get('Content-Disposition') || '';
      return { blob, filename: attachmentFilename(disposition) };
    }
    const payload = await readJson();
    return payload.data;
  }

  function request(method, path, body, options) {
    return USE_MOCK ? fromMock(path, method, body, options) : fromServer(path, method, body, false, options);
  }

  return {
    USE_MOCK,
    APIError,
    request,
    get: (path, options) => request('GET', path, undefined, options),
    download: (path) => USE_MOCK
      ? Promise.reject(new APIError(501, 'MOCK_UNAVAILABLE', '模拟模式不支持导出，请连接实际服务。'))
      : fromServer(path, 'GET', undefined, true),
    downloadWithMetadata: (path, body) => USE_MOCK
      ? Promise.reject(new APIError(501, 'MOCK_UNAVAILABLE', '模拟模式不支持导出，请连接实际服务。'))
      : fromServer(path, body === undefined ? 'GET' : 'POST', body, 'metadata'),
    post: (path, body, options) => request('POST', path, body, options),
    patch: (path, body) => request('PATCH', path, body),
    delete: (path) => request('DELETE', path),
  };
})();
