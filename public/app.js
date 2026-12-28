'use strict';
/* Cashflow Tracker frontend */
const $ = (s) => document.querySelector(s);
const peso = new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP', minimumFractionDigits: 2 });
const fmt = (n) => peso.format(n || 0);
const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];

const state = {
  month: null,          // 'YYYY-MM'
  tab: 'Expense',       // Income | Expense
  scope: 'month',       // month | all
  search: '',
  allocFilter: '',
  meta: null,
  summary: null,
  txs: [],              // all transactions (client-filtered)
  locations: [],        // cash location names (from /meta)
  breakdown: null,      // cash-on-hand breakdown by location
  editingLoc: null,     // location id being edited (null = adding)
  editingId: null,      // null = adding new
  pendingEntry: null,   // entry awaiting confirmation
  sumCollapsed: localStorage.getItem('cf-sum-collapsed') === '1',
  collapsed: JSON.parse(localStorage.getItem('cf-collapsed') || '{}'),
};

/* ---------- API ---------- */
async function api(path, opts) {
  const res = await fetch('/api' + path, opts);
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    throw new Error(e.error || res.statusText);
  }
  return res.json();
}
const apiJSON = (path, method, body) =>
  api(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/* ---------- loading ---------- */
async function loadMeta() {
  state.meta = await api('/meta');
  state.locations = state.meta.locations || [];
  fillCategorySelects('Expense');
  fillAllocFilter();
  fillLocationSelects();
}
function fillLocationSelects() {
  const sel = $('#entryForm [name=cash_location]');
  if (!sel) return;
  const cur = sel.value;
  sel.innerHTML = '<option value="">— unassigned —</option>';
  for (const n of state.locations) sel.add(new Option(n, n));
  if (cur && state.locations.includes(cur)) sel.value = cur;
}
function fillAllocFilter() {
  const sel = $('#allocFilter');
  const cur = state.allocFilter;
  sel.innerHTML = '<option value="">All alloc categories</option>';
  for (const a of state.meta.allocCategories) sel.add(new Option(a, a));
  if (cur) sel.value = cur; // keep the active filter across reloads (e.g. after adding an item)
}
async function loadSummary() {
  state.summary = await api('/summary?month=' + state.month);
  renderKpis();
  renderSummary();
}
async function loadTxs() {
  state.txs = await api('/transactions');
  renderSheet();
}
async function loadBreakdown() {
  state.breakdown = await api('/cash/breakdown');
  renderBreakdown();
}
async function reloadAll() {
  await Promise.all([loadSummary(), loadTxs(), loadBreakdown()]);
}

/* ---------- month helpers ---------- */
function currentMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
function monthLabel(m) {
  const [y, mo] = m.split('-').map(Number);
  return `${MONTHS[mo - 1]} ${y}`;
}
function shiftMonth(delta) {
  const [y, mo] = state.month.split('-').map(Number);
  const d = new Date(y, mo - 1 + delta, 1);
  state.month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  render();
}
function render() {
  $('#monthLabel').textContent = monthLabel(state.month);
  $('#summaryMonth').textContent = monthLabel(state.month);
  loadSummary();
  renderSheet();
}

/* ---------- KPI cards ---------- */
function renderKpis() {
  const s = state.summary;
  const card = (label, value, cls) => `
    <div class="kpi ${cls}">
      <div class="label">${label}</div>
      <div class="value ${value < 0 ? 'neg' : ''}">${fmt(value)}</div>
    </div>`;
  // Left column: cash on hand on top, then the plan block (budget + budget remaining)
  const left =
    card('Cash on hand (all-time)', s.cashOnHand, s.cashOnHand < 0 ? 'negative' : '') +
    card('Budget this month', s.budget, '') +
    card('Budget remaining', s.budgetRemaining, s.budgetRemaining < 0 ? 'negative' : '');
  // Right column: this month's actuals, top to bottom
  const right =
    card('Income this month', s.income, 'income') +
    card('Saved this month', s.savings || 0, 'saving') +
    card('Expenses this month', s.expenses, 'expense') +
    card('Remaining this month', s.remaining, s.remaining < 0 ? 'negative' : '');
  $('#kpis').innerHTML = `
    <div class="kpi-col">${left}</div>
    <div class="kpi-col">${right}</div>`;
}

/* ---------- cash on hand breakdown ---------- */
function renderBreakdown() {
  const b = state.breakdown;
  if (!b) return;
  const rows = b.locations.map(l => `
    <tr>
      <td>${esc(l.name)}</td>
      <td class="num ${l.balance < 0 ? 'neg' : ''}">${fmt(l.balance)}</td>
      <td class="actions-col row-actions">
        <button title="Rename or edit opening balance" data-editloc="${l.id}">&#9998;</button>
        <button title="Remove location (entries become unassigned)" data-delloc="${l.id}">&#128465;</button>
      </td>
    </tr>`).join('');
  const empty = b.locations.length ? '' :
    `<tr><td colspan="3" class="empty-msg">No locations yet — add one (e.g. Maribank, BPI Savings) and tag entries with it to split the cash on hand.</td></tr>`;
  const unTip = 'Unassigned = ledger cash on hand − location openings.&#10;' +
    'Ledger = opening balance ' + fmt(b.opening) + ' + net of all entries.&#10;' +
    'Location openings total ' + fmt(b.locOpenings) + '.&#10;' +
    'A non-zero value means the ledger and your locations disagree by this amount.';
  const gapNote = Math.abs(b.unassigned) >= 0.005 ? `
    <div class="cash-gap ${b.unassigned < 0 ? 'neg' : 'pos'}">
      Ledger gap ${fmt(b.unassigned)}: locations hold ${fmt(b.locOpenings)} but the ledger
      (opening ${fmt(b.opening)} + net of all entries) explains ${fmt(b.total)}.
      Add the missing entry or correct an opening balance so both agree.
    </div>` : '';
  $('#cashBreakdown').innerHTML = `
    <table class="cash-table">
      <thead><tr><th>Location</th><th class="num">Balance</th><th class="actions-col"></th></tr></thead>
      <tbody>
        ${empty}${rows}
        <tr class="unassigned-row" title="${unTip}">
          <td>Unassigned / opening</td>
          <td class="num ${b.unassigned < 0 ? 'neg' : ''}">${fmt(b.unassigned)}</td><td></td>
        </tr>
        <tr class="total-row" title="Sum of all location balances + unassigned = cash on hand (all-time)">
          <td>= Cash on hand (all-time)</td><td class="num">${fmt(b.total)}</td><td></td>
        </tr>
      </tbody>
    </table>${gapNote}`;
  $('#cashBreakdown').querySelectorAll('[data-editloc]').forEach(btn =>
    btn.addEventListener('click', () => openLocModal(Number(btn.dataset.editloc))));
  $('#cashBreakdown').querySelectorAll('[data-delloc]').forEach(btn =>
    btn.addEventListener('click', () => deleteLoc(Number(btn.dataset.delloc))));
}

function openLocModal(id = null) {
  state.editingLoc = id;
  const l = id && state.breakdown ? state.breakdown.locations.find(x => x.id === id) : null;
  $('#locModalTitle').textContent = l ? `Edit "${l.name}"` : 'Add location';
  $('#locName').value = l ? l.name : '';
  $('#locOpening').value = l ? l.opening : 0;
  $('#locSave').textContent = l ? 'Save changes' : 'Add location';
  $('#locModal').showModal();
  $('#locName').focus();
  $('#locName').select();
}

async function saveLoc() {
  const name = $('#locName').value.trim();
  if (!name) return;
  const opening = Number($('#locOpening').value);
  try {
    if (state.editingLoc) await apiJSON(`/cash/locations/${state.editingLoc}`, 'PUT', { name, opening_balance: opening });
    else await apiJSON('/cash/locations', 'POST', { name, opening_balance: opening });
    $('#locModal').close();
    await loadMeta();        // keeps the entry-form dropdown in sync
    await loadBreakdown();
  } catch (e) { alert(e.message); }
}

async function deleteLoc(id) {
  const l = state.breakdown.locations.find(x => x.id === id);
  if (!l) return;
  if (!confirm(`Remove location "${l.name}"?\nNothing is deleted — its entries simply become unassigned.`)) return;
  try {
    await api('/cash/locations/' + id, { method: 'DELETE' });
    await loadMeta();
    await loadBreakdown();
  } catch (e) { alert(e.message); }
}

/* Whole-table collapse: manual toggle, persisted across reloads. */
function applySummaryCollapse() {
  $('#summaryCard').classList.toggle('sum-collapsed', state.sumCollapsed);
  $('#btnSumToggle').textContent = state.sumCollapsed ? 'Expand' : 'Collapse';
}

/* ---------- monthly summary ---------- */
const GROUP_TITLES = { EMERG: 'EMERGENCIES', NEEDS: 'NEEDS', WANTS: 'WANTS', OTHER: 'UNPLANNED' };

function renderSummary() {
  const s = state.summary;
  const byGroup = { EMERG: [], NEEDS: [], WANTS: [], OTHER: [] };
  for (const r of s.rows) byGroup[r.group].push(r);

  const sectionRow = (label, plan, a15, a30, actual, left, actions = '', group = '') => `
    <tr class="section-row${group ? ' collapsible' : ''}"${group ? ` data-group="${group}"` : ''}>
      <td>${label} ${actions}</td>
      <td class="num">${plan === null ? '—' : fmt(plan)}</td>
      <td class="num">${a15 === null ? '—' : fmt(a15)}</td>
      <td class="num">${a30 === null ? '—' : fmt(a30)}</td>
      <td class="num">${fmt(actual)}</td>
      <td class="num ${left === null ? '' : (left < 0 ? 'neg' : 'pos')}">${left === null ? '—' : fmt(left)}</td>
    </tr>`;

  let html = '';
  // Budget row only — income/expenses/remaining live in the KPI cards above
  let sumP15 = 0, sumP30 = 0;
  for (const r of s.rows) { sumP15 += r.plan15 || 0; sumP30 += r.plan30 || 0; }
  html += sectionRow('BUDGET THIS MONTH', s.budget, sumP15, sumP30, s.expenses, s.budgetRemaining);

  for (const g of ['EMERG', 'NEEDS', 'WANTS', 'OTHER']) {
    const rows = byGroup[g];
    let gPlan = 0, gP15 = 0, gP30 = 0, gActual = 0;
    for (const r of rows) { gPlan += r.plan; gP15 += r.plan15 || 0; gP30 += r.plan30 || 0; gActual += r.actual; }
    const gLeft = g === 'OTHER' ? -gActual : gPlan - gActual;
    const collapsed = !!state.collapsed[g];
    const addBtn = (g === 'NEEDS' || g === 'WANTS' || g === 'EMERG')
      ? `<button class="btn-mini" data-additem="${g}" title="Add an item to this group">+ item</button>` : '';
    const arrow = collapsed ? '&#9656;' : '&#9662;';
    html += sectionRow(`${arrow}&nbsp; ${GROUP_TITLES[g]}`, gPlan, gP15, gP30, gActual, gLeft, addBtn, g);
    if (collapsed) continue;
    for (const r of rows) {
      const del = r.key !== 'others'
        ? `<button class="row-del" data-delitem="${r.key}" title="Remove this row for the month">&times;</button>` : '';
      const rename = r.key !== 'others'
        ? `<button class="row-move" data-edititem="${r.key}" title="Rename this item">&#9998;</button>` : '';
      const splitTip = r.actual15 === null ? '' :
        ` title="Spent: ${fmt(r.spent)}  ·  Saved: ${fmt(r.saved || 0)}  ·  on/before 15th: ${fmt(r.actual15)}  ·  after 15th: ${fmt(r.actual30)}"`;
      const drag = r.key !== 'others' ? ' draggable="true"' : '';
      html += `<tr class="group-child" data-parent="${g}" data-key="${r.key}">
        <td style="padding-left:28px"${drag} data-key="${r.key}"><span class="grip">&#8942;&#8942;</span> ${esc(r.label)} ${rename} ${del}</td>
        <td class="num"><input class="plan-input" type="number" step="0.01" min="0"
             data-key="${r.key}" data-field="plan" value="${r.plan}"></td>
        <td class="num"><input class="plan-input" type="number" step="0.01" min="0"
             data-key="${r.key}" data-field="plan15" value="${r.plan15 || 0}"></td>
        <td class="num"><input class="plan-input" type="number" step="0.01" min="0"
             data-key="${r.key}" data-field="plan30" value="${r.plan30 || 0}"></td>
        <td class="num"${splitTip}>${fmt(r.actual)}</td>
        <td class="num ${r.left < 0 ? 'neg' : 'pos'}">${fmt(r.left)}</td>
      </tr>`;
    }
  }
  $('#summaryBody').innerHTML = html;

  // Collapse/expand group sections
  $('#summaryBody').querySelectorAll('.section-row[data-group]').forEach(row => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('button')) return; // let + item / x work normally
      const g = row.dataset.group;
      state.collapsed[g] = !state.collapsed[g];
      localStorage.setItem('cf-collapsed', JSON.stringify(state.collapsed));
      renderSummary();
    });
  });

  // Plan editing: auto-save all three columns on change
  $('#summaryBody').querySelectorAll('.plan-input').forEach(inp => {
    inp.addEventListener('change', savePlans);
  });
  // Add item buttons
  $('#summaryBody').querySelectorAll('[data-additem]').forEach(btn => {
    btn.addEventListener('click', () => openItemModal(btn.dataset.additem));
  });
  // Remove row buttons
  $('#summaryBody').querySelectorAll('[data-delitem]').forEach(btn => {
    btn.addEventListener('click', () => deleteItem(btn.dataset.delitem));
  });
  // Rename buttons
  $('#summaryBody').querySelectorAll('[data-edititem]').forEach(btn => {
    btn.addEventListener('click', () => {
      const row = state.summary.rows.find(r => r.key === btn.dataset.edititem);
      if (row) openItemModal(row.group, row);
    });
  });
  wireDragAndDrop();
  applySummaryCollapse();
  syncTableOverflow();
}

