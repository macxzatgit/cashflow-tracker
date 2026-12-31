'use strict';
/* Cashflow Tracker — local server: static UI + REST API + SQLite (node:sqlite, zero deps). */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.CASHFLOW_PORT) || 8384;
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const DB_PATH = process.env.CASHFLOW_DB || path.join(DATA_DIR, 'cashflow.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);

db.exec(`
CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('Income','Expense','Saving','Transfer')),
  date TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  alloc_category TEXT NOT NULL DEFAULT '',
  amount REAL NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  cash_location TEXT NOT NULL DEFAULT '',
  to_location TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(date);
CREATE TABLE IF NOT EXISTS monthly_plans (
  month TEXT NOT NULL,
  row_key TEXT NOT NULL,
  label TEXT NOT NULL,
  alloc_match TEXT NOT NULL DEFAULT '',
  grp TEXT NOT NULL,
  sort INTEGER NOT NULL,
  plan_amount REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (month, row_key)
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS categories (name TEXT PRIMARY KEY, kind TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cash_locations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  opening_balance REAL NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS monthly_budgets (
  month TEXT PRIMARY KEY,
  budget REAL NOT NULL DEFAULT 0
);
`);

/* Migration: plan split columns (15th / 30th) added after initial release. */
{
  const cols = db.prepare('PRAGMA table_info(monthly_plans)').all().map(c => c.name);
  if (!cols.includes('plan_15')) db.exec('ALTER TABLE monthly_plans ADD COLUMN plan_15 REAL NOT NULL DEFAULT 0');
  if (!cols.includes('plan_30')) db.exec('ALTER TABLE monthly_plans ADD COLUMN plan_30 REAL NOT NULL DEFAULT 0');
}

/* Migration: "Others" becomes its own row inside the UNPLANNED (OTHER) group;
   rename "Groceries & Others" -> "Groceries" and "OTHER (residual)" -> "UNPLANNED". */
{
  const has = db.prepare(`SELECT 1 FROM monthly_plans WHERE row_key='alloc_others' LIMIT 1`).get();
  if (!has) {
    db.exec(`UPDATE monthly_plans SET label='Groceries' WHERE row_key='groceries'`);
    db.exec(`UPDATE monthly_plans SET label='UNPLANNED' WHERE row_key='others'`);
    db.exec(`INSERT INTO monthly_plans (month,row_key,label,alloc_match,grp,sort,plan_amount,plan_15,plan_30)
             SELECT month,'alloc_others','Others','Others','OTHER',999,0,0,0
             FROM monthly_plans WHERE row_key='groceries'`);
    // normalize sorts per month so display order is stable (EMERG, NEEDS, WANTS, OTHER)
    const months = db.prepare(`SELECT DISTINCT month FROM monthly_plans`).all().map(r => r.month);
    const up = db.prepare('UPDATE monthly_plans SET sort=? WHERE month=? AND row_key=?');
    for (const m of months) {
      let i = 0;
      for (const g of ['EMERG', 'NEEDS', 'WANTS', 'OTHER']) {
        for (const r of db.prepare('SELECT row_key FROM monthly_plans WHERE month=? AND grp=? ORDER BY sort').all(m, g))
          up.run(i++, m, r.row_key);
      }
    }
    console.log('Migrated plans: added "Others" row to UNPLANNED group; renamed Groceries/UNPLANNED labels.');
  }
}

/* Migration: remove the legacy UNPLANNED residual row (unplanned amounts now fold into "Others"). */
{
  const r = db.prepare(`DELETE FROM monthly_plans WHERE row_key='others'`).run();
  if (r.changes) console.log(`Removed ${r.changes} legacy UNPLANNED row(s).`);
}

/* Migration: cash locations — tag entries with where the money sits (bank/wallet/fund). */
{
  const cols = db.prepare('PRAGMA table_info(transactions)').all().map(c => c.name);
  if (!cols.includes('cash_location')) db.exec("ALTER TABLE transactions ADD COLUMN cash_location TEXT NOT NULL DEFAULT ''");
}

/* Migration: rename legacy row key hesha_glasses -> glasses. */
{
  const r = db.prepare(`UPDATE monthly_plans SET row_key='glasses' WHERE row_key='hesha_glasses'`).run();
  if (r.changes) console.log(`Renamed ${r.changes} plan row key(s) hesha_glasses -> glasses.`);
}

/* Migration: add 'Saving' to the entry_type CHECK (requires table recreation). */
{
  const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='transactions'`).get();
  if (row && !row.sql.includes("'Saving'")) {
    db.exec('BEGIN');
    db.exec('ALTER TABLE transactions RENAME TO transactions_legacy');
    db.exec(`CREATE TABLE transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_type TEXT NOT NULL CHECK (entry_type IN ('Income','Expense','Saving')),
      date TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      alloc_category TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
    db.exec(`INSERT INTO transactions (id,entry_type,date,description,category,alloc_category,amount,notes,created_at)
             SELECT id,entry_type,date,description,category,alloc_category,amount,notes,created_at FROM transactions_legacy`);
    db.exec('DROP TABLE transactions_legacy');
    db.exec('CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(date)');
    db.exec('COMMIT');
    console.log('Migrated transactions table: entry_type now supports "Saving".');
  }
}

