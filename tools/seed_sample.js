/* Inserts fictional demo data into an EMPTY database, so you can explore the app.
   Run once after the server has been started at least once (it creates the schema).
   Refuses to run if any transactions already exist. */
'use strict';
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DB = process.argv[2] ? path.resolve(process.argv[2]) : path.join(__dirname, '..', 'data', 'cashflow.db');
const db = new DatabaseSync(DB);

const hasTable = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='transactions'`).get();
if (!hasTable) {
  console.error('Database not initialized yet. Start the server once (start.bat), stop it, then run this script.');
  process.exit(1);
}
const existing = db.prepare('SELECT COUNT(*) c FROM transactions').get().c;
if (existing > 0) {
  console.error(`Database already contains ${existing} transactions — refusing to insert sample data.`);
  process.exit(1);
}

const now = new Date();
const ymd = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const months = [];
for (let i = 1; i >= 0; i--) {
  const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
  months.push({ y: d.getFullYear(), m: d.getMonth() + 1 });
}

const tx = [];
const hasLocCol = db.prepare('PRAGMA table_info(transactions)').all().some(c => c.name === 'cash_location');
const L = (name) => (hasLocCol ? name : '');
const add = (entry_type, mi, day, description, category, alloc_category, amount, notes = '', loc = '') => {
  const { y, m } = months[mi];
  tx.push([entry_type, ymd(y, m, day), description, category, alloc_category, amount, notes, loc]);
};

// demo cash locations so the breakdown section is not empty in the demo
if (hasLocCol) {
  const insLoc = db.prepare('INSERT OR IGNORE INTO cash_locations (name, opening_balance, sort) VALUES (?,?,?)');
  insLoc.run('Demo Bank', 20000, 1);
  insLoc.run('Demo Wallet', 500, 2);
}

for (let mi = 0; mi < 2; mi++) {
  const salary = mi === 0 ? 26000 : 25000;
  // Income
  add('Income', mi, 15, 'Salary (main job)', 'Active Income', '', salary, '', L('Demo Bank'));
  add('Income', mi, 30, 'Salary (side work)', 'Active Income', '', 6500);
  if (mi === 1) add('Income', mi, 10, 'Freelance project', 'Active Income', '', 8000);
  add('Income', mi, 5, 'Dividends', 'Passive Income', '', 1200);
  // Needs
  add('Expense', mi, 5,  'Primary internet', 'Utilities', 'Primary ISP', 1700);
  add('Expense', mi, 20, 'Secondary internet', 'Utilities', 'Secondary ISP', 800);
  add('Expense', mi, 21, 'Electricity bill', 'Utilities', 'Electric Bill', 2000);
  add('Expense', mi, 12, 'Tap water', 'Utilities', 'Water - Tap', 500);
  add('Expense', mi, 12, 'Drinking water', 'Utilities', 'Water - Drinkable', 500);
  add('Expense', mi, 25, 'Monthly tax', 'Utilities', 'Tax', 800);
  add('Expense', mi, 8,  'Tuition fee', 'Child Education', 'Tuition', 2500);
  if (mi === 1) add('Expense', mi, 18, 'Eyeglasses repair', 'Medical Expenses', 'Glasses', 800);
  for (const [day, desc, amt] of [[3, 'Market run', 1250], [11, 'Market run', 980], [19, 'Market run', 1420], [26, 'Market run', 870]])
    add('Expense', mi, day, desc, 'Food', 'Groceries', amt, '', L('Demo Wallet'));
  // Wants
  add('Expense', mi, 3,  'AI subscription', 'Entertainment', 'ChatGPT', 300);
  add('Expense', mi, 10, 'Music lesson', 'Child Education', 'Music Lesson', 1200);
  add('Expense', mi, 28, 'Wants savings transfer', 'My Wants', 'Wants Savings', 2500, '', L('Demo Bank'));
  add('Expense', mi, 28, 'General savings transfer', 'My Wants', 'Savings', 2900, '', L('Demo Bank'));
  // Unplanned / others
  add('Expense', mi, 19, 'ATM withdrawal fee', 'Banking & Financial Fees', 'Others', 18);
  add('Expense', mi, 22, 'Miscellaneous', 'Entertainment', 'Others', 500);
  add('Expense', mi, 26, 'Emergency fix', 'Emergency', 'Emergencies', 1000);
  // Saving-type allocations (not expenses)
  add('Saving', mi, 28, 'Emergency Fund allocation', 'Emergencies', 'Emergencies', 2500);
  add('Saving', mi, 28, 'Wants Savings allocation', 'Wants Savings', 'Wants Savings', 2000);
}

const ins = hasLocCol
  ? db.prepare(`INSERT INTO transactions (entry_type,date,description,category,alloc_category,amount,notes,cash_location)
                VALUES (?,?,?,?,?,?,?,?)`)
  : db.prepare(`INSERT INTO transactions (entry_type,date,description,category,alloc_category,amount,notes)
                VALUES (?,?,?,?,?,?,?)`);
db.exec('BEGIN');
for (const row of tx) ins.run(...(hasLocCol ? row : row.slice(0, 7)));
db.exec('COMMIT');

// sample budget / opening balance only when still at the fresh-install defaults
const get = db.prepare('SELECT value FROM settings WHERE key=?');
const set = db.prepare('UPDATE settings SET value=? WHERE key=? AND value=?');
const legacyBudget = get.get('budget');
const freshBudget = legacyBudget && legacyBudget.value === '0';
set.run('30000', 'budget', '0');
if (freshBudget && db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='monthly_budgets'`).get()) {
  // Fresh install: monthly budgets start at 0 — apply the sample budget to the template and demo months.
  db.prepare('UPDATE monthly_budgets SET budget=? WHERE budget=0').run(30000);
  const insB = db.prepare('INSERT OR IGNORE INTO monthly_budgets (month,budget) VALUES (?,?)');
  if (!db.prepare(`SELECT 1 FROM monthly_budgets WHERE month='template'`).get()) insB.run('template', 30000);
  for (const { y, m } of months) insB.run(`${y}-${String(m).padStart(2, '0')}`, 30000);
}
set.run('50000', 'opening_balance', '0');

const sum = (t) => db.prepare('SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE entry_type=?').get(t).s;
console.log(`Inserted ${tx.length} sample transactions across 2 months.`);
console.log(`Income ${sum('Income').toLocaleString()} | Expenses ${sum('Expense').toLocaleString()} | Savings ${sum('Saving').toLocaleString()}`);
console.log('Sample budget 30,000 and opening balance 50,000 applied (fresh databases only).');
db.close();