/* Drag & drop: drag a row by its label onto another row to reorder, or onto a row
   in another group to move the item between EMERGENCIES / NEEDS / WANTS. */
let dragKey = null;
function wireDragAndDrop() {
  $('#summaryBody').querySelectorAll('td[draggable="true"]').forEach(td => {
    td.addEventListener('dragstart', (e) => {
      dragKey = td.dataset.key;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', dragKey);
      td.closest('tr').classList.add('dragging');
    });
    td.addEventListener('dragend', () => {
      dragKey = null;
      for (const tr of $('#summaryBody').querySelectorAll('tr'))
        tr.classList.remove('dragging', 'drop-above', 'drop-below');
    });
  });
  $('#summaryBody').querySelectorAll('tr.group-child').forEach(tr => {
    tr.addEventListener('dragover', (e) => {
      if (!dragKey || tr.dataset.key === dragKey) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const rect = tr.getBoundingClientRect();
      const above = e.clientY < rect.top + rect.height / 2;
      tr.classList.toggle('drop-above', above);
      tr.classList.toggle('drop-below', !above);
    });
    tr.addEventListener('dragleave', () => tr.classList.remove('drop-above', 'drop-below'));
    tr.addEventListener('drop', async (e) => {
      e.preventDefault();
      const above = !tr.classList.contains('drop-below');
      tr.classList.remove('drop-above', 'drop-below');
      const key = dragKey || e.dataTransfer.getData('text/plain');
      dragKey = null;
      if (!key || key === tr.dataset.key) return;
      try {
        await apiJSON('/plans/move', 'PUT', { month: state.month, key, targetKey: tr.dataset.key, before: above });
        await loadSummary();
      } catch (err) { alert(err.message); loadSummary(); }
    });
  });
  // dropping onto a group header appends the row at the end of that group
  $('#summaryBody').querySelectorAll('tr.section-row[data-group]').forEach(row => {
    row.addEventListener('dragover', (e) => {
      if (!dragKey) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      row.classList.add('drop-into');
    });
    row.addEventListener('dragleave', () => row.classList.remove('drop-into'));
    row.addEventListener('drop', async (e) => {
      e.preventDefault();
      row.classList.remove('drop-into');
      const key = dragKey || e.dataTransfer.getData('text/plain');
      dragKey = null;
      if (!key) return;
      try {
        await apiJSON('/plans/move', 'PUT', { month: state.month, key, targetGroup: row.dataset.group });
        await loadSummary();
      } catch (err) { alert(err.message); loadSummary(); }
    });
  });
}

