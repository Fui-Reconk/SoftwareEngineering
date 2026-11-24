/* 管理员学期目录：课程数只统计当前课程，历史标签仅供查看。 */
(function () {
  'use strict';

  const el = id => document.getElementById(id);
  const workspace = el('termWorkspace'), denied = el('termDenied');
  const rows = el('termRows'), empty = el('termsEmpty');
  const loadingNote = el('termsLoading'), listError = el('termsError'), retry = el('termsRetry');
  const saved = el('termSaved'), actionError = el('termActionError'), create = el('termCreate');
  const dialog = el('termDialog'), title = el('termDialogTitle'), close = el('termClose');
  const form = el('termForm'), fields = el('termFields'), cancel = el('termCancel');
  const year = el('termYear'), season = el('termSeason'), formError = el('termFormError');
  let entries = [], buttons = [], loaded = false, loading = false, saving = false, deleting = false;

  const validTerm = value => typeof value === 'string' && /^(?!0000)[0-9]{4}[春秋]$/.test(value);
  const countValid = value => Number.isSafeInteger(value) && value >= 0;
  const tableFilters = window.TacesTableFilters?.create({
    columns: [
      { key: 'term', title: '学期', button: 'termNameFilter', value: item => item.term,
        label: item => item.term || '未设置', search: value => String(value).replace(/\s+/g, '').replace(/季/g, '').toLowerCase() },
    ],
    getRows: () => entries,
    refreshRows: async () => { if (!await load()) throw new Error('学期列表未能刷新。'); },
    onChange: render,
  });
  function updateControls() {
    const busy = loading || saving || deleting;
    create.disabled = busy || !loaded;
    tableFilters?.setDisabled(busy || !loaded);
    fields.disabled = busy;
    close.disabled = cancel.disabled = retry.disabled = busy;
    buttons.forEach(item => { item.button.disabled = busy || !loaded || item.blocked; });
  }
  function loginAgain() { window.location.replace('/login?next=%2Fadmin%2Fterms'); }

  function render() {
    if (!loaded) return;
    const visible = tableFilters ? tableFilters.apply(entries) : entries;
    rows.textContent = '';
    buttons = [];
    visible.forEach(item => {
      const row = document.createElement('tr');
      const label = document.createElement('td');
      const count = document.createElement('td');
      const actions = document.createElement('td');
      const remove = document.createElement('button');
      label.textContent = item.term || '未设置';
      count.textContent = `${item.count} 门`;
      remove.type = 'button';
      remove.className = 'btn';
      remove.textContent = '删除';
      remove.setAttribute('aria-label', `删除学期 ${item.term || '未设置'}`);
      const blocked = item.legacy || item.count > 0;
      remove.disabled = blocked;
      remove.addEventListener('click', () => {
        if (blocked || loading || saving || deleting || !loaded) return;
        if (window.confirm(`确定删除学期 ${item.term}？`)) return removeTerm(item.term);
      });
      actions.appendChild(remove);
      if (blocked) {
        const note = document.createElement('span');
        note.className = 'terms-action-note';
        note.textContent = item.legacy ? '历史学期，先调整课程' : '有课程，不可删除';
        actions.appendChild(note);
      }
      row.append(label, count, actions);
      rows.appendChild(row);
      buttons.push({ button: remove, blocked });
    });
    empty.textContent = tableFilters?.hasFilters() ? '没有符合筛选条件的学期。' : '还没有学期，可点击“新建学期”。';
    empty.hidden = visible.length !== 0;
    updateControls();
  }

  async function load() {
    if (loading) return false;
    loading = true;
    loaded = false;
    listError.hidden = true;
    retry.hidden = true;
    loadingNote.hidden = false;
    updateControls();
    try {
      const result = await window.API.get('/api/admin/terms');
      if (!result || !Array.isArray(result.terms) || !result.terms.every(validTerm)
          || !result.course_counts || typeof result.course_counts !== 'object'
          || !result.terms.every(term => countValid(result.course_counts[term]))
          || !Array.isArray(result.legacy_terms) || !result.legacy_terms.every(item =>
            item && typeof item.term === 'string' && countValid(item.course_count))) {
        throw new Error('学期列表格式有误，请重试。');
      }
      entries = result.terms.map(term => ({ term, count: result.course_counts[term], legacy: false }))
        .concat(result.legacy_terms.map(item => ({ term: item.term, count: item.course_count, legacy: true })));
      loaded = true;
      render();
      tableFilters?.refresh();
      return true;
    } catch (failure) {
      if (failure.status === 401) { loginAgain(); return false; }
      rows.textContent = '';
      entries = [];
      buttons = [];
      empty.hidden = true;
      listError.textContent = failure.message || '学期列表取不到，请重试。';
      listError.hidden = false;
      retry.hidden = false;
      return false;
    } finally {
      loading = false;
      loadingNote.hidden = true;
      updateControls();
    }
  }

  async function removeTerm(term) {
    deleting = true;
    saved.hidden = actionError.hidden = true;
    updateControls();
    let reload = false;
    try {
      const result = await window.API.delete(`/api/admin/terms/${encodeURIComponent(term)}`);
      if (!result || result.deleted !== term) throw new Error('删除结果无法确认，请重试。');
      saved.textContent = `已删除 ${term}。`;
      saved.hidden = false;
      reload = true;
    } catch (failure) {
      if (failure.status === 401) { loginAgain(); return; }
      actionError.textContent = failure.status === 0
        ? '暂时无法确认是否删除，请刷新列表后重试。' : failure.message || '删除失败，请稍后重试。';
      actionError.hidden = false;
      reload = failure.status === 0 || failure.status === 409 || failure.status === 404;
    } finally {
      deleting = false;
      if (reload) await load();
      updateControls();
      if (reload && loaded) create.focus();
    }
  }

  create.addEventListener('click', () => {
    if (!loaded || loading || saving || deleting) return;
    year.value = String(new Date().getFullYear());
    season.value = '';
    formError.hidden = true;
    saved.hidden = actionError.hidden = true;
    dialog.showModal();
    title.focus();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!dialog.open || !loaded || loading || saving || deleting) return;
    formError.hidden = true;
    const yearText = year.value.trim(), numericYear = Number(yearText);
    if (!/^[0-9]{1,4}$/.test(yearText) || numericYear < 1 || numericYear > 9999 || !['春', '秋'].includes(season.value)) {
      formError.textContent = '请选择春季或秋季，并填写 1–9999 的年份。';
      formError.hidden = false;
      return;
    }
    saving = true;
    updateControls();
    let refresh = false;
    try {
      const result = await window.API.post('/api/admin/terms', { year: numericYear, season: season.value });
      const expected = `${String(numericYear).padStart(4, '0')}${season.value}`;
      if (!result || result.term !== expected || typeof result.created !== 'boolean') {
        throw new Error('学期结果无法确认，请重试。');
      }
      dialog.close();
      tableFilters?.clearAll();
      saved.textContent = result.created ? `已创建 ${result.term}。` : `${result.term} 已存在。`;
      saved.hidden = false;
      refresh = true;
    } catch (failure) {
      if (failure.status === 401) { loginAgain(); return; }
      formError.textContent = failure.status === 0
        ? '暂时无法确认是否创建成功，可重试。' : failure.message || '创建学期失败，请重试。';
      formError.hidden = false;
    } finally {
      saving = false;
      if (refresh) await load();
      updateControls();
      if (refresh && loaded) create.focus();
    }
  });
  const dismiss = () => { if (!saving) dialog.close(); };
  close.addEventListener('click', dismiss);
  cancel.addEventListener('click', dismiss);
  dialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
  retry.addEventListener('click', load);
  updateControls();
  window.SHELL.ready.then(session => {
    if (!session) return;
    if (session.account.role !== 'admin') { denied.hidden = false; return; }
    workspace.hidden = false;
    return load();
  }).catch(() => { denied.textContent = '账号信息取不到，请刷新后重试。'; denied.hidden = false; });
})();