/* Migration: transfers — add to_location and allow entry_type='Transfer'
   (changing the CHECK constraint requires table recreation). Every existing
   column/row is copied as-is; to_location keeps the destination location. */
{
  const cols = db.prepare('PRAGMA table_info(transactions)').all().map(c => c.name);
  if (!cols.includes('to_location')) db.exec("ALTER TABLE transactions ADD COLUMN to_location TEXT NOT NULL DEFAULT ''");
  const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='transactions'`).get();
  if (row && !row.sql.includes("'Transfer'")) {
    db.exec('BEGIN');
    try {
      db.exec('ALTER TABLE transactions RENAME TO transactions_legacy');
      db.exec(`CREATE TABLE transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_type TEXT NOT NULL CHECK (entry_type IN ('Income','Expense','Saving','Transfer')),
        date TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT '',
        alloc_category TEXT NOT NULL DEFAULT '',
        amount REAL NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        cash_location TEXT NOT NULL DEFAULT '',
        to_location TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
      db.exec(`INSERT INTO transactions (id,entry_type,date,description,category,alloc_category,amount,notes,cash_location,to_location,created_at)
               SELECT id,entry_type,date,description,category,alloc_category,amount,notes,cash_location,to_location,created_at FROM transactions_legacy`);
      db.exec('DROP TABLE transactions_legacy');
      db.exec('CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(date)');
      db.exec('COMMIT');
      console.log('Migrated transactions table: entry_type now supports "Transfer" and stores to_location.');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
}

/* ---- Seed: plan template (mirrors the Excel Monthly Summary rows) ---- */
const PLAN_TEMPLATE = [
  ['emergency_fund',   'Emergency Fund',        'Emergencies',                    'EMERG', 1,  0],
  ['groceries',        'Groceries & Others',    'Groceries',                      'NEEDS', 2,  0],
  ['primary_isp',      'Primary ISP',           'Primary ISP',                    'NEEDS', 3,  0],
  ['secondary_isp',    'Secondary ISP',         'Secondary ISP',                  'NEEDS', 4,  0],
  ['electricity',      'Electricity',           'Electric Bill',                  'NEEDS', 5,  0],
  ['glasses',          'Glasses',               'Glasses',                        'NEEDS', 6,  0],
  ['tax',              'Tax',                   'Tax',                            'NEEDS', 7,  0],
  ['tuition',          'Tuition',               'Tuition',                        'NEEDS', 8,  0],
  ['water_tap',        'Water - Tap',           'Water - Tap',                    'NEEDS', 9,  0],
  ['water_drinkable',  'Water - Drinkable',     'Water - Drinkable',              'NEEDS', 10, 0],
  ['chatgpt',          'ChatGPT',               'ChatGPT',                        'WANTS', 11, 0],
  ['music_lesson',     'Music Lesson',          'Music Lesson',                   'WANTS', 12, 0],
  ['wants_savings',    'Wants Savings',         'Wants Savings',                  'WANTS', 13, 0],
  ['savings',          'Savings',               'Savings',                        'WANTS', 14, 0],
];
{
  const ins = db.prepare('INSERT OR IGNORE INTO monthly_plans (month,row_key,label,alloc_match,grp,sort,plan_amount) VALUES (?,?,?,?,?,?,?)');
  for (const r of PLAN_TEMPLATE) ins.run('template', ...r);
  const setS = db.prepare('INSERT OR IGNORE INTO settings (key,value) VALUES (?,?)');
  setS.run('budget', '0');
  setS.run('opening_balance', '0');
  const setC = db.prepare('INSERT OR IGNORE INTO categories (name,kind) VALUES (?,?)');
  for (const n of ['Active Income', 'Passive Income']) setC.run(n, 'income');
  for (const n of ['Banking & Financial Fees', 'Business Tools', 'Child Education', 'Child Expenses',
    'Debt Repayment', 'Emergency', 'Entertainment', 'Farm Expenses', 'Food', 'Home Maintenance',
    'Household Supplies', 'Medical Expenses', 'My Wants', 'Transportation & Vehicle Expenses', 'Utilities'])
    setC.run(n, 'expense');
}