async function savePlans() {
  const plans = {};
  for (const i of $('#summaryBody').querySelectorAll('.plan-input')) {
    const k = i.dataset.key;
    plans[k] = plans[k] || {};
    plans[k][i.dataset.field] = Number(i.value) || 0;
  }
  try {
    await apiJSON('/plans', 'PUT', { month: state.month, plans });
    await loadSummary();
  } catch (e) { alert(e.message); loadSummary(); }
}

function openItemModal(group, row = null) {
  state.itemGroup = group;
  state.renamingKey = row ? row.key : null;
  $('#itemModalTitle').textContent = row ? `Rename "${row.label}"` : `Add item to ${GROUP_TITLES[group]}`;
  $('#itemSave').textContent = row ? 'Rename' : 'Add item';
  $('#itemLabel').value = row ? row.label : '';
  $('#itemModal').showModal();
  $('#itemLabel').focus();
  $('#itemLabel').select();
}

async function addItem() {
  const label = $('#itemLabel').value.trim();
  if (!label) return;
  try {
    if (state.renamingKey) {
      await apiJSON('/plans/items/rename', 'PUT', { month: state.month, key: state.renamingKey, label });
    } else {
      await apiJSON('/plans/items', 'POST', { month: state.month, label, group: state.itemGroup });
    }
    $('#itemModal').close();
    await loadMeta();   // keep the Allocation Category / Fund dropdowns in sync
    await Promise.all([loadSummary(), loadTxs()]); // entries may have been renamed too
  } catch (e) { alert(e.message); }
}

