const { matchingRows } = require('../../taces/presentation/static/js/table-filters.js');

function createHarness() {
  let spec, selected = {}, disabled = false;
  const controller = {
    apply: rows => matchingRows(rows, spec.columns, selected),
    hasFilters: () => Object.values(selected).some(values => values.size),
    selections: () => Object.fromEntries(Object.entries(selected)
      .filter(([, values]) => values.size).map(([key, values]) => [key, [...values]])),
    setDisabled(value) { disabled = value; },
    refresh() {},
    close() { spec.onClose?.(); },
    clearAll() { selected = {}; spec.onChange(); },
  };
  return {
    api: { create(value) { spec = value; return controller; } },
    async ensure() { assertReady(); await spec.ensureRows?.(); },
    async refreshData() { assertReady(); await spec.refreshRows?.(); },
    set(key, values) { assertReady(); selected[key] = new Set(values); spec.onChange(); },
    clear() { assertReady(); controller.clearAll(); },
    close() { assertReady(); controller.close(); },
    get disabled() { return disabled; },
    get rows() { assertReady(); return spec.getRows(); },
    options(key) {
      assertReady();
      const column = spec.columns.find(item => item.key === key);
      return spec.getRows().map(row => ({ value: column.value(row), label: column.label ? column.label(row) : column.value(row) }));
    },
  };
  function assertReady() {
    if (!spec) throw new Error('table filters were not initialized');
  }
}

module.exports = { createHarness };
