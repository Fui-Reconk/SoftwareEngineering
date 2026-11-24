/* 查询留痕：日期和课程由服务端筛选，其余列使用固定范围的分批读取。 */
(function () {
  'use strict';

  const rows = document.getElementById('auditRows');
  const empty = document.getElementById('auditEmpty');
  const loadingNote = document.getElementById('auditLoading');
  const errorNote = document.getElementById('auditError');
  const loadMore = document.getElementById('loadMore');
  const retry = document.getElementById('auditRetry');
  const clearFilters = document.getElementById('auditClearFilters');
  const exportButton = document.getElementById('auditExport');
  const exportStatus = document.getElementById('auditExportStatus');
  const courseFilter = document.getElementById('courseFilter');
  const fromInput = document.getElementById('fromDate');
  const toInput = document.getElementById('toDate');
  const LIMIT = 50;
  let offset = 0, nextOffset = null, version = 0;
  let loading = false, loaded = false, retryKind = 'reset', allPages = null, failed = false;
  let sessionReady = false;
  let exporting = false;
  let session = null;
  let entries = [];
  let visibleLimit = LIMIT;
  let snapshotVersion = -1;
  let snapshotSerial = 0;
  let snapshotFailed = false;
  let operationId = 0;
  let authEpoch = 0;

  function actorLabel(entry) {
    return entry.actor + (entry.actorId ? ` · ${entry.actorId}` : '');
  }
  function actorKey(entry) {
    return entry.actorId ? `account:${entry.actorId}` : `label:${entry.actor}`;
  }
  function targetLabel(entry) {
    const label = entry.accountChange ? `${entry.accountChange.from} → ${entry.accountChange.to}` : entry.target || '-';
    return [label, entry.courseId, entry.targetId].filter(Boolean).join(' · ');
  }
  function targetKey(entry) {
    if (entry.accountChange) return `change:${entry.accountChange.from}\u001f${entry.accountChange.to}\u001f${entry.targetId || ''}`;
    if (entry.courseId) return `course:${entry.courseId}`;
    if (entry.targetId) return `account:${entry.targetId}`;
    return `label:${targetLabel(entry)}`;
  }
  const tableFilters = window.TacesTableFilters?.create({
    columns: [
      { key: 'actor', title: '操作者', button: 'auditActorFilter', value: actorKey, label: actorLabel },
      { key: 'action', title: '动作', button: 'auditActionFilter', value: entry => entry.action },
      { key: 'target', title: '对象', button: 'auditTargetFilter', value: targetKey, label: targetLabel },
      { key: 'cost', title: '消耗 ε', button: 'auditCostFilter', value: entry => String(entry.epsCost || 0) },
    ],
    getRows: () => entries,
    ensureRows: ensureAllEntries,
    refreshRows: () => ensureAllEntries(true),
    onChange: () => { visibleLimit = LIMIT; render(); },
    onClose: () => {
      if (!allPages) return;
      allPages.controller?.abort();
      snapshotSerial++;
      operationId++;
      loading = false;
      loadingNote.hidden = true;
      loadingNote.textContent = '正在加载留痕…';
      updateControls();
    },
  });

  function updateControls() {
    loadMore.disabled = retry.disabled = loading;
    clearFilters.disabled = loading;
    exportButton.disabled = loading || !loaded || exporting;
    tableFilters?.setDisabled(loading || !loaded);
  }

  function render() {
    if (!loaded) return;
    const visible = tableFilters ? tableFilters.apply(entries) : entries;
    rows.textContent = '';
    if (tableFilters?.hasFilters() && snapshotVersion !== version) {
      empty.hidden = loadMore.hidden = true;
      clearFilters.hidden = !snapshotFailed;
      updateControls();
      return;
    }
    clearFilters.hidden = !(snapshotFailed && tableFilters?.hasFilters());
    visible.slice(0, visibleLimit).forEach(entry => {
      const tr = document.createElement('tr');
      const cells = [
        { text: entry.at.replace('T', ' ').slice(0, 16) },
        { text: actorLabel(entry), className: 'audit-identity' },
        { text: entry.action },
        { text: targetLabel(entry), className: 'audit-identity' },
        { text: entry.epsCost ? String(entry.epsCost) : '0', className: 'n num' },
      ];
      cells.forEach(cell => {
        const td = document.createElement('td');
        if (cell.className) td.className = cell.className;
        td.textContent = cell.text;
        tr.appendChild(td);
      });
      rows.appendChild(tr);
    });
    empty.textContent = '没有符合筛选条件的留痕。';
    empty.hidden = visible.length > 0 || (nextOffset !== null && tableFilters?.hasFilters());
    loadMore.hidden = visibleLimit >= visible.length && nextOffset === null;
    updateControls();
  }

  function fillCourses(courses) {
    if (!courses || courseFilter.options.length > 0) return;
    const all = document.createElement('option');
    all.value = '';
    all.textContent = '全部';
    courseFilter.appendChild(all);
    courses.forEach(course => {
      const option = document.createElement('option');
      option.value = course.course_id;
      option.textContent = course.name;
      courseFilter.appendChild(option);
    });
  }

  function queryParams() {
    const params = new URLSearchParams();
    if (courseFilter.value) params.set('course', courseFilter.value);
    if (fromInput.value) params.set('from', fromInput.value);
    if (toInput.value) params.set('to', toInput.value);
    return params;
  }

  async function exportCsv() {
    if (exportButton.disabled) return;
    exporting = true;
    updateControls();
    exportStatus.hidden = false;
    exportStatus.className = 'caption audit-export-status';
    exportStatus.textContent = '正在生成审计 CSV…';
    try {
      const body = Object.fromEntries(queryParams());
      body.columns = tableFilters?.selections() || {};
      const file = await window.API.downloadWithMetadata('/api/admin/audit/export', body);
      const url = window.URL.createObjectURL(file.blob);
      try {
        const link = document.createElement('a');
        link.href = url;
        link.download = file.filename || '审计留痕.csv';
        document.body.appendChild(link);
        link.click();
        link.remove();
      } finally {
        window.setTimeout(() => window.URL.revokeObjectURL(url), 1000);
      }
      exportStatus.textContent = '审计 CSV 已生成。';
    } catch (failure) {
      if (failure.status === 401) showFailure(failure, 'reset');
      exportStatus.className = 'caption audit-export-status form-error';
      exportStatus.textContent = failure.message || '审计导出失败，请重试。';
    } finally {
      exporting = false;
      updateControls();
    }
  }

  async function currentAuditAccess({ signal, isCurrent = () => true } = {}) {
    try {
      const latest = await window.API.get('/api/auth/me', signal ? { signal } : undefined);
      if (!isCurrent()) return null;
      if (!latest?.account || latest.account.user_id !== session?.account.user_id) return 401;
      if (!['admin', 'auditor'].includes(latest.account.role)) return 403;
      const csrf = document.querySelector?.('meta[name="csrf-token"]');
      if (csrf && typeof latest.csrf_token === 'string') csrf.content = latest.csrf_token;
      authEpoch++;
      return 200;
    } catch (failure) {
      if (!isCurrent() || signal?.aborted) return null;
      return failure.status === 401 || failure.status === 403 ? failure.status : 0;
    }
  }

  function showFailure(failure, kind) {
    failed = true;
    retryKind = kind;
    loadMore.hidden = true;
    if (failure.status === 401 || failure.status === 403 || failure.code === 'SESSION_UNVERIFIED') {
      entries = [];
      loaded = false;
      nextOffset = null;
      rows.textContent = '';
      empty.hidden = true;
      clearFilters.hidden = true;
      tableFilters?.close();
    }
    if (failure.status === 401) {
      window.location.replace('/login?next=%2Fadmin%2Faudit');
      return;
    }
    errorNote.textContent = failure.code === 'SESSION_UNVERIFIED' ? '无法确认账号状态，请刷新页面重试。'
      : failure.status === 403 ? '这个账号没有看审计日志的权限。'
      : failure.message || '留痕取不到，请重试。';
    errorNote.hidden = false;
    retry.hidden = failure.status === 403 || failure.code === 'SESSION_UNVERIFIED';
    if (loaded) render();
  }

  async function load(reset) {
    if (!reset && loading) return false;
    const ticket = reset ? ++version : version;
    const operation = ++operationId;
    if (reset) {
      offset = 0;
      nextOffset = null;
      entries = [];
      visibleLimit = LIMIT;
      loaded = false;
      snapshotFailed = false;
      rows.textContent = '';
      empty.hidden = true;
      loadMore.hidden = true;
    }
    loading = true;
    retryKind = reset ? 'reset' : 'more';
    retry.hidden = true;
    errorNote.hidden = true;
    failed = false;
    loadingNote.hidden = false;
    updateControls();
    const params = queryParams();
    params.set('limit', String(LIMIT));
    params.set('offset', String(offset));
    try {
      const page = await window.API.get(`/api/admin/audit?${params.toString()}`);
      if (ticket !== version || operation !== operationId) return false;
      authEpoch++;
      if (!page || !Array.isArray(page.entries) || (page.next != null &&
          (!Number.isSafeInteger(page.next) || page.entries.length === 0 || page.next !== offset + page.entries.length))) {
        throw new Error('留痕分页格式有误。');
      }
      fillCourses(page.courses);
      entries.push(...page.entries);
      offset += page.entries.length;
      nextOffset = page.next ?? null;
      loaded = true;
      render();
      tableFilters?.refresh();
      return true;
    } catch (failure) {
      if (ticket !== version || operation !== operationId) return false;
      showFailure(failure, retryKind);
      return false;
    } finally {
      if (ticket === version && operation === operationId) {
        loading = false;
        loadingNote.hidden = true;
        updateControls();
      }
    }
  }

  async function ensureAllEntries(force = false) {
    if (snapshotVersion === version && !force) return;
    if (allPages && allPages.version === version && allPages.serial === snapshotSerial) return allPages.promise;
    const ticket = version;
    const serial = ++snapshotSerial;
    const operation = ++operationId;
    let authAtRequest = authEpoch;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const promise = (async () => {
      loading = true;
      retryKind = 'snapshot';
      retry.hidden = errorNote.hidden = true;
      failed = false;
      loadingNote.hidden = false;
      updateControls();
      try {
        const params = queryParams(), collected = [];
        let watermark = null, before = null;
        do {
          if (watermark !== null) { params.set('watermark', watermark); params.set('before', before); }
          const query = params.toString();
          authAtRequest = authEpoch;
          const page = await window.API.get(`/api/admin/audit/filter-snapshot${query ? `?${query}` : ''}`,
            controller ? { signal: controller.signal } : undefined);
          if (ticket !== version || serial !== snapshotSerial) throw new Error('留痕筛选已取消。');
          authEpoch++;
          const integer = value => typeof value === 'string' && /^-?[0-9]{1,19}$/.test(value);
          if (!page || !Array.isArray(page.entries) || !integer(page.watermark)
              || (watermark !== null && page.watermark !== watermark)
              || (page.next !== null && (!integer(page.next) || BigInt(page.next) > BigInt(page.watermark)
                || (before !== null && BigInt(page.next) >= BigInt(before))))
              || !page.entries.every(entry => integer(entry.sortMicros) && integer(entry.sortRowid))) {
            throw new Error('留痕快照格式有误。');
          }
          watermark = page.watermark;
          before = page.next;
          collected.push(...page.entries);
          loadingNote.textContent = `正在读取筛选记录（已找到 ${collected.length} 条）…`;
        } while (before !== null);
        const accountWitness = new Map(), courseWitness = new Map();
        collected.forEach(entry => {
          if (entry.actorId && !accountWitness.has(entry.actorId)) accountWitness.set(entry.actorId, entry.sortRowid);
          if (entry.targetId && !accountWitness.has(entry.targetId)) accountWitness.set(entry.targetId, entry.sortRowid);
          if (entry.courseId && !courseWitness.has(entry.courseId)) courseWitness.set(entry.courseId, entry.sortRowid);
        });
        const witnesses = [...new Set([...accountWitness.values(), ...courseWitness.values()])];
        let labels = { accounts: new Map(), courses: new Map() };
        if (witnesses.length) {
          let consistent = false;
          for (let attempt = 0; attempt < 3 && !consistent; attempt++) {
            labels = { accounts: new Map(), courses: new Map() };
            let revision = null;
            consistent = true;
            for (let start = 0; start < witnesses.length; start += 200) {
              const body = { rowids: witnesses.slice(start, start + 200) };
              const lookup = async () => {
                authAtRequest = authEpoch;
                const value = await window.API.post('/api/admin/audit/filter-labels', body,
                  controller ? { signal: controller.signal } : undefined);
                if (ticket !== version || serial !== snapshotSerial) throw new Error('留痕筛选已取消。');
                authEpoch++;
                return value;
              };
              let result;
              try { result = await lookup(); }
              catch (failure) {
                if (failure.code !== 'CSRF_REJECTED') throw failure;
                const status = await currentAuditAccess({ signal: controller?.signal,
                  isCurrent: () => ticket === version && serial === snapshotSerial });
                if (ticket !== version || serial !== snapshotSerial) throw new Error('留痕筛选已取消。');
                if (status !== 200) throw status === 0 ? { code: 'SESSION_UNVERIFIED' } : { status };
                result = await lookup();
              }
              if (!result || typeof result.revision !== 'string' || !/^[a-f0-9]{64}$/.test(result.revision)
                  || !result.accounts || typeof result.accounts !== 'object' || Array.isArray(result.accounts)
                  || !result.courses || typeof result.courses !== 'object' || Array.isArray(result.courses)) {
                throw new Error('留痕筛选名称格式有误。');
              }
              if (revision !== null && revision !== result.revision) { consistent = false; break; }
              revision = result.revision;
              for (const field of ['accounts', 'courses']) {
                for (const [key, value] of Object.entries(result[field])) {
                  if (value !== null && typeof value !== 'string') throw new Error('留痕筛选名称格式有误。');
                  labels[field].set(key, value);
                }
              }
            }
          }
          if (!consistent) throw new Error('账号或课程名称正在变化，请刷新选项重试。');
          if ([...accountWitness.keys()].some(id => !labels.accounts.has(id))
              || [...courseWitness.keys()].some(id => !labels.courses.has(id))) {
            throw new Error('留痕筛选名称不完整，请重试。');
          }
        }
        normalizeSnapshot(collected, labels);
        entries = collected;
        offset = entries.length;
        nextOffset = null;
        loaded = true;
        snapshotVersion = ticket;
        snapshotFailed = false;
        render();
      } catch (failure) {
        let status = failure.status;
        let authFailure = status === 401 || status === 403 || failure.code === 'SESSION_UNVERIFIED';
        const current = ticket === version && serial === snapshotSerial;
        if (!current && authFailure && authEpoch !== authAtRequest) {
          status = await currentAuditAccess();
          if (status === 200) throw failure;
          authFailure = true;
        }
        if (current || authFailure) {
          if (authFailure) {
            snapshotSerial++;
            operationId++;
            loading = false;
            loadingNote.hidden = true;
          }
          snapshotFailed = true;
          showFailure(status === 0 && authFailure ? { code: 'SESSION_UNVERIFIED' }
            : { ...failure, status, message: failure.message }, 'snapshot');
          updateControls();
        }
        throw failure;
      } finally {
        if (ticket === version && operation === operationId) {
          loading = false;
          loadingNote.hidden = true;
          loadingNote.textContent = '正在加载留痕…';
          updateControls();
        }
      }
    })();
    allPages = { version: ticket, serial, promise, controller };
    try { await promise; } finally { if (allPages?.promise === promise) allPages = null; }
  }

  function normalizeSnapshot(items, labels) {
    const { accounts, courses } = labels;
    items.forEach(entry => {
      if (entry.actorId && accounts.has(entry.actorId)) entry.actor = accounts.get(entry.actorId) ?? '历史账号';
      if (entry.courseId && courses.has(entry.courseId)) entry.target = courses.get(entry.courseId);
      else if (entry.targetId && accounts.has(entry.targetId)) entry.target = accounts.get(entry.targetId) ?? '系统';
    });
    items.sort((left, right) => {
      const a = BigInt(left.sortMicros), b = BigInt(right.sortMicros);
      if (a !== b) return a > b ? -1 : 1;
      const c = BigInt(left.sortRowid), d = BigInt(right.sortRowid);
      return c === d ? 0 : c > d ? -1 : 1;
    });
  }

  async function reload() {
    if (!sessionReady) return;
    tableFilters?.close();
    if (await load(true) && tableFilters?.hasFilters()) {
      try { await ensureAllEntries(); } catch (ignored) { /* 保留重试入口 */ }
    }
  }

  loadMore.addEventListener('click', () => {
    const visible = tableFilters ? tableFilters.apply(entries) : entries;
    visibleLimit += LIMIT;
    if (visibleLimit - LIMIT < visible.length) render();
    else if (nextOffset !== null) return load(false);
  });
  clearFilters.addEventListener('click', () => {
    failed = false;
    snapshotFailed = false;
    errorNote.hidden = retry.hidden = clearFilters.hidden = true;
    tableFilters?.clearAll();
  });
  retry.addEventListener('click', async () => {
    if (retryKind === 'snapshot') {
      try { await ensureAllEntries(true); } catch (ignored) { /* 可再次重试 */ }
      return;
    }
    if (await load(retryKind === 'reset') && tableFilters?.hasFilters()) {
      try { await ensureAllEntries(); } catch (ignored) { /* 可再次重试 */ }
    }
  });
  courseFilter.addEventListener('change', reload);
  fromInput.addEventListener('change', reload);
  toInput.addEventListener('change', reload);
  exportButton.addEventListener('click', exportCsv);
  updateControls();
  window.SHELL.ready.then(result => {
    if (!result) return;
    session = result;
    sessionReady = true;
    return load(true);
  });
})();
