/* 表格筛选：同列多选取并集，不同列取交集。 */
(function (root, factory) {
  const filters = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = filters;
  if (root) root.TacesTableFilters = filters;
})(typeof window === 'undefined' ? null : window, function (root) {
  'use strict';

  function normalize(value) {
    return String(value ?? '').replace(/\s+/g, '').toLocaleLowerCase();
  }

  function matchingRows(rows, columns, selections) {
    return rows.filter(row => columns.every(column => {
      const chosen = selections[column.key];
      return !chosen || chosen.size === 0 || chosen.has(String(column.value(row) ?? ''));
    }));
  }

  function matchingOptions(options, query, search = normalize) {
    const needle = search(query);
    return options.filter(option => search(`${option.label} ${option.value}`).includes(needle));
  }

  function create({ columns, getRows, ensureRows = async () => {}, refreshRows = ensureRows, onChange, onClose = () => {} }) {
    const document = root.document;
    const chosen = Object.fromEntries(columns.map(column => [column.key, new Set()]));
    const previousLabels = Object.fromEntries(columns.map(column => [column.key, new Map()]));
    const buttons = new Map(columns.map(column => [column.key, document.getElementById(column.button)]));
    let current = null, ready = false, request = 0, cachedOptions = null;

    function make(tag, id, className) {
      const node = document.createElement(tag);
      if (id) node.id = id;
      if (className) node.className = className;
      return node;
    }
    const panel = make('div', 'tableFilterPanel', 'table-filter-panel');
    panel.hidden = true;
    panel.setAttribute('role', 'dialog');
    const heading = make('div', '', 'table-filter-heading');
    const title = make('strong', 'tableFilterTitle', 'table-filter-title');
    const closeButton = make('button', 'tableFilterClose', 'table-filter-close');
    closeButton.type = 'button'; closeButton.textContent = '关闭';
    closeButton.setAttribute('aria-label', '关闭筛选');
    heading.append(title, closeButton);
    const input = make('input', 'tableFilterSearch', 'input table-filter-search');
    input.type = 'search'; input.autocomplete = 'off'; input.placeholder = '输入内容查找选项';
    const status = make('p', 'tableFilterStatus', 'table-filter-status');
    status.setAttribute('role', 'status');
    const list = make('div', 'tableFilterList', 'table-filter-options');
    list.setAttribute('role', 'group');
    const clear = make('button', 'tableFilterClear', 'table-filter-clear');
    clear.type = 'button'; clear.textContent = '清除本列';
    const refreshButton = make('button', 'tableFilterRefresh', 'table-filter-refresh');
    refreshButton.type = 'button'; refreshButton.textContent = '刷新选项';
    const actions = make('div', '', 'table-filter-actions');
    actions.append(clear, refreshButton);
    panel.append(heading, input, status, list, actions);
    document.body.appendChild(panel);

    function updateButtons() {
      columns.forEach(column => {
        const count = chosen[column.key].size;
        const button = buttons.get(column.key);
        button.classList.toggle('is-active', count > 0);
        button.setAttribute('aria-label', `筛选${column.title}${count ? `，已选${count}项` : ''}`);
      });
    }

    function position(event) {
      if (panel.hidden || !current) return;
      const anchor = buttons.get(current.key).getBoundingClientRect();
      const viewport = root.visualViewport;
      const leftEdge = viewport?.offsetLeft || 0, topEdge = viewport?.offsetTop || 0;
      const width = viewport?.width || root.innerWidth, height = viewport?.height || root.innerHeight;
      const outside = anchor.bottom <= topEdge || anchor.top >= topEdge + height
        || anchor.right <= leftEdge || anchor.left >= leftEdge + width;
      const focused = panel.contains(document.activeElement);
      const viewportChanged = event?.type === 'resize' || (viewport && event?.target === viewport)
        || (viewport && viewport.height + 80 < root.innerHeight);
      if (outside && !(focused && viewportChanged)) { close(); return; }
      const panelWidth = Math.max(0, Math.min(288, width - 16));
      const below = Math.max(0, topEdge + height - anchor.bottom - 8);
      const above = Math.max(0, anchor.top - topEdge - 8);
      const opensUp = below < 240 && above > below;
      const available = Math.max(0, opensUp ? above : below);
      const useViewport = outside || available < 240;
      const panelSpace = useViewport ? Math.max(0, height - 16) : available;
      panel.style.width = `${panelWidth}px`;
      panel.style.maxHeight = `${Math.min(360, panelSpace)}px`;
      const panelHeight = Math.min(panel.getBoundingClientRect().height || 0, panelSpace);
      panel.style.left = `${Math.max(leftEdge + 8, Math.min(anchor.left, leftEdge + width - panelWidth - 8))}px`;
      panel.style.top = `${useViewport ? topEdge + 8
        : opensUp ? Math.max(topEdge + 8, anchor.top - panelHeight - 4) : anchor.bottom + 4}px`;
    }

    function options() {
      if (cachedOptions) return cachedOptions;
      const values = new Map();
      getRows().forEach(row => {
        const value = String(current.value(row) ?? '');
        if (!values.has(value)) values.set(value, {
          value, label: String(current.label ? current.label(row) : value) || '未设置',
        });
      });
      chosen[current.key].forEach(value => {
        if (values.has(value)) previousLabels[current.key].set(value, values.get(value).label);
      });
      chosen[current.key].forEach(value => {
        if (!values.has(value)) values.set(value, {
          value, label: `${previousLabels[current.key].get(value) || value || '未设置'}（当前无匹配）`,
        });
      });
      cachedOptions = [...values.values()];
      return cachedOptions;
    }

    function renderOptions() {
      if (!current || !ready) return;
      list.textContent = '';
      const found = matchingOptions(options(), input.value, current.search || normalize);
      found.forEach(option => {
        const item = make('label', '', 'table-filter-option');
        const checkbox = make('input');
        const label = make('span');
        checkbox.type = 'checkbox'; checkbox.value = option.value;
        checkbox.checked = chosen[current.key].has(option.value);
        label.textContent = option.label;
        checkbox.addEventListener('change', () => {
          if (!current) return;
          if (checkbox.checked) {
            chosen[current.key].add(option.value);
            previousLabels[current.key].set(option.value, option.label.replace(/（当前无匹配）$/, ''));
          } else {
            chosen[current.key].delete(option.value);
            previousLabels[current.key].delete(option.value);
          }
          updateButtons();
          clear.disabled = chosen[current.key].size === 0;
          onChange();
        });
        item.append(checkbox, label);
        list.appendChild(item);
      });
      status.textContent = found.length ? '可选择多个选项' : '没有匹配的选项。';
      clear.disabled = chosen[current.key].size === 0;
      position();
    }

    function close(returnFocus = false) {
      request++;
      const button = current && buttons.get(current.key);
      const wasOpen = Boolean(current && !panel.hidden);
      if (button) button.setAttribute('aria-expanded', 'false');
      panel.hidden = true;
      current = null;
      cachedOptions = null;
      if (wasOpen) onClose();
      if (returnFocus && button) {
        if (button.disabled) document.getElementById('sheet')?.focus();
        else button.focus();
      }
    }

    async function loadOptions(loader) {
      if (!current) return;
      const ticket = ++request;
      ready = false;
      cachedOptions = null;
      input.disabled = true;
      list.textContent = '';
      refreshButton.disabled = true;
      clear.disabled = chosen[current.key].size === 0;
      status.textContent = '正在加载筛选选项…';
      position();
      if (!current) return;
      closeButton.focus();
      try {
        await loader();
        if (ticket !== request) return;
        ready = true;
        input.disabled = false;
        renderOptions();
        input.focus();
      } catch (failure) {
        if (ticket !== request) return;
        status.textContent = failure.message || '选项加载失败，请刷新选项重试。';
        position();
      } finally {
        if (ticket === request) refreshButton.disabled = false;
      }
    }

    async function open(column) {
      if (current === column && !panel.hidden) { close(); return; }
      close();
      current = column;
      panel.hidden = false;
      buttons.get(column.key).setAttribute('aria-expanded', 'true');
      panel.setAttribute('aria-label', `筛选${column.title}`);
      title.textContent = `筛选${column.title}`;
      input.value = '';
      input.setAttribute('aria-label', `查找${column.title}选项`);
      await loadOptions(ensureRows);
    }

    columns.forEach(column => buttons.get(column.key).addEventListener('click', () => open(column)));
    input.addEventListener('input', renderOptions);
    refreshButton.addEventListener('click', () => loadOptions(refreshRows));
    clear.addEventListener('click', () => {
      if (!current || chosen[current.key].size === 0) return;
      chosen[current.key].clear();
      previousLabels[current.key].clear();
      cachedOptions = null;
      updateButtons();
      onChange();
      renderOptions();
    });
    closeButton.addEventListener('click', () => close(true));
    document.addEventListener('pointerdown', event => {
      if (current && !panel.contains(event.target) && !buttons.get(current.key).contains(event.target)) close();
    });
    document.addEventListener('focusin', event => {
      if (current && event.target !== document.body && event.target !== document.documentElement
          && !panel.contains(event.target) && !buttons.get(current.key).contains(event.target)) close();
    });
    document.addEventListener('keydown', event => {
      if (current && event.key === 'Escape') { event.preventDefault(); close(true); }
    });
    document.addEventListener('scroll', position, true);
    root.addEventListener('resize', position);
    root.visualViewport?.addEventListener('resize', position);
    root.visualViewport?.addEventListener('scroll', position);
    updateButtons();

    return {
      apply: rows => matchingRows(rows, columns, chosen),
      hasFilters: () => columns.some(column => chosen[column.key].size > 0),
      selections: () => Object.fromEntries(Object.entries(chosen)
        .filter(([, values]) => values.size).map(([key, values]) => [key, [...values]])),
      clearAll() {
        columns.forEach(column => { chosen[column.key].clear(); previousLabels[column.key].clear(); });
        cachedOptions = null;
        updateButtons();
        onChange();
        renderOptions();
      },
      setDisabled(disabled) { buttons.forEach(button => { button.disabled = disabled; }); },
      refresh() { cachedOptions = null; renderOptions(); },
      close() { close(); },
    };
  }

  return { normalize, matchingRows, matchingOptions, create };
});