async function deleteItem(key) {
  const row = state.summary.rows.find(r => r.key === key);
  if (!row) return;
  if (!confirm(`Remove "${row.label}" from ${monthLabel(state.month)}?\n(The entry data itself is not deleted.)`)) return;
  try {
    await api('/plans/items?month=' + state.month + '&key=' + encodeURIComponent(key), { method: 'DELETE' });
    await loadSummary();
  } catch (e) { alert(e.message); }
}

/* ---------- data sheets ---------- */
function fillCategorySelects(entryType) {
  const catSel = $('#entryForm [name=category]');
  const allocSel = $('#entryForm [name=alloc_category]');
  catSel.innerHTML = '';
  allocSel.innerHTML = '';
  const isSaving = entryType === 'Saving';
  $('#catLabel').style.display = isSaving ? 'none' : '';
  $('#allocLabel').firstChild.textContent = isSaving ? 'Fund (Allocation Category) ' : 'Allocation Category ';
  const cats = entryType === 'Income' ? state.meta.incomeCategories : state.meta.expenseCategories;
  if (!isSaving) for (const c of cats) catSel.add(new Option(c, c));
  if (isSaving) {
    for (const a of state.meta.allocCategories) allocSel.add(new Option(a, a));
  } else {
    allocSel.add(new Option('—', ''));
    for (const a of state.meta.allocCategories) allocSel.add(new Option(a, a));
  }
}

