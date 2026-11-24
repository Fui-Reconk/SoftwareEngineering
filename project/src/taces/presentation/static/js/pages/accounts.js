/* 管理员账号：读写走现有账号 API；敏感字段只在提交时发送。 */
(function () {
  'use strict';

  const byId = (id) => document.getElementById(id);
  const workspace = byId('accountWorkspace');
  const denied = byId('accountDenied');
  const sessionEnded = byId('accountSessionEnded');
  const sessionMessage = byId('accountSessionMessage');
  const sessionLogin = byId('accountSessionLogin');
  const rows = byId('accountRows');
  const empty = byId('accountsEmpty');
  const loadingNote = byId('accountsLoading');
  const listError = byId('accountsError');
  const retry = byId('accountsRetry');
  const clearFilters = byId('accountsClearFilters');
  const more = byId('accountsMore');
  const dialog = byId('accountDialog');
  const create = byId('accountCreate');
  const close = byId('accountClose');
  const form = byId('accountForm');
  const fields = byId('accountFields');
  const title = byId('accountFormTitle');
  const displayName = byId('accountDisplayName');
  const username = byId('accountUsername');
  const role = byId('accountRole');
  const status = byId('accountStatus');
  const statusField = byId('accountStatusField');
  const password = byId('accountPassword');
  const passwordLabel = byId('accountPasswordLabel');
  const passwordHint = byId('accountPasswordHint');
  const sessionHint = byId('accountSessionHint');
  const formError = byId('accountFormError');
  const saved = byId('accountSaved');
  const save = byId('accountSave');
  const cancel = byId('accountCancel');
  const PAGE_SIZE = 50;
  const roles = { teacher: '教师', admin: '管理员', auditor: '审计员' };
  let session;
  let selected = null;
  let offset = 0;
  let rowButtons = [];
  let loading = false;
  let saving = false;
  let retryReset = true;
  let loaded = false;
  let hasMore = false;
  let accountItems = [];
  let allPages = null;
  let visibleLimit = PAGE_SIZE;
  let retrySnapshot = false;
  let snapshotReady = false;
  let snapshotFailed = false;
  let snapshotSerial = 0;
  let operationId = 0;
  let authEpoch = 0;
  const tableFilters = window.TacesTableFilters?.create({
    columns: [
      { key: 'name', title: '姓名', button: 'accountNameFilter', value: account => account.display_name || '',
        label: account => account.display_name || '姓名待设置' },
      { key: 'username', title: '职工号 / 账号', button: 'accountUsernameFilter', value: account => account.username },
      { key: 'role', title: '角色', button: 'accountRoleFilter', value: account => account.role,
        label: account => roles[account.role] || account.role },
      { key: 'status', title: '状态', button: 'accountStatusFilter', value: account => String(account.is_active),
        label: account => account.is_active ? '启用' : '停用' },
    ],
    getRows: () => accountItems,
    ensureRows: ensureAllAccounts,
    refreshRows: () => ensureAllAccounts(true),
    onChange: () => { visibleLimit = PAGE_SIZE; renderAccounts(); },
    onClose: () => {
      if (!allPages) return;
      allPages.controller?.abort();
      snapshotSerial++;
      operationId++;
      loading = false;
      loadingNote.hidden = true;
      loadingNote.textContent = '正在加载账号…';
      updateControls();
    },
  });

  function updateControls() {
    const busy = loading || saving;
    fields.disabled = busy;
    create.disabled = busy;
    close.disabled = busy;
    more.disabled = busy;
    retry.disabled = busy;
    clearFilters.disabled = busy;
    rowButtons.forEach((button) => { button.disabled = busy; });
    tableFilters?.setDisabled(busy || !loaded);
  }

  function clearMessages() {
    formError.hidden = true;
    saved.hidden = true;
  }

  function beginCreate() {
    selected = null;
    title.textContent = '新建账号';
    displayName.value = '';
    username.value = '';
    username.readOnly = false;
    role.value = 'teacher';
    status.value = 'true';
    statusField.hidden = true;
    password.value = '';
    password.required = true;
    passwordLabel.textContent = '初始密码';
    passwordHint.textContent = '12–128 个字符。';
    sessionHint.hidden = true;
    save.textContent = '创建账号';
    clearMessages();
  }

  function openCreate() {
    if (loading || saving || !session || session.account.role !== 'admin') return;
    beginCreate();
    dialog.showModal();
    title.focus();
  }

  function beginEdit(account) {
    if (loading || saving) return;
    selected = account;
    title.textContent = '编辑账号';
    displayName.value = account.display_name || '';
    username.value = account.username;
    username.readOnly = false;
    role.value = account.role;
    status.value = String(account.is_active);
    statusField.hidden = false;
    password.value = '';
    password.required = false;
    passwordLabel.textContent = '重置密码';
    passwordHint.textContent = '留空则不修改；填写时须为 12–128 个字符。';
    sessionHint.hidden = false;
    save.textContent = '保存修改';
    clearMessages();
    dialog.showModal();
    title.focus();
  }

  function addRow(account) {
    const row = document.createElement('tr');
    const name = document.createElement('td');
    const accountCell = document.createElement('td');
    const roleCell = document.createElement('td');
    const state = document.createElement('td');
    const actions = document.createElement('td');
    const edit = document.createElement('button');
    name.textContent = account.display_name || '姓名待设置';
    accountCell.textContent = account.username;
    roleCell.textContent = roles[account.role] || account.role;
    state.textContent = account.is_active ? '启用' : '停用';
    state.className = account.is_active ? 'accounts-status active' : 'accounts-status';
    edit.type = 'button';
    edit.className = 'btn';
    edit.textContent = '编辑';
    edit.setAttribute('aria-label', `编辑账号 ${account.username}`);
    edit.addEventListener('click', () => beginEdit(account));
    actions.appendChild(edit);
    row.append(name, accountCell, roleCell, state, actions);
    rows.appendChild(row);
    rowButtons.push(edit);
  }

  function loginAgain() {
    window.location.replace('/login?next=%2Fadmin%2Faccounts');
  }

  async function currentAccountAccess() {
    try {
      const latest = await window.API.get('/api/auth/me');
      if (!latest?.account || latest.account.user_id !== session?.account.user_id) return 401;
      if (latest.account.role !== 'admin') return 403;
      authEpoch++;
      return 200;
    } catch (failure) {
      return failure.status === 401 || failure.status === 403 ? failure.status : 0;
    }
  }

  function renderAccounts() {
    if (!loaded) return;
    const visible = tableFilters ? tableFilters.apply(accountItems) : accountItems;
    rows.textContent = '';
    rowButtons = [];
    if (tableFilters?.hasFilters() && !snapshotReady) {
      empty.hidden = more.hidden = true;
      clearFilters.hidden = !snapshotFailed;
      updateControls();
      return;
    }
    clearFilters.hidden = !(snapshotFailed && tableFilters?.hasFilters());
    visible.slice(0, visibleLimit).forEach(addRow);
    empty.textContent = tableFilters?.hasFilters() ? '没有符合筛选条件的账号。' : '还没有账号。';
    empty.hidden = visible.length !== 0 || (hasMore && tableFilters?.hasFilters());
    more.hidden = visibleLimit >= visible.length && !hasMore;
    updateControls();
  }

  async function ensureAllAccounts(force = false) {
    if (snapshotReady && !force) return;
    if (allPages && allPages.serial === snapshotSerial) return allPages.promise;
    const serial = ++snapshotSerial;
    const operation = ++operationId;
    const authAtStart = authEpoch;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const promise = (async () => {
      loading = true;
      retrySnapshot = true;
      listError.hidden = retry.hidden = true;
      loadingNote.hidden = false;
      updateControls();
      try {
        const result = await window.API.get('/api/admin/accounts/filter-snapshot', controller ? { signal: controller.signal } : undefined);
        if (serial !== snapshotSerial) throw new Error('账号筛选已取消。');
        authEpoch++;
        if (!result || !Array.isArray(result.accounts)) throw new Error('账号筛选数据格式有误，请重试。');
        const collected = result.accounts;
        const seen = new Set();
        collected.forEach(account => {
          if (!account || typeof account.user_id !== 'string' || typeof account.username !== 'string'
              || seen.has(account.user_id)) throw new Error('账号筛选数据格式有误，请重试。');
          seen.add(account.user_id);
        });
        collected.sort((left, right) => left.username < right.username ? -1 : left.username > right.username ? 1 : 0);
        accountItems = collected;
        offset = accountItems.length;
        hasMore = false;
        loaded = true;
        snapshotReady = true;
        snapshotFailed = false;
        retrySnapshot = false;
        renderAccounts();
      } catch (failure) {
        let status = failure.status;
        let authFailure = status === 401 || status === 403;
        if (serial !== snapshotSerial && authFailure && authEpoch !== authAtStart) {
          status = await currentAccountAccess();
          if (status === 200) throw failure;
          authFailure = true;
        }
        if (serial !== snapshotSerial && !authFailure) throw failure;
        if (authFailure) {
          snapshotSerial++;
          operationId++;
          loading = false;
          loadingNote.hidden = true;
        }
        if (authFailure) {
          accountItems = [];
          rows.textContent = '';
          rowButtons = [];
          loaded = false;
          hasMore = false;
          empty.hidden = more.hidden = true;
        }
        if (status === 401) loginAgain();
        else if (status === 403 || (authFailure && status === 0)) {
          workspace.hidden = true;
          denied.textContent = status === 403 ? '当前账号没有管理权限。' : '无法确认账号状态，请刷新页面重试。';
          denied.hidden = false;
        }
        else {
          snapshotFailed = true;
          listError.textContent = failure.message || '账号筛选数据取不到，请重试。';
          listError.hidden = retry.hidden = false;
          renderAccounts();
        }
        updateControls();
        throw failure;
      } finally {
        if (operation === operationId) {
          loading = false;
          loadingNote.hidden = true;
          loadingNote.textContent = '正在加载账号…';
          updateControls();
        }
      }
    })();
    allPages = { serial, promise, controller };
    try { await promise; } finally { if (allPages?.promise === promise) allPages = null; }
  }

  async function loadAccounts(reset) {
    if (loading) return;
    const operation = ++operationId;
    loading = true;
    retrySnapshot = false;
    retryReset = reset;
    listError.hidden = true;
    retry.hidden = true;
    loadingNote.hidden = false;
    if (reset) {
      offset = 0;
      snapshotReady = false;
      snapshotFailed = false;
      loaded = false;
      hasMore = false;
      accountItems = [];
      visibleLimit = PAGE_SIZE;
      rows.textContent = '';
      rowButtons = [];
      empty.hidden = true;
      more.hidden = true;
    }
    updateControls();
    try {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
      const page = await window.API.get(`/api/admin/accounts?${params.toString()}`);
      if (operation !== operationId) return false;
      authEpoch++;
      if (!page || !Array.isArray(page.accounts)) throw new Error('账号列表格式有误，请稍后重试。');
      accountItems.push(...page.accounts);
      offset += page.accounts.length;
      hasMore = page.accounts.length === PAGE_SIZE;
      loaded = true;
      renderAccounts();
      return true;
    } catch (failure) {
      if (operation !== operationId) return false;
      if (failure.status === 401) {
        loginAgain();
        return;
      }
      if (failure.status === 403) {
        accountItems = [];
        rows.textContent = '';
        rowButtons = [];
        loaded = false;
        workspace.hidden = true;
        denied.hidden = false;
        return false;
      }
      listError.textContent = failure.message || '账号列表取不到，请重试。';
      listError.hidden = false;
      more.hidden = true;
      retry.hidden = false;
      return false;
    } finally {
      if (operation === operationId) {
        loading = false;
        loadingNote.hidden = true;
        updateControls();
      }
    }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saving || loading || !dialog.open || !session || session.account.role !== 'admin') return;
    clearMessages();
    let request;
    let editingSelf = false;
    let selfDisabled = false;
    let selfDemoted = false;
    if (selected) {
      const changes = {};
      if (username.value.trim() !== selected.username) changes.username = username.value.trim();
      if (displayName.value.trim() !== (selected.display_name || '')) changes.display_name = displayName.value.trim();
      if (role.value !== selected.role) changes.role = role.value;
      if ((status.value === 'true') !== selected.is_active) changes.is_active = status.value === 'true';
      if (password.value !== '') changes.password = password.value;
      if (Object.keys(changes).length === 0) {
        formError.textContent = '没有需要保存的更改。';
        formError.hidden = false;
        return;
      }
      editingSelf = selected.user_id === session.account.user_id;
      selfDisabled = editingSelf && changes.is_active === false;
      selfDemoted = editingSelf && changes.role !== undefined && changes.role !== 'admin';
      request = () => window.API.patch(`/api/admin/accounts/${encodeURIComponent(selected.user_id)}`, changes);
    } else {
      const payload = { username: username.value.trim(), display_name: displayName.value.trim(), role: role.value, password: password.value };
      request = () => window.API.post('/api/admin/accounts', payload);
    }
    saving = true;
    updateControls();
    let focusAfterSave = false;
    try {
      await request();
      password.value = '';
      if (editingSelf) {
        if (selfDisabled) {
          sessionMessage.textContent = '当前账号已停用，请联系其他管理员重新启用后登录。';
          sessionLogin.textContent = '前往登录';
          sessionLogin.href = '/login';
        } else if (selfDemoted) {
          sessionMessage.textContent = '当前账号的角色已更新，请重新登录。';
          sessionLogin.href = '/login?next=%2Fworkspace';
        }
        dialog.close();
        workspace.hidden = true;
        sessionEnded.hidden = false;
        sessionEnded.focus();
        return;
      }
      const message = selected ? '账号已更新。' : '账号已创建。';
      dialog.close();
      saved.textContent = message;
      saved.hidden = false;
      if (await loadAccounts(true) && tableFilters?.hasFilters()) {
        try { await ensureAllAccounts(); } catch (ignored) { /* 列表中的重试入口保留 */ }
      }
      focusAfterSave = true;
    } catch (failure) {
      if (failure.status === 401) {
        loginAgain();
        return;
      }
      formError.textContent = failure.message || '保存失败，请重试。';
      formError.hidden = false;
    } finally {
      saving = false;
      updateControls();
      if (focusAfterSave) create.focus();
    }
  });

  create.addEventListener('click', openCreate);
  const dismissDialog = () => { if (!saving) dialog.close(); };
  cancel.addEventListener('click', dismissDialog);
  close.addEventListener('click', dismissDialog);
  dialog.addEventListener('cancel', (event) => { if (saving) event.preventDefault(); });
  dialog.addEventListener('close', () => { password.value = ''; });
  more.addEventListener('click', () => {
    const visible = tableFilters ? tableFilters.apply(accountItems) : accountItems;
    visibleLimit += PAGE_SIZE;
    if (visibleLimit - PAGE_SIZE < visible.length) renderAccounts();
    else if (hasMore) return loadAccounts(false);
  });
  clearFilters.addEventListener('click', () => {
    snapshotFailed = false;
    listError.hidden = retry.hidden = clearFilters.hidden = true;
    tableFilters?.clearAll();
  });
  retry.addEventListener('click', async () => {
    if (retrySnapshot) {
      try { await ensureAllAccounts(true); } catch (ignored) { /* 可再次重试 */ }
      return;
    }
    if (await loadAccounts(retryReset) && tableFilters?.hasFilters()) {
      try { await ensureAllAccounts(); } catch (ignored) { /* 可再次重试 */ }
    }
  });

  updateControls();
  window.SHELL.ready.then((result) => {
    if (!result) return;
    session = result;
    if (session.account.role !== 'admin') {
      workspace.hidden = true;
      denied.hidden = false;
      return;
    }
    workspace.hidden = false;
    denied.hidden = true;
    beginCreate();
    return loadAccounts(true);
  }).catch(() => {
    denied.textContent = '账号信息取不到，请刷新后重试。';
    denied.hidden = false;
  });
})();