/* Migration: make future months follow the December 2026 Monthly Summary.
   Copies December's items (with their Plan / 15th / 30th amounts) into the plan
   template, then rebuilds every existing month after December from that template
   so they all match December exactly. Runs once — guarded by a settings flag so
   it never re-runs and clobbers plan edits made later. */
{
  const SOURCE = '2026-12';
  const flag = db.prepare(`SELECT value FROM settings WHERE key='plan_template_source'`).get();
  const hasSource = db.prepare(`SELECT 1 FROM monthly_plans WHERE month=? LIMIT 1`).get(SOURCE);
  if ((!flag || flag.value !== SOURCE) && hasSource) {
    db.exec('BEGIN');
    try {
      // 1. Template <- December (exact: items, labels, groups, order, amounts, splits).
      db.exec(`DELETE FROM monthly_plans WHERE month='template'`);
      db.prepare(`INSERT INTO monthly_plans (month,row_key,label,alloc_match,grp,sort,plan_amount,plan_15,plan_30)
                  SELECT 'template', row_key, label, alloc_match, grp, sort, plan_amount, plan_15, plan_30
                  FROM monthly_plans WHERE month=?`).run(SOURCE);
      // 2. Rebuild every existing month after December from the new template.
      const months = db.prepare(`SELECT DISTINCT month FROM monthly_plans WHERE month>? AND month<>'template'`)
        .all(SOURCE).map(r => r.month);
      const del = db.prepare(`DELETE FROM monthly_plans WHERE month=?`);
      const ins = db.prepare(`INSERT INTO monthly_plans (month,row_key,label,alloc_match,grp,sort,plan_amount,plan_15,plan_30)
                              SELECT ?, row_key, label, alloc_match, grp, sort, plan_amount, plan_15, plan_30 FROM monthly_plans WHERE month='template'`);
      for (const m of months) { del.run(m); ins.run(m); }
      db.prepare(`INSERT INTO settings (key,value) VALUES ('plan_template_source',?)
                  ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(SOURCE);
      db.exec('COMMIT');
      console.log(`Migrated plans: template synced to ${SOURCE}; rebuilt ${months.length} future month(s) to match December.`);
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
}

/* Migration: the legacy "Music Lesson" saving fund belongs to the Hesha Music Lesson
   row. Allocation categories are stored as the plan row's alloc_match key; align the
   legacy value with that row so the saving displays and totals under the right row.
   Runs once, guarded by a settings flag. */
{
  const done = db.prepare(`SELECT value FROM settings WHERE key='migration_music_lesson_fund'`).get();
  if (!done) {
    const target = db.prepare(`SELECT alloc_match FROM monthly_plans WHERE month='template' AND row_key='music_lesson'`).get();
    if (target && target.alloc_match && target.alloc_match !== 'Music Lesson') {
      const r = db.prepare(`UPDATE transactions SET alloc_category=?,
          category=CASE WHEN category='Music Lesson' THEN ? ELSE category END
          WHERE entry_type='Saving' AND alloc_category='Music Lesson'`)
        .run(target.alloc_match, target.alloc_match);
      if (r.changes) console.log(`Migrated ${r.changes} "Music Lesson" saving(s) -> ${target.alloc_match}.`);
    }
    db.prepare(`INSERT INTO settings (key,value) VALUES ('migration_music_lesson_fund','1')
                ON CONFLICT(key) DO UPDATE SET value='1'`).run();
  }
}

/* Migration: per-month budgets (previously one global settings.budget).
   Existing months all inherit the legacy global value once, so nothing changes
   for them; from then on each month's budget is independent. */
{
  const done = db.prepare(`SELECT value FROM settings WHERE key='migration_monthly_budgets'`).get();
  if (!done) {
    const legacyRow = db.prepare(`SELECT value FROM settings WHERE key='budget'`).get();
    const legacy = legacyRow && Number.isFinite(Number(legacyRow.value)) ? Number(legacyRow.value) : 0;
    const months = db.prepare(`SELECT DISTINCT month FROM monthly_plans`).all().map(r => r.month);
    if (!months.includes('template')) months.push('template');
    const ins = db.prepare('INSERT OR IGNORE INTO monthly_budgets (month, budget) VALUES (?,?)');
    for (const m of months) ins.run(m, legacy);
    db.prepare(`INSERT INTO settings (key,value) VALUES ('migration_monthly_budgets','1')
                ON CONFLICT(key) DO UPDATE SET value='1'`).run();
    console.log(`Migrated monthly budgets: ${months.length} month(s) seeded from legacy budget ${legacy}.`);
  }
}

/* ---- helpers ---- */
function getSetting(key, fallback = '0') {
  const r = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  return r ? r.value : fallback;
}
/* Cash on hand = opening balance + income - expenses - savings (all-time). Single source of truth. */
function cashOnHandAllTime() {
  const all = db.prepare(`SELECT entry_type, COALESCE(SUM(amount),0) s FROM transactions GROUP BY entry_type`).all();
  const g = (t) => (all.find(r => r.entry_type === t) || { s: 0 }).s;
  return Number(getSetting('opening_balance')) + g('Income') - g('Expense') - g('Saving');
}
/* Where the cash is: per-location opening + net of its entries; the residual keeps the
   breakdown summing exactly to cash on hand (unassigned opening + untagged entries). */
function cashBreakdown() {
  const locs = db.prepare('SELECT * FROM cash_locations ORDER BY sort, id').all();
  const netStmt = db.prepare(`SELECT COALESCE(SUM(CASE WHEN entry_type='Income' THEN amount ELSE -amount END),0) s
    FROM transactions WHERE cash_location=?`);
  // Transfers store their source in cash_location (handled as an outflow above)
  // and their destination in to_location (added as an inflow here).
  const inStmt = db.prepare(`SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE entry_type='Transfer' AND to_location=?`);
  let sum = 0, taggedNet = 0;
  const locations = locs.map(l => {
    const net = netStmt.get(l.name).s + inStmt.get(l.name).s;
    taggedNet += net;
    const balance = l.opening_balance + net;
    sum += balance;
    return { id: l.id, name: l.name, opening: l.opening_balance, balance };
  });
  const totals = db.prepare(`SELECT entry_type, COALESCE(SUM(amount),0) s FROM transactions GROUP BY entry_type`).all();
  const g = (t) => (totals.find(r => r.entry_type === t) || { s: 0 }).s;
  const netAll = g('Income') - g('Expense') - g('Saving');
  const opening = Number(getSetting('opening_balance'));
  const total = opening + netAll;
  return {
    total, locations, unassigned: total - sum,
    opening, untaggedNet: netAll - taggedNet,
    locOpenings: locs.reduce((a, l) => a + l.opening_balance, 0),
  };
}
function monthBounds(m) {
  const [y, mo] = m.split('-').map(Number);
  const end = mo === 12 ? `${y + 1}-01-01` : `${y}-${String(mo + 1).padStart(2, '0')}-01`;
  return { start: `${m}-01`, end };
}
/* A month's budget is its own row. A brand-new month inherits the nearest earlier
   month's budget (falling back to the template, then 0) and is independent after that. */
function ensureMonthBudget(month) {
  const row = db.prepare('SELECT budget FROM monthly_budgets WHERE month=?').get(month);
  if (row) return row.budget;
  const prev = db.prepare(`SELECT budget FROM monthly_budgets WHERE month<>'template' AND month<? ORDER BY month DESC LIMIT 1`).get(month);
  const tpl = db.prepare(`SELECT budget FROM monthly_budgets WHERE month='template'`).get();
  const fallback = prev ? prev.budget : (tpl ? tpl.budget : 0);
  db.prepare('INSERT OR IGNORE INTO monthly_budgets (month, budget) VALUES (?,?)').run(month, fallback);
  return fallback;
}
function ensureMonthPlans(month) {
  const n = db.prepare('SELECT COUNT(*) c FROM monthly_plans WHERE month=?').get(month).c;
  if (n === 0) {
    // Seed a brand-new month from the template, carrying the full plan setup
    // (Plan total plus the 15th / 30th splits) so it starts identical to the
    // reference month the template was synced from.
    db.prepare(`INSERT INTO monthly_plans (month,row_key,label,alloc_match,grp,sort,plan_amount,plan_15,plan_30)
             SELECT ?, row_key, label, alloc_match, grp, sort, plan_amount, plan_15, plan_30 FROM monthly_plans WHERE month='template'`).run(month);
  }
  ensureMonthBudget(month);
}
function validateTx(body) {
  const t = body || {};
  const entryType = t.entry_type;
  const isTransfer = entryType === 'Transfer';
  if (!['Income', 'Expense', 'Saving', 'Transfer'].includes(entryType))
    throw httpError(400, 'Entry Type must be Income, Expense, Saving or Transfer.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t.date || '')) throw httpError(400, 'Date must be YYYY-MM-DD.');
  const amount = Number(t.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw httpError(400, 'Amount must be a positive number.');
  const alloc = String(t.alloc_category || '').trim();
  if (entryType === 'Saving' && !alloc) throw httpError(400, 'Saving entries need a fund (Allocation Category), e.g. Emergency Fund or Wants Savings.');
  const loc = String(t.cash_location || '').trim();
  const toLoc = String(t.to_location || '').trim();
  const locExists = (name) => !!db.prepare('SELECT 1 FROM cash_locations WHERE name=?').get(name);
  if (isTransfer) {
    if (!loc) throw httpError(400, 'Transfer needs a From location.');
    if (!toLoc) throw httpError(400, 'Transfer needs a To location.');
    if (loc === toLoc) throw httpError(400, 'Transfer To location must be different from the From location.');
    if (!locExists(loc)) throw httpError(400, `Unknown cash location "${loc}". Add the location first.`);
    if (!locExists(toLoc)) throw httpError(400, `Unknown cash location "${toLoc}". Add the location first.`);
  } else if (loc && !locExists(loc)) {
    throw httpError(400, `Unknown cash location "${loc}". Add the location first.`);
  }
  return {
    entry_type: entryType,
    date: t.date,
    description: String(t.description || '').trim(),
    category: isTransfer ? '' : (entryType === 'Saving' ? alloc : String(t.category || '').trim()),
    alloc_category: (entryType === 'Income' || isTransfer) ? '' : alloc,
    amount,
    notes: String(t.notes || '').trim(),
    cash_location: loc,
    to_location: isTransfer ? toLoc : '',
  };
}
function httpError(code, message) { const e = new Error(message); e.code = code; return e; }

function buildSummary(month) {
  ensureMonthPlans(month);
  const { start, end } = monthBounds(month);
  const sumRange = db.prepare(`SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE entry_type=? AND date>=? AND date<?`);
  const income = sumRange.get('Income', start, end).s;
  const expenses = sumRange.get('Expense', start, end).s;
  const savings = sumRange.get('Saving', start, end).s;
  const allTotals = db.prepare(`SELECT entry_type, COALESCE(SUM(amount),0) s FROM transactions GROUP BY entry_type`);
  const all = { Income: 0, Expense: 0, Saving: 0 };
  for (const r of allTotals.all()) all[r.entry_type] = r.s;

  // Per allocation category: expense actuals (legacy + normal), saving actuals, each split by half-month.
  const matchStmt = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN entry_type='Expense' THEN amount END),0) e,
      COALESCE(SUM(CASE WHEN entry_type='Expense' AND CAST(substr(date,9,2) AS INTEGER)<=15 THEN amount ELSE 0 END),0) e15,
      COALESCE(SUM(CASE WHEN entry_type='Saving' THEN amount END),0) s,
      COALESCE(SUM(CASE WHEN entry_type='Saving' AND CAST(substr(date,9,2) AS INTEGER)<=15 THEN amount END),0) s15
    FROM transactions WHERE entry_type IN ('Expense','Saving') AND date>=? AND date<? AND alloc_category=?`);

  const plans = db.prepare('SELECT * FROM monthly_plans WHERE month=? ORDER BY sort').all(month);
  const rows = [];
  for (const p of plans) {
    if (p.row_key === 'others') continue; // legacy residual row: removed by migration, ignore if present
    let spent = 0, spent15 = 0, saved = 0, saved15 = 0;
    if (p.alloc_match) {
      const r = matchStmt.get(start, end, p.alloc_match);
      spent = r.e; spent15 = r.e15; saved = r.s; saved15 = r.s15;
    }
    const actual = spent + saved;
    rows.push({ key: p.row_key, label: p.label, group: p.grp, allocMatch: p.alloc_match,
      plan: p.plan_amount, plan15: p.plan_15, plan30: p.plan_30,
      actual15: spent15 + saved15, actual30: (spent - spent15) + (saved - saved15),
      spent, saved, actual, left: p.plan_amount - actual });
  }
  // Unplanned expenses (alloc category with no plan row) fold into the "Others" row.
  const matchSet = plans.map(p => p.alloc_match).filter(Boolean);
  let unTotal = 0, un15 = 0;
  if (matchSet.length) {
    const ph = matchSet.map(() => '?').join(',');
    const r = db.prepare(`SELECT COALESCE(SUM(amount),0) s,
        COALESCE(SUM(CASE WHEN CAST(substr(date,9,2) AS INTEGER)<=15 THEN amount ELSE 0 END),0) s15
      FROM transactions WHERE entry_type='Expense' AND date>=? AND date<? AND alloc_category NOT IN (${ph})`)
      .get(start, end, ...matchSet);
    unTotal = r.s; un15 = r.s15;
  }
  const otherRow = rows.find(r => r.key === 'alloc_others');
  if (otherRow) {
    otherRow.spent += unTotal; otherRow.actual += unTotal;
    otherRow.actual15 += un15; otherRow.actual30 += (unTotal - un15);
    otherRow.left = otherRow.plan - otherRow.actual;
  } else if (unTotal > 0) {
    rows.push({ key: 'alloc_others', label: 'Others', group: 'OTHER', allocMatch: 'Others', plan: 0,
      plan15: 0, plan30: 0, actual15: un15, actual30: unTotal - un15,
      spent: unTotal, saved: 0, actual: unTotal, left: -unTotal });
  }

  const budget = ensureMonthBudget(month);
  return {
    month, income, expenses, savings, remaining: income - expenses,
    budget, budgetRemaining: budget - expenses,
    cashOnHand: cashOnHandAllTime(),
    allIncome: all.Income, allExpenses: all.Expense, allSavings: all.Saving, rows,
  };
}

/* ---- API ---- */
function handleApi(req, res, url) {
  const p = url.pathname;
  const send = (obj, code = 200) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  const readBody = () => new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e6) reject(httpError(413, 'Body too large')); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(httpError(400, 'Invalid JSON')); } });
    req.on('error', reject);
  });

  (async () => {
    if (p === '/api/meta' && req.method === 'GET') {
      const cats = db.prepare('SELECT name, kind FROM categories ORDER BY name').all();
      return send({
        incomeCategories: cats.filter(c => c.kind === 'income').map(c => c.name),
        expenseCategories: cats.filter(c => c.kind === 'expense').map(c => c.name),
        openingBalance: Number(getSetting('opening_balance')),
        locations: db.prepare('SELECT name FROM cash_locations ORDER BY sort, id').all().map(r => r.name),
      });
    }
    if (p === '/api/settings' && req.method === 'PUT') {
      const b = await readBody();
      const up = db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
      if (b.openingBalance !== undefined) { const v = Number(b.openingBalance); if (!Number.isFinite(v)) throw httpError(400, 'Opening balance must be a number.'); up.run('opening_balance', String(v)); }
      return send({ ok: true, openingBalance: Number(getSetting('opening_balance')) });
    }
    if (p === '/api/budget' && req.method === 'PUT') {
      const b = await readBody();
      if (!/^\d{4}-\d{2}$/.test(b.month || '')) throw httpError(400, 'month must be YYYY-MM.');
      const budget = Number(b.budget);
      if (!Number.isFinite(budget) || budget < 0) throw httpError(400, 'Budget must be a non-negative number.');
      ensureMonthPlans(b.month);
      db.prepare(`INSERT INTO monthly_budgets (month,budget) VALUES (?,?)
                  ON CONFLICT(month) DO UPDATE SET budget=excluded.budget`).run(b.month, budget);
      return send({ ok: true, month: b.month, budget });
    }
    if (p === '/api/summary' && req.method === 'GET') {
      const month = url.searchParams.get('month');
      if (!/^\d{4}-\d{2}$/.test(month || '')) throw httpError(400, 'month must be YYYY-MM.');
      return send(buildSummary(month));
    }
    if (p === '/api/plans' && req.method === 'GET') {
      const month = url.searchParams.get('month');
      if (!/^\d{4}-\d{2}$/.test(month || '')) throw httpError(400, 'month must be YYYY-MM.');
      ensureMonthPlans(month);
      return send(db.prepare('SELECT * FROM monthly_plans WHERE month=? ORDER BY sort').all(month));
    }
    if (p === '/api/plans' && req.method === 'PUT') {
      const b = await readBody();
      if (!/^\d{4}-\d{2}$/.test(b.month || '')) throw httpError(400, 'month must be YYYY-MM.');
      ensureMonthPlans(b.month);
      const get = db.prepare('SELECT plan_amount, plan_15, plan_30 FROM monthly_plans WHERE month=? AND row_key=?');
      const up = db.prepare('UPDATE monthly_plans SET plan_amount=?, plan_15=?, plan_30=? WHERE month=? AND row_key=?');
      const num = (v, name) => { const n = Number(v); if (!Number.isFinite(n) || n < 0) throw httpError(400, `${name} must be a non-negative number.`); return n; };
      for (const [key, val] of Object.entries(b.plans || {})) {
        const cur = get.get(b.month, key);
        if (!cur) throw httpError(404, `Plan row ${key} not found.`);
        const v = (val !== null && typeof val === 'object') ? val : { plan: val };
        const plan = v.plan !== undefined ? num(v.plan, 'Plan') : cur.plan_amount;
        const plan15 = v.plan15 !== undefined ? num(v.plan15, '15th plan') : cur.plan_15;
        const plan30 = v.plan30 !== undefined ? num(v.plan30, '30th plan') : cur.plan_30;
        up.run(plan, plan15, plan30, b.month, key);
      }
      return send({ ok: true });
    }
    if (p === '/api/plans/items' && req.method === 'POST') {
      const b = await readBody();
      if (!/^\d{4}-\d{2}$/.test(b.month || '')) throw httpError(400, 'month must be YYYY-MM.');
      const label = String(b.label || '').trim();
      if (!label) throw httpError(400, 'Item label is required.');
      if (!['EMERG', 'NEEDS', 'WANTS'].includes(b.group)) throw httpError(400, 'group must be EMERG, NEEDS or WANTS.');
      ensureMonthPlans(b.month);
      const dup = db.prepare('SELECT 1 FROM monthly_plans WHERE month=? AND label=?').get(b.month, label);
      if (dup) throw httpError(409, `An item named "${label}" already exists for this month.`);
      const maxSort = db.prepare('SELECT COALESCE(MAX(sort),0) m FROM monthly_plans WHERE month=?').get(b.month).m;
      const key = 'item_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      db.prepare(`INSERT INTO monthly_plans (month,row_key,label,alloc_match,grp,sort,plan_amount,plan_15,plan_30)
                  VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(b.month, key, label, label, b.group, maxSort + 1, Number(b.plan) || 0, Number(b.plan15) || 0, Number(b.plan30) || 0);
      // also seed the template so future months inherit this item (plan amounts start at 0)
      db.prepare(`INSERT OR IGNORE INTO monthly_plans (month,row_key,label,alloc_match,grp,sort,plan_amount,plan_15,plan_30)
                  VALUES ('template',?,?,?,?,100,0,0,0)`).run(key, label, label, b.group);
      return send({ ok: true, key, label, group: b.group }, 201);
    }
    if (p === '/api/plans/move' && req.method === 'PUT') {
      const b = await readBody();
      if (!/^\d{4}-\d{2}$/.test(b.month || '')) throw httpError(400, 'month must be YYYY-MM.');
      const applyMove = (m) => {
        const getR = (k) => db.prepare('SELECT * FROM monthly_plans WHERE month=? AND row_key=?').get(m, k);
        const s = getR(b.key);
        if (!s) throw httpError(404, `Row not found in ${m}.`);
        if (!b.targetKey && !b.targetGroup) throw httpError(400, 'targetKey or targetGroup is required.');
        if (b.targetKey === b.key) return;
        const list = (g) => db.prepare('SELECT row_key FROM monthly_plans WHERE month=? AND grp=? ORDER BY sort').all(m, g).map(r => r.row_key);
        let srcList = list(s.grp).filter(k => k !== b.key);
        let tgtGrp, tgtList;
        if (b.targetKey) {
          const t = getR(b.targetKey);
          if (!t) throw httpError(404, `Target row not found in ${m}.`);
          tgtGrp = t.grp;
          tgtList = list(tgtGrp);
          if (s.grp === tgtGrp) tgtList = tgtList.filter(k => k !== b.key);
          const idx = tgtList.indexOf(b.targetKey);
          tgtList.splice(b.before === false ? idx + 1 : idx, 0, b.key);
        } else {
          tgtGrp = b.targetGroup;
          if (!['EMERG', 'NEEDS', 'WANTS', 'OTHER'].includes(tgtGrp)) throw httpError(400, 'Invalid target group.');
          tgtList = list(tgtGrp);
          if (s.grp === tgtGrp) tgtList = tgtList.filter(k => k !== b.key);
          tgtList.push(b.key); // drop on a group header appends at the end
        }
        if (s.grp !== tgtGrp) db.prepare('UPDATE monthly_plans SET grp=? WHERE month=? AND row_key=?').run(tgtGrp, m, b.key);
        // persist the new per-group order (provisional sorts), then renumber globally
        const up = db.prepare('UPDATE monthly_plans SET sort=? WHERE month=? AND row_key=?');
        tgtList.forEach((k, i) => up.run(i, m, k));
        if (s.grp !== tgtGrp) srcList.forEach((k, i) => up.run(i, m, k));
        let i = 0;
        for (const g of ['EMERG', 'NEEDS', 'WANTS', 'OTHER'])
          for (const r of db.prepare('SELECT row_key FROM monthly_plans WHERE month=? AND grp=? ORDER BY sort').all(m, g))
            up.run(i++, m, r.row_key);
      };
      applyMove(b.month);
      // keep the template in sync so future months inherit the move
      const keysToCheck = b.targetKey ? [b.key, b.targetKey] : [b.key];
      const inTemplate = keysToCheck.every(k => db.prepare(`SELECT 1 FROM monthly_plans WHERE month='template' AND row_key=?`).get(k));
      if (inTemplate) applyMove('template');
      return send({ ok: true });
    }
    if (p === '/api/plans/order' && req.method === 'PUT') {
      const b = await readBody();
      if (!/^\d{4}-\d{2}$/.test(b.month || '') || !Array.isArray(b.order) || !b.order.length)
        throw httpError(400, 'month and a non-empty order array are required.');
      const applyOrder = (targetMonth) => {
        const current = db.prepare('SELECT row_key, sort FROM monthly_plans WHERE month=?').all(targetMonth)
          .filter(r => b.order.includes(r.row_key));
        if (current.length !== b.order.length) throw httpError(404, `Some rows not found for ${targetMonth}.`);
        const slots = current.map(r => r.sort).sort((x, y) => x - y);
        const up = db.prepare('UPDATE monthly_plans SET sort=? WHERE month=? AND row_key=?');
        b.order.forEach((k, i) => up.run(slots[i], targetMonth, k));
      };
      applyOrder(b.month);
      // keep the template in sync so future months inherit the new order
      const hasTemplate = db.prepare(`SELECT 1 FROM monthly_plans WHERE month='template' AND row_key=?`).get(b.order[0]);
      if (hasTemplate) {
        const allInTemplate = b.order.every(k => db.prepare(`SELECT 1 FROM monthly_plans WHERE month='template' AND row_key=?`).get(k));
        if (allInTemplate) applyOrder('template');
      }
      return send({ ok: true });
    }
    if (p === '/api/plans/items/rename' && req.method === 'PUT') {
      const b = await readBody();
      if (!/^\d{4}-\d{2}$/.test(b.month || '')) throw httpError(400, 'month must be YYYY-MM.');
      const label = String(b.label || '').trim();
      if (!label) throw httpError(400, 'Item label is required.');
      const row = db.prepare('SELECT * FROM monthly_plans WHERE month=? AND row_key=?').get(b.month, b.key);
      if (!row) throw httpError(404, 'Plan row not found.');
      if (row.label !== label) {
        const dup = db.prepare('SELECT 1 FROM monthly_plans WHERE month=? AND label=? AND row_key<>?').get(b.month, label, b.key);
        if (dup) throw httpError(409, `An item named "${label}" already exists for this month.`);
      }
      // Labels are display names only; alloc_match is the stable key linking entries
      // to plan rows, so renaming never rewrites transactions.
      db.prepare('UPDATE monthly_plans SET label=? WHERE month=? AND row_key=?').run(label, b.month, b.key);
      db.prepare(`UPDATE monthly_plans SET label=? WHERE month='template' AND row_key=?`).run(label, b.key);
      return send({ ok: true, label });
    }
    if (p === '/api/plans/items' && req.method === 'DELETE') {
      const month = url.searchParams.get('month');
      const key = url.searchParams.get('key');
      if (!/^\d{4}-\d{2}$/.test(month || '') || !key) throw httpError(400, 'month and key are required.');
      if (key === 'others') throw httpError(400, 'The OTHER residual row cannot be removed.');
      const r = db.prepare('DELETE FROM monthly_plans WHERE month=? AND row_key=?').run(month, key);
      if (r.changes === 0) throw httpError(404, 'Plan row not found.');
      return send({ ok: true });
    }
    if (p === '/api/cash/breakdown' && req.method === 'GET') {
      return send(cashBreakdown());
    }
    if (p === '/api/cash/locations' && req.method === 'GET') {
      return send(db.prepare('SELECT * FROM cash_locations ORDER BY sort, id').all());
    }
    if (p === '/api/cash/locations' && req.method === 'POST') {
      const b = await readBody();
      const name = String(b.name || '').trim();
      if (!name) throw httpError(400, 'Location name is required.');
      if (db.prepare('SELECT 1 FROM cash_locations WHERE name=?').get(name))
        throw httpError(409, `A location named "${name}" already exists.`);
      let opening = 0;
      if (b.opening_balance !== undefined && b.opening_balance !== null && b.opening_balance !== '') {
        opening = Number(b.opening_balance);
        if (!Number.isFinite(opening)) throw httpError(400, 'Opening balance must be a number.');
      }
      const sort = db.prepare('SELECT COALESCE(MAX(sort),0) m FROM cash_locations').get().m + 1;
      const r = db.prepare('INSERT INTO cash_locations (name, opening_balance, sort) VALUES (?,?,?)').run(name, opening, sort);
      return send({ ok: true, id: Number(r.lastInsertRowid), name, opening }, 201);
    }
    const ml = p.match(/^\/api\/cash\/locations\/(\d+)$/);
    if (ml && req.method === 'PUT') {
      const id = Number(ml[1]);
      const row = db.prepare('SELECT * FROM cash_locations WHERE id=?').get(id);
      if (!row) throw httpError(404, 'Location not found.');
      const b = await readBody();
      let name = row.name;
      if (b.name !== undefined) {
        name = String(b.name).trim();
        if (!name) throw httpError(400, 'Location name is required.');
        if (db.prepare('SELECT 1 FROM cash_locations WHERE name=? AND id<>?').get(name, id))
          throw httpError(409, `A location named "${name}" already exists.`);
      }
      if (b.opening_balance !== undefined) {
        const v = Number(b.opening_balance);
        if (!Number.isFinite(v)) throw httpError(400, 'Opening balance must be a number.');
        db.prepare('UPDATE cash_locations SET opening_balance=? WHERE id=?').run(v, id);
      }
      if (name !== row.name) {
        // keep past entries (including transfers' From and To) pointed at the renamed location
        db.prepare('UPDATE transactions SET cash_location=? WHERE cash_location=?').run(name, row.name);
        db.prepare('UPDATE transactions SET to_location=? WHERE to_location=?').run(name, row.name);
        db.prepare('UPDATE cash_locations SET name=? WHERE id=?').run(name, id);
      }
      return send({ ok: true, name });
    }
    if (ml && req.method === 'DELETE') {
      const id = Number(ml[1]);
      const row = db.prepare('SELECT * FROM cash_locations WHERE id=?').get(id);
      if (!row) throw httpError(404, 'Location not found.');
      db.prepare('UPDATE transactions SET cash_location=? WHERE cash_location=?').run('', row.name);
      db.prepare('UPDATE transactions SET to_location=? WHERE to_location=?').run('', row.name);
      db.prepare('DELETE FROM cash_locations WHERE id=?').run(id);
      return send({ ok: true });
    }
    if (p === '/api/transactions' && req.method === 'GET') {
      const type = url.searchParams.get('type');
      const month = url.searchParams.get('month');
      let sql = 'SELECT * FROM transactions';
      const args = []; const where = [];
      if (type && ['Income', 'Expense', 'Saving', 'Transfer'].includes(type)) { where.push('entry_type=?'); args.push(type); }
      if (month && /^\d{4}-\d{2}$/.test(month)) { where.push("substr(date,1,7)=?"); args.push(month); }
      if (where.length) sql += ' WHERE ' + where.join(' AND ');
      sql += ' ORDER BY date DESC, id DESC';
      return send(db.prepare(sql).all(...args));
    }
    if (p === '/api/transactions' && req.method === 'POST') {
      const t = validateTx(await readBody());
      const r = db.prepare(`INSERT INTO transactions (entry_type,date,description,category,alloc_category,amount,notes,cash_location,to_location)
                            VALUES (?,?,?,?,?,?,?,?,?)`).run(t.entry_type, t.date, t.description, t.category, t.alloc_category, t.amount, t.notes, t.cash_location, t.to_location);
      return send(db.prepare('SELECT * FROM transactions WHERE id=?').get(r.lastInsertRowid), 201);
    }
    const m = p.match(/^\/api\/transactions\/(\d+)$/);
    if (m && req.method === 'PUT') {
      const id = Number(m[1]);
      const existing = db.prepare('SELECT * FROM transactions WHERE id=?').get(id);
      if (!existing) throw httpError(404, 'Entry not found.');
      const t = validateTx(await readBody());
      db.prepare(`UPDATE transactions SET entry_type=?,date=?,description=?,category=?,alloc_category=?,amount=?,notes=?,cash_location=?,to_location=? WHERE id=?`)
        .run(t.entry_type, t.date, t.description, t.category, t.alloc_category, t.amount, t.notes, t.cash_location, t.to_location, id);
      return send(db.prepare('SELECT * FROM transactions WHERE id=?').get(id));
    }
    if (m && req.method === 'DELETE') {
      const id = Number(m[1]);
      const r = db.prepare('DELETE FROM transactions WHERE id=?').run(id);
      if (r.changes === 0) throw httpError(404, 'Entry not found.');
      return send({ ok: true });
    }
    throw httpError(404, 'Unknown API endpoint.');
  })().catch(e => {
    const code = e.code && e.code >= 400 && e.code <= 599 ? e.code : 500;
    if (code === 500) console.error(e);
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message || 'Server error' }));
  });
}

/* ---- static files ---- */
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
function serveStatic(res, urlPath) {
  let file = urlPath === '/' ? '/index.html' : urlPath;
  const full = path.resolve(PUBLIC_DIR, '.' + file);
  if (!full.startsWith(path.resolve(PUBLIC_DIR))) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(full, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    // no-store: the UI changes often; a cached copy would show stale markup/scripts
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
                         'Cache-Control': 'no-store' });
    res.end(buf);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (url.pathname.startsWith('/api/')) return handleApi(req, res, url);
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  serveStatic(res, url.pathname);
});
if (require.main === module) {
  server.listen(PORT, () => console.log(`Cashflow Tracker running at http://localhost:${PORT}  (data: ${DB_PATH})`));
}
module.exports = { server, db, DB_PATH };