function filteredTxs() {
  let rows = state.txs.filter(t => t.entry_type === state.tab);
  if (state.scope === 'month') rows = rows.filter(t => t.date.slice(0, 7) === state.month);
  if (state.allocFilter) rows = rows.filter(t => t.alloc_category === state.allocFilter);
  const q = state.search.trim().toLowerCase();
  if (q) rows = rows.filter(t =>
    [t.description, t.category, t.alloc_category, t.cash_location, t.notes].join(' ').toLowerCase().includes(q));
  return rows;
}

function renderSheet() {
  const rows = filteredTxs();
  $('#tabIncome').className = 'tab' + (state.tab === 'Income' ? ' active-income' : '');
  $('#tabExpense').className = 'tab' + (state.tab === 'Expense' ? ' active-expense' : '');
  $('#tabSaving').className = 'tab' + (state.tab === 'Saving' ? ' active-saving' : '');
  if (!rows.length) {
    const extra = (state.allocFilter || state.search.trim()) ? ' matching the filters' : '';
    $('#sheetBody').innerHTML = `<tr><td colspan="7" class="empty-msg">No ${state.tab === 'Saving' ? 'savings' : state.tab.toLowerCase()} entries${state.scope === 'month' ? ' for ' + monthLabel(state.month) : ''}${extra}.</td></tr>`;
    $('#sheetFoot').innerHTML = '';
    syncTableOverflow();
    return;
  }
  $('#sheetBody').innerHTML = rows.map(t => {
    const sign = t.entry_type === 'Income' ? '+' : (t.entry_type === 'Saving' ? '&rarr;' : '&minus;');
    const cls = t.entry_type === 'Income' ? 'amount-income' : (t.entry_type === 'Saving' ? 'amount-saving' : 'amount-expense');
    const allocCell = t.entry_type === 'Saving' ? '&mdash;' : (esc(t.alloc_category) || '&mdash;');
    return `
    <tr data-id="${t.id}">
      <td>${t.date}</td>
      <td class="desc">${esc(t.description)}</td>
      <td>${esc(t.category)}</td>
      <td>${allocCell}</td>
      <td class="num ${cls}">${sign}${fmt(t.amount)}</td>
      <td class="desc">${esc(t.notes)}</td>
      <td class="actions-col row-actions">
        <button title="Edit" data-act="edit" data-id="${t.id}">&#9998;</button>
        <button title="Delete" data-act="del" data-id="${t.id}">&#128465;</button>
      </td>
    </tr>`;
  }).join('');
  const total = rows.reduce((s, t) => s + t.amount, 0);
  $('#sheetFoot').innerHTML = `
    <tr class="total-row">
      <td colspan="4">Total (${rows.length} ${state.scope === 'month' ? 'entries this month' : 'entries, all time'})</td>
      <td class="num">${fmt(total)}</td><td colspan="2"></td>
    </tr>`;
  syncTableOverflow();
}
function esc(s) { const d = document.createElement('div'); d.textContent = s || ''; return d.innerHTML; }

