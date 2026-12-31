# Cashflow Tracker

A local, self-hosted expense & income tracker. Plain HTML/CSS/JavaScript frontend,
Node.js backend using only built-in modules (`node:http`, `node:sqlite`) — **zero npm
dependencies** — and a single SQLite file for all your data. Everything stays on your
machine; nothing is sent anywhere.

## Quick start

```bat
start.bat
```

That starts the server on http://localhost:8384 and opens your browser. (Or run
`node server.js` manually.) The database is created automatically on first run at
`data/cashflow.db`.

The server runs **in that terminal window** — closing the window stops it; nothing
lingers in the background. If you launch it again while it is already running,
`start.bat` simply reuses the existing instance instead of crashing.

### Optional: demo data

To explore the app with example entries instead of an empty database:

1. Start the server once (so the schema and default plan rows are created), then stop it.
2. Run `node tools/seed_sample.js` — it fills two months of fictional income,
   expenses, savings allocations and a sample budget.
3. Start the server again.

The seeder refuses to run if the database already contains transactions, so it can
never overwrite real data.

## Features

- **Add income / expenses / savings allocations / transfers** with a confirmation
  dialog that previews the impact on the month, cash on hand and locations before
  saving.
  - *Income* and *Expense* affect expenses/budget as expected.
  - *Saving* records "when did I move money into Emergency Fund / Wants Savings /
    Savings": it reduces cash on hand but does **not** count as an expense.
  - *Transfer* moves money between two cash locations (From → To): the source
    location goes down, the destination goes up, and cash on hand, budget and the
    Monthly Summary stay unchanged. From and To are required and must differ.
- **Monthly Summary** — a Plan vs Actual table grouped into EMERGENCIES / NEEDS /
  WANTS / UNPLANNED with editable **Plan**, **15th** and **30th** columns (plan when
  you will pay in each half of the month), computed **Actual** (hover to see the
  real date split and the spent/saved breakdown) and **Left**.
  - Drag any row to reorder it, or drop it onto another group to move it.
  - Add your own items to any group; rename or remove them. Every future month
    starts from a shared template — currently a full copy of the December 2026
    summary (items, order and Plan / 15th / 30th amounts) — and each month's
    numbers stay independently editable from there on.
  - The **BUDGET THIS MONTH** row's **Plan** cell is that month's budget: edit it
    directly and it auto-saves for this month only. A brand-new month inherits
    the latest earlier month's budget and is independent after that.
  - Expenses whose allocation category has no plan row are folded into the
    UNPLANNED → **Others** row, so every peso is itemized.
  - The Monthly Summary rows are the single source of truth for categories: the
    **Category** (Expense) and **Fund** (Saving) dropdowns, sheet labels, filter
    and confirmation dialogs all use the row labels for the month being viewed.
    Each entry stores the row's stable matching key, so renaming a row updates
    every label without touching entries. The legacy expense-category list is no
    longer shown in the entry form, sheets or search; Income keeps its own
    income Category (Active Income / Passive Income).
- **Cash on hand breakdown** — the top-left panel of the dashboard showing where
  the money sits: add locations (e.g. Maribank, BPI Savings),
  give each an opening balance, and tag entries with a location. Each location's
  balance = opening + income − expenses − savings − transfers out + transfers in;
  an *Unassigned / opening* row absorbs the rest so the chips always sum exactly
  to the Cash on hand KPI. Transfer balances update automatically when saved,
  edited or deleted. Renaming a location updates entries on both transfer sides;
  removing a location never deletes entries — they become unassigned.
- **Data sheets** — separate Income / Expenses / Savings / Transfer tabs with
  every encoded entry, month/all-time scope, search, edit and delete. All four
  tabs share the same columns — Date, Description, **Category**, **Location**,
  Amount, Notes: Income shows its income category, Expenses and Savings show the
  Monthly Summary category/fund label of the entry, and Transfers show `From → To`
  in Location with Category `—` and a blue `⇄` amount. The toolbar filter follows
  the active sheet: category on Expenses, fund on Savings, hidden on Income and
  Transfer.
- **KPI cards** — the middle panel of the dashboard: cash on hand (all-time),
  saved all-time (hover or focus it for the breakdown by location), budget,
  budget remaining, income, saved this month, expenses and remaining this month.
- **Dashboard layout** — full-width top bar; a two-column grid: the left column
  holds Cash on hand and the KPI cards side by side on top, with the
  Income / Expenses / Savings table below them; the Monthly Summary is a tall
  right column beside it. The left column is only as tall as its own content,
  so a short Income/Savings table no longer leaves dead space under it. Stacks
  to one column below 900px. The sheet toolbar and its column-header row — and
  the Monthly Summary header — stay pinned under the top bar while you scroll.
  When a table is wider than its grid column (narrow screens), it scrolls
  horizontally within that column so every entry stays reachable. If the
  Monthly Summary itself cannot fit its right column (a horizontal scrollbar
  would show inside it), the dashboard switches to a stacked arrangement: the
  summary spans the full width between the cash/KPI row and the data sheet
  (re-checked on window resize).
- Settings (gear button) for the opening cash balance. Each month's budget is set
  on its Monthly Summary (the BUDGET THIS MONTH row).

## Project layout

```
server.js            Node server: static UI + REST API + SQLite (schema auto-migrates)
start.bat            Launch server and open the browser
public/              Frontend (index.html, styles.css, app.js)
data/cashflow.db     Your database (git-ignored)
tools/seed_sample.js Insert fictional demo data (only into an empty database)
tools/import_excel.py  Private one-off importer (git-ignored)
```

## API (all JSON, on localhost:8384)

| Method & path | Purpose |
|---|---|
| `GET /api/meta` | income/expense categories, opening balance, locations |
| `GET /api/summary?month=YYYY-MM` | KPI totals (including that month's budget) + plan-vs-actual rows (each row carries its label and stable allocation key) |
| `PUT /api/budget` | set a month's budget (`month`, `budget`) |
| `GET /api/cash/breakdown` | cash on hand split by location (+ unassigned residual) |
| `GET/POST /api/cash/locations` | list / add cash locations (name, opening balance) |
| `PUT/DELETE /api/cash/locations/:id` | rename (entries, including transfer From/To, follow) / set opening / remove (entries unassigned) |
| `GET/PUT /api/plans?month=` | read / update the month's plan amounts |
| `POST /api/plans/items` | add a custom row to a group |
| `PUT /api/plans/items/rename` | rename a row (display labels update everywhere; entries stay linked) |
| `DELETE /api/plans/items?month=&key=` | remove a row for the month |
| `PUT /api/plans/move` | drag-and-drop reorder / move between groups |
| `GET/POST /api/transactions` | list / create entries (`type=Income\|Expense\|Saving\|Transfer`, `month=`; transfers use `cash_location` as From and `to_location` as To) |
| `PUT/DELETE /api/transactions/:id` | edit / delete an entry |
| `PUT /api/settings` | opening balance |

## Notes

- The server binds to all interfaces, so other devices on your LAN can use it
  (`http://<your-pc-ip>:8384`) while it is running.
- To keep it running constantly: put a shortcut to `start.bat` in your Startup
  folder (`Win+R` → `shell:startup`), or create a Task Scheduler task that runs
  `node server.js` hidden at logon.

## Support

If this project saves you time, consider buying me a coffee:

[![Buy Me A Coffee](https://www.buymeacoffee.com/assets/img/custom_images/orange_img.png)](https://buymeacoffee.com/deanslist1x)