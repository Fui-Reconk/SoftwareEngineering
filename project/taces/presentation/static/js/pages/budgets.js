/* 管理员和审计员从同一账本查看课程预算。 */
(function () {
  'use strict';

  const el = id => document.getElementById(id);
  const rows = el('budgetRows'), refresh = el('budgetRefresh');
  const status = el('budgetStatus'), error = el('budgetError');
  const epsilon = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 6, useGrouping: false });
  let budgets = [];

  const filters = window.TacesTableFilters.create({
    columns: [
      { key: 'course', title: '课程', button: 'budgetCourseFilter', value: item => item.course_id,
        label: item => `${item.name} · ${item.course_id}` },
      { key: 'term', title: '学期', button: 'budgetTermFilter', value: item => item.term,
        label: item => item.term || '未设置', search: value => String(value).replace(/\s+/g, '').replace(/季/g, '').toLowerCase() },
    ],
    getRows: () => budgets,
    refreshRows: load,
    onChange: render,
  });

  function render() {
    const visible = filters.apply(budgets);
    rows.textContent = '';
    visible.forEach(item => {
      const row = document.createElement('tr');
      const course = document.createElement('td');
      course.className = 'budget-course';
      course.textContent = item.name;
      const code = document.createElement('span');
      code.className = 'budget-course-id';
      code.textContent = item.total === null ? `${item.course_id} · 未配置预算` : item.course_id;
      course.appendChild(code);
      const term = document.createElement('td');
      term.textContent = item.term || '未设置';
      row.append(course, term);
      [item.total, item.used, item.remaining].forEach(value => {
        const amount = document.createElement('td');
        amount.className = 'budget-amount';
        amount.textContent = value === null ? '—' : epsilon.format(value);
        row.appendChild(amount);
      });
      rows.appendChild(row);
    });
    status.textContent = budgets.length ? '没有符合筛选条件的课程。' : '暂无课程。';
    status.hidden = visible.length > 0;
  }

  function showError(failure) {
    budgets = [];
    rows.textContent = '';
    status.hidden = true;
    if (failure.status === 401) {
      window.location.replace('/login?next=%2Fadmin%2Fbudgets');
      return;
    }
    error.textContent = failure.status === 403 ? '当前账号无权查看课程预算。'
      : failure.message || '暂时取不到课程预算，请刷新余额重试。';
    error.hidden = false;
  }

  async function load() {
    refresh.disabled = true;
    filters.setDisabled(true);
    error.hidden = true;
    status.textContent = '正在加载课程预算…';
    status.hidden = false;
    try {
      budgets = (await window.API.get('/api/admin/budgets')).budgets;
      render();
      filters.refresh();
      filters.setDisabled(false);
    } catch (failure) {
      showError(failure);
      throw failure;
    } finally {
      refresh.disabled = false;
    }
  }

  refresh.addEventListener('click', () => load().catch(() => {}));
  window.SHELL.ready.then(session => {
    if (session) return load().catch(() => {});
  }).catch(() => showError(new Error('暂时无法确认登录状态，请重新加载页面。')));
})();