/* ---------- add / edit entry ---------- */
function openEntryModal(tx) {
  state.editingId = tx ? tx.id : null;
  $('#entryModalTitle').textContent = tx ? 'Edit Entry' : 'Add Entry';
  const f = $('#entryForm');
  f.reset();
  const type = tx ? tx.entry_type : 'Expense';
  f.querySelector(`input[name=entry_type][value=${type}]`).checked = true;
  fillCategorySelects(type);
  fillLocationSelects();
  if (tx) {
    f.querySelector('[name=date]').value = tx.date;
    f.querySelector('[name=description]').value = tx.description;
    f.querySelector('[name=category]').value = tx.category;
    f.querySelector('[name=alloc_category]').value = tx.alloc_category;
    f.querySelector('[name=cash_location]').value = tx.cash_location || '';
    f.querySelector('[name=amount]').value = tx.amount;
    f.querySelector('[name=notes]').value = tx.notes;
  } else {
    f.querySelector('[name=date]').value = new Date().toISOString().slice(0, 10);
  }
  $('#entryModal').showModal();
}
function fillCategorySelectsFor(type) {
  fillCategorySelects(type);
}

function entryFromForm() {
  const f = $('#entryForm');
  return {
    entry_type: f.querySelector('input[name=entry_type]:checked').value,
    date: f.querySelector('[name=date]').value,
    description: f.querySelector('[name=description]').value.trim(),
    category: f.querySelector('[name=category]').value,
    alloc_category: f.querySelector('[name=alloc_category]').value,
    amount: Number(f.querySelector('[name=amount]').value),
    notes: f.querySelector('[name=notes]').value.trim(),
    cash_location: f.querySelector('[name=cash_location]').value,
  };
}

function showConfirm(entry) {
  state.pendingEntry = entry;
  $('#confirmTitle').textContent = state.editingId ? 'Confirm changes' : 'Confirm new entry';
  $('#confirmDetails').innerHTML = `
    <dt>Entry Type</dt><dd>${entry.entry_type}</dd>
    <dt>Date</dt><dd>${entry.date}</dd>
    <dt>Description</dt><dd>${esc(entry.description)}</dd>
    <dt>Category</dt><dd>${esc(entry.category)}</dd>
    <dt>Alloc Category</dt><dd>${esc(entry.alloc_category) || '—'}</dd>
    <dt>Location</dt><dd>${esc(entry.cash_location) || '— unassigned —'}</dd>
    <dt>Amount</dt><dd>${fmt(entry.amount)}</dd>`;
  $('#confirmPreview').innerHTML = previewLines(entry).map(l => `<div>${l}</div>`).join('');
  $('#confirmModal').showModal();
}

