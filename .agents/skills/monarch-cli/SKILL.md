---
name: monarch-cli
description: Query and manage Monarch Money transactions, rules, budgets, and recurring streams via the monarch-mcp CLI (local SQLite mirror + live API).
---

# Monarch Money CLI (`monarch-mcp`)

Use `monarch-mcp` (or `npx monarch-mcp`) to query the local SQLite mirror (fast, no auth) and run live Monarch Money API reads and writes. Command names accept both `kebab-case` and `snake_case`. All commands except `init`, `serve`, and plain `refresh` output JSON to stdout.

## Preflight

Check credentials (for live API/refresh) and local mirror freshness first:

```bash
monarch-mcp token-status   # expect valid: true and csrfPresent: true for cookie auth
monarch-mcp schema         # inspect transactions schema and metadata (fetchedAt entry)
```

## Local SQLite Reads (No Auth Required)

Prefer local SQLite for analysis instead of live API calls:

```bash
monarch-mcp schema         # table definition + refresh metadata
monarch-mcp stats          # totals, date range, top categories/merchants, yearly spend
monarch-mcp accounts       # accounts with transaction counts
monarch-mcp categories     # categories present in local mirror (omits 0-txn categories)
monarch-mcp tags           # sorted tag names only (no IDs; omits unused tags)
monarch-mcp query "<SQL>"  # read-only SELECT / WITH / PRAGMA
```

**Columns (`transactions`):** `id`, `amount`, `date`, `original_date`, `merchant_id`, `merchant_name`, `plaid_name`, `category_id`, `category_name`, `category_group`, `category_type`, `account_id`, `account_name`, `notes`, `tags`, `is_split`, `has_splits`, `parent_id`, `pending`, `hide_from_reports`, `needs_review`, `is_recurring`. **Sign:** negative = expense, positive = income/credit.

```sql
-- Uncategorized transactions
SELECT date, merchant_name, plaid_name, amount FROM transactions WHERE category_name = 'Uncategorized' ORDER BY date DESC LIMIT 50

-- Monthly spending by category
SELECT category_name, COUNT(*) AS n, ROUND(SUM(amount), 2) AS total FROM transactions WHERE date BETWEEN '2026-03-01' AND '2026-03-31' AND category_type = 'expense' AND has_splits = 0 AND hide_from_reports = 0 GROUP BY category_name ORDER BY total

-- Fuzzy merchant search
SELECT date, merchant_name, amount, category_name FROM transactions WHERE merchant_name LIKE '%coffee%' ORDER BY date DESC LIMIT 20

-- Split children with parent details
SELECT c.id, c.amount, c.merchant_name, c.category_name, p.merchant_name AS parent_merchant, p.amount AS parent_amount FROM transactions c JOIN transactions p ON c.parent_id = p.id WHERE c.is_split = 1 LIMIT 20

-- Potential duplicates (same date, merchant, and amount)
SELECT date, merchant_name, amount, COUNT(*) AS dupes FROM transactions WHERE is_split = 0 GROUP BY date, merchant_name, amount HAVING dupes > 1
```

## Refreshing the Mirror (Auth Required)

Refresh when the `fetchedAt` entry in `metadata` is stale or recent transactions are missing (`--full`, `--months`, and `--since` are mutually exclusive):

```bash
monarch-mcp refresh                    # last 3 months (default, fast)
monarch-mcp refresh --months 6         # last N months
monarch-mcp refresh --since 2026-01-01 # from a specific YYYY-MM-DD date
monarch-mcp refresh --full             # rebuild entire history (slow)
monarch-mcp refresh --json             # JSON output (refresh-transactions always emits JSON)
```

## Live API Reads (Auth Required)

Use live reads for IDs, unused categories/tags, rules, budgets, recurring streams, or real-time verification:

```bash
monarch-mcp get-categories                         # all categories with IDs & groups (incl. unused)
monarch-mcp get-tags                               # all tags with IDs, colors, order (required for set-transaction-tags)
monarch-mcp get-transaction <id>                   # single transaction detail w/ splits & tags (alias: transaction)
monarch-mcp list-rules                             # all TransactionRuleV2 rules (alias: rules)
monarch-mcp preview-rule '{"merchantNameCriteria":[{"operator":"contains","value":"Coffee"}]}'  # optional actions, offset, limit
monarch-mcp get-budget [start] [end]               # monthly planned/actual/remaining; positive-spend convention (alias: budget)
monarch-mcp get-recurring [startDate] [endDate]    # recurring streams; date range adds per-occurrence items (alias: recurring)
```

## Live API Writes (Confirm With User First)

**All write commands mutate the live Monarch account with no undo.** Present exact planned changes and obtain explicit user approval before running any mutation. Every command also accepts `--json '<object>'` matching its MCP tool schema.

```bash
monarch-mcp update-transaction <id> '{"categoryId":"...","merchantName":"...","notes":"...","date":"YYYY-MM-DD"}' # also hideFromReports, needsReview
monarch-mcp split-transaction <txnId> '[{"amount":-12.50,"categoryId":"...","merchantName":"Groceries"},{"amount":-7.50,"categoryId":"...","merchantName":"Dining"}]'
monarch-mcp create-tag "Travel" --color "#00aa88"
monarch-mcp set-transaction-tags <txnId> '["tagId1","tagId2"]'                 # alias: set-tags
monarch-mcp create-rule '{"merchantNameCriteria":[{"operator":"contains","value":"Coffee"}],"setCategoryAction":"<catId>"}'
monarch-mcp update-rule <id> '{"setCategoryAction":"<catId>","applyToExistingTransactions":true}'
monarch-mcp delete-rule <id>
monarch-mcp set-budget-amount --amount 400 --month 2026-06 --category-id <id> [--apply-to-future] # or --category-group-id / --flex
monarch-mcp review-recurring-stream --stream-id <id> --status approved [--amount -15.99]
monarch-mcp mark-stream-not-recurring <streamId>
```

- **Self-verify & mirror sync:** `update-transaction`, `split-transaction`, and `set-transaction-tags` return `{ transaction, verification, mirror }`; when `verification.verified` and `mirror.synced` are both `true`, no `refresh` is needed — otherwise report mismatches and run `refresh`. Rule writes with `applyToExistingTransactions` require `refresh`.
- **`set-transaction-tags` replaces the full tag set:** inspect existing tags (`get-transaction` + `get-tags`) and pass every tag ID to preserve.
- **Splits & IDs:** split amounts are negative for expenses, must sum exactly to the parent (`[]` clears splits). Always fetch IDs via `get-categories`, `get-tags`, and `list-rules` — never guess.
- **Rules-first & rule quirks:** prefer rules (validated with `preview-rule`) for repeating patterns. `setMerchantAction` takes the merchant **name** (not ID). `update-rule` uses fetch-merge-write (goal-link, business-entity, notification, owner, and needs-review-by-user actions are not round-tripped).

## Raw GraphQL (CLI-Only)

Escape hatch for unshipped endpoints (not an MCP tool): `monarch-mcp graphql '<query>' ['<varsJson>']` (also `--file <path>`, `--variables`/`--vars '<json>'`, `--operation-name <name>`, `--json '<obj>'`). Confirm with the user before running mutations.

## Environment Variables

| Variable | Purpose | Default |
|----------|---------|---------|
| `MONARCH_COOKIE` / `MONARCH_CSRF_TOKEN` | Session `Cookie` header + CSRF override (set both for proxy-injected cloud secrets) | `~/.monarch-token` |
| `MONARCH_TOKEN` | Legacy auth token (takes priority over cookie/file) | — |
| `MONARCH_DATA_DIR` | Directory holding `monarch.db` | `~/.monarch` |
| `NODE_USE_ENV_PROXY` | Set to `1` to route Node `fetch()` via `HTTP_PROXY`/`HTTPS_PROXY` | — |