/* Preview mirrors the Excel "NEW ENTRY" preview cell: impact on the month and cash. */
function previewLines(entry) {
  const s = state.summary;
  const old = state.editingId ? state.txs.find(t => t.id === state.editingId) : null;
  let income = s.income, expenses = s.expenses, savings = s.savings || 0, cash = s.cashOnHand, budgetLeft = s.budgetRemaining;
  if (old) { // remove old entry's effect
    if (old.entry_type === 'Income') { income -= old.amount; cash -= old.amount; }
    else if (old.entry_type === 'Saving') { savings -= old.amount; cash += old.amount; }
    else { expenses -= old.amount; cash += old.amount; budgetLeft += old.amount; }
  }
  const inMonth = entry.date.slice(0, 7) === state.month;
  const lines = [];
  if (entry.entry_type === 'Income') {
    income += entry.amount; cash += entry.amount;
    lines.push(inMonth
      ? `<b>If confirmed:</b> income this month &rarr; <b>${fmt(income)}</b> | cash on hand &rarr; <b>${fmt(cash)}</b>`
      : `<b>If confirmed:</b> entry is in ${monthLabel(entry.date.slice(0, 7))} (not the month shown) | cash on hand &rarr; <b>${fmt(cash)}</b>`);
  } else if (entry.entry_type === 'Saving') {
    savings += entry.amount; cash -= entry.amount;
    lines.push(inMonth
      ? `<b>If confirmed:</b> saved to ${esc(entry.alloc_category)} this month &rarr; <b>${fmt(savings)}</b> | cash on hand &rarr; <b>${fmt(cash)}</b>`
      : `<b>If confirmed:</b> entry is in ${monthLabel(entry.date.slice(0, 7))} (not the month shown) | cash on hand &rarr; <b>${fmt(cash)}</b>`);
  } else {
    expenses += entry.amount; cash -= entry.amount; budgetLeft -= entry.amount;
    lines.push(inMonth
      ? `<b>If confirmed:</b> expenses this month &rarr; <b>${fmt(expenses)}</b> | budget remaining &rarr; <b>${fmt(budgetLeft)}</b>`
      : `<b>If confirmed:</b> entry is in ${monthLabel(entry.date.slice(0, 7))} (not the month shown) | cash on hand &rarr; <b>${fmt(cash)}</b>`);
  }
  lines.push(`Cash on hand (all-time) &rarr; <b>${fmt(cash)}</b>`);
  return lines;
}

async function submitPending() {
  const entry = state.pendingEntry;
  try {
    if (state.editingId) await apiJSON('/transactions/' + state.editingId, 'PUT', entry);
    else await apiJSON('/transactions', 'POST', entry);
    $('#confirmModal').close();
    $('#entryModal').close();
    await reloadAll();
  } catch (e) { alert(e.message); }
}

async function deleteTx(id) {
  const tx = state.txs.find(t => t.id === id);
  if (!tx) return;
  if (!confirm(`Delete this ${tx.entry_type.toLowerCase()} entry?\n\n${tx.date} — ${tx.description} — ${fmt(tx.amount)}`)) return;
  try { await api('/transactions/' + id, { method: 'DELETE' }); await reloadAll(); }
  catch (e) { alert(e.message); }
}

/* ---------- settings ---------- */
function openSettings() {
  $('#setBudget').value = state.meta.budget;
  $('#setOpening').value = state.meta.openingBalance;
  $('#settingsModal').showModal();
}

/* ---------- wiring ---------- */
function wire() {
  $('#prevMonth').onclick = () => shiftMonth(-1);
  $('#nextMonth').onclick = () => shiftMonth(1);
  $('#btnAdd').onclick = () => openEntryModal(null);
  $('#btnSettings').onclick = openSettings;

  $('#tabIncome').onclick = () => { state.tab = 'Income'; renderSheet(); };
  $('#tabExpense').onclick = () => { state.tab = 'Expense'; renderSheet(); };
  $('#tabSaving').onclick = () => { state.tab = 'Saving'; renderSheet(); };
  $('#scopeSel').onchange = (e) => { state.scope = e.target.value; renderSheet(); };
  $('#allocFilter').onchange = (e) => { state.allocFilter = e.target.value; renderSheet(); };
  $('#searchBox').oninput = (e) => { state.search = e.target.value; renderSheet(); };

  $('#sheetBody').onclick = (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    if (btn.dataset.act === 'edit') {
      const tx = state.txs.find(t => t.id === id);
      openEntryModal(tx);
    } else if (btn.dataset.act === 'del') deleteTx(id);
  };

  // Entry modal
  const f = $('#entryForm');
  f.querySelectorAll('input[name=entry_type]').forEach(r =>
    r.addEventListener('change', () => fillCategorySelectsFor(r.value)));
  f.onsubmit = (e) => {
    e.preventDefault();
    showConfirm(entryFromForm());
  };
  $('#entryCancel').onclick = () => $('#entryModal').close();
  $('#confirmCancel').onclick = () => $('#confirmModal').close();
  $('#confirmOk').onclick = submitPending;

  $('#settingsCancel').onclick = () => $('#settingsModal').close();
  $('#itemCancel').onclick = () => $('#itemModal').close();
  $('#itemSave').onclick = addItem;
  $('#itemLabel').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addItem(); } });
  $('#btnAddLoc').onclick = () => openLocModal(null);
  $('#btnSumToggle').onclick = () => {
    state.sumCollapsed = !state.sumCollapsed;
    localStorage.setItem('cf-sum-collapsed', state.sumCollapsed ? '1' : '0');
    applySummaryCollapse();
  };
  $('#locCancel').onclick = () => $('#locModal').close();
  $('#locSave').onclick = saveLoc;
  $('#locName').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveLoc(); } });
  $('#settingsSave').onclick = async () => {
    try {
      await apiJSON('/settings', 'PUT', {
        budget: Number($('#setBudget').value),
        openingBalance: Number($('#setOpening').value),
      });
      $('#settingsModal').close();
      await loadMeta();
      await reloadAll();
    } catch (e) { alert(e.message); }
  };
}

/* ---------- boot ---------- */
/* When a table is wider than its grid column (narrow screens or tight columns),
   mark its wrapper `.can-scroll` so CSS switches it to a horizontal scrollbar -
   keeping every column reachable - and un-pins the sticky header (sticky cannot
   pin inside a scroll container). When the table fits, the wrapper stays `clip`
   so the header pins to the viewport. Measured, not guessed, so it adapts to
   the data and the window size. */
function syncTableOverflow() {
  for (const wrap of document.querySelectorAll('#sheetCard .table-wrap, #summaryCard .table-wrap')) {
    wrap.classList.toggle('can-scroll', wrap.scrollWidth > wrap.clientWidth + 1);
  }
  syncSummaryStack();
}
/* Stack the Monthly Summary full-width between the cash/KPI row and the data
   sheet when its table overflows the two-column layout (i.e. when a horizontal
   scrollbar would appear inside its column). While stacked we do NOT re-check:
   going full-width removes the overflow, and re-checking would flip the layout
   back and forth forever. Window resize clears the class first, so the next
   check re-decides from the two-column geometry. */
function syncSummaryStack() {
  const dash = document.querySelector('.dash');
  if (dash.classList.contains('sum-stacked')) return;
  if (window.matchMedia('(max-width: 900px)').matches) return;
  const wrap = document.querySelector('#summaryCard .table-wrap');
  if (wrap.scrollWidth > wrap.clientWidth + 1) {
    dash.classList.add('sum-stacked');
    syncTableOverflow();   // re-measure both wraps now that the summary is full-width
  }
}
function syncStickyOffset() {
  const root = document.documentElement.style;
  const topbarH = document.querySelector('.topbar').offsetHeight;
  const bar = document.querySelector('#sheetCard .card-head');
  const sumHead = document.querySelector('#summaryCard .card-head');
  // sheet toolbar + summary title bar pin under the top bar;
  // each table's column header pins under its own bar
  root.setProperty('--bar-top', topbarH + 'px');
  root.setProperty('--thead-top', (topbarH + bar.offsetHeight) + 'px');
  root.setProperty('--sum-thead-top', (topbarH + sumHead.offsetHeight) + 'px');
  syncTableOverflow();
}

window.addEventListener('resize', () => {
  document.querySelector('.dash').classList.remove('sum-stacked');  // re-decide from two-column geometry
  syncStickyOffset();
});

(async function boot() {
  state.month = currentMonth();
  wire();
  syncStickyOffset();
  try {
    await loadMeta();
    render();
    await loadTxs();
    await loadBreakdown();
  } catch (e) {
    document.body.insertAdjacentHTML('beforeend',
      `<p style="color:red;padding:20px">Failed to load: ${esc(e.message)}</p>`);
  }
})();