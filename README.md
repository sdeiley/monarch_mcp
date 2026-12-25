# monarch-mcp

MCP server for querying and managing [Monarch Money](https://www.monarch.com/) personal finance data.

Provides read-only SQL access to your transactions via a local SQLite mirror, a refresh tool to sync from the Monarch API, and read/write tools for transactions, splits, tags, rules, monthly budgets, and recurring streams in your live Monarch account. Works with any MCP-compatible client—or standalone via the zero-dependency CLI.

## What Makes This Different

Most Monarch Money MCP servers are **API passthroughs** — each tool call hits the live Monarch API and returns the full response. This server takes a fundamentally different approach:

- **Local SQLite mirror** — transactions are synced to a local database, so queries are instant with zero API latency. No other Monarch MCP does this.
- **Arbitrary SQL** — instead of fixed-parameter tools like `get_transactions(start_date, end_date, limit)`, you get `query_transactions(sql)` and can write any SELECT query: JOINs, CTEs, window functions, aggregations. The AI writes the query it needs, not the query a tool designer anticipated.
- **MCP Resources** — the only Monarch MCP that exposes schema, accounts, categories, and tags as MCP resources. This gives AI clients the metadata they need to write good queries without burning tool calls.
- **Token-efficient** — pre-computed resources and SQL-level filtering mean only relevant data crosses the wire. Other servers return full API payloads on every call.
- **Zero native dependencies** — uses Node.js built-in `node:sqlite`, no compiled extensions. Just `npm install` and go (and the CLI runs with zero external dependencies at all).
- **Fixture-based test suite** — tested with `node:test` against a committed 5-row fixture DB and mocked GraphQL API, with no dependency on real financial data.
- **Self-verifying write tools** — update, split, and tag transactions, manage auto-categorization rules, update monthly budgets, and review/remove recurring streams directly against the live Monarch API. Designed for the "local mirror as read-only sensor, agent as sole writer" architecture.

**Trade-off:** This server focuses on transactions, rules, budgets, and recurring streams. For investments or cashflow projections, pair it with an API-passthrough MCP like [robcerda/monarch-mcp-server](https://github.com/robcerda/monarch-mcp-server).

## Requirements

- Node.js >= 22.0.0 (uses `node:sqlite`)
- A [Monarch Money](https://www.monarch.com/) account with valid session credentials (`cookie` + `csrfToken`, or a legacy auth token)

## Quick Start

```bash
# 1. Clone and install
git clone https://github.com/sdeiley/monarch_mcp.git
cd monarch_mcp
npm install

# 2. Initialize data directory
node src/bin/cli.js init

# 3. Set your auth credentials (or populate ~/.monarch-token)
export MONARCH_COOKIE="sessionid=...; csrftoken=..."
# (or legacy: export MONARCH_TOKEN=<your-token>)

# 4. Fetch your transactions
node src/bin/cli.js refresh

# 5. Start the MCP server
node src/bin/cli.js serve
```

## Getting Your Auth Credentials

You need Monarch Money auth credentials (either the current cookie+CSRF session or a legacy token). Options:

1. **Token file (`~/.monarch-token`):**
   - Current session format: `{"authType": "cookie", "cookie": "<cookie-header>", "csrfToken": "<csrf>"}`
   - Legacy token format: `{"token": "<token>"}`
2. **Environment variables:**
   - `export MONARCH_COOKIE="<cookie-header>"` (includes `csrftoken=...`, or set `MONARCH_CSRF_TOKEN=<csrf>`)
   - Legacy: `export MONARCH_TOKEN=<token>`

To inspect your credentials in the browser, log into [app.monarch.com](https://app.monarch.com), open DevTools, and copy the `Cookie` and `x-csrftoken` headers (or legacy `Authorization: Token <value>`) from any GraphQL request.

## MCP Configuration

Add to your MCP config (e.g., `.mcp.json`):

```json
{
  "mcpServers": {
    "monarch": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/monarch_mcp/src/bin/stdio.js"]
    }
  }
}
```

Or if installed globally:

```json
{
  "mcpServers": {
    "monarch": {
      "type": "stdio",
      "command": "npx",
      "args": ["monarch-mcp", "serve"]
    }
  }
}
```

## Resources

The server exposes 4 read-only resources:

| Resource | Description |
|----------|-------------|
| `monarch://schema` | Database schema and metadata |
| `monarch://accounts` | All accounts with transaction counts |
| `monarch://categories` | Categories present in the local mirror with group/type (use `get_categories` for unused categories) |
| `monarch://tags` | Deduplicated, sorted tag names from the local mirror (use `get_tags` for tag IDs and unused tags) |

## Tools

| Tool | Description |
|------|-------------|
| `query_transactions` | Execute read-only SQL (SELECT/WITH) against the transactions table |
| `refresh_transactions` | Refresh local DB from Monarch API (`mode`: `recent` = 3 months or `full` = all history; or optional `since` YYYY-MM-DD / `months` N) |
| `get_tags` | List all household transaction tags with IDs, colors, and order, including unused tags (live API read) |
| `get_categories` | List all categories with IDs and groups, including categories with 0 transactions (live API read) |
| `get_transaction` | Fetch a single transaction by ID with full split and tag details (live API read) |
| `update_transaction` | Set category, merchant name, notes, date, hide-from-reports, needs-review on a transaction (write) |
| `split_transaction` | Replace a transaction's splits; amounts must sum exactly to the parent; empty array clears splits (write) |
| `create_tag` | Create a new transaction tag, returns the tag with its ID (write) |
| `set_transaction_tags` | Replace the full tag set on a transaction (write) |
| `list_rules` | List all transaction rules with criteria/actions (live API read) |
| `preview_rule` | Preview transactions matching rule criteria (with optional actions, `offset`, and `limit`) without modifying data (live API read) |
| `create_rule` | Create an auto-categorization rule (criteria + actions) (write) |
| `update_rule` | Update an existing rule by ID; supports partial updates via fetch-merge-write (write) |
| `delete_rule` | Delete a rule by ID (write) |
| `get_budget` | Budget for a month range: planned/actual/remaining per category and group, flex totals, goal contributions (live API read) |
| `set_budget_amount` | Set the planned monthly budget amount for a category, group, or the flex budget (write) |
| `get_recurring` | Recurring streams (frequency, expected amount, review status, next forecasted date, category, account); optional date range adds per-occurrence items with late/missed flags and expected-vs-actual amount diffs (live API read) |
| `review_recurring_stream` | Approve or dismiss a recurring stream, optionally correcting its expected amount/frequency/base date (write) |
| `mark_stream_not_recurring` | Remove a stream from the recurring list; self-verifies the stream is gone from the live list (write) |

### Write tools

The tools marked "(write)" **mutate your live Monarch Money account** — they are not sandboxed and there is no undo. AI agents should confirm with the user before calling any of them.

Notes:

- The transaction write tools (`update_transaction`, `split_transaction`, `set_transaction_tags`) **self-verify and self-sync**: after the mutation, the tool re-fetches the transaction from the live API, verifies the requested changes took effect, and upserts the live state (including split children) into the local mirror. The result is `{ transaction, verification, mirror }` — when `verification.verified` and `mirror.synced` are both true, no `refresh_transactions` is needed; otherwise the result carries a warning (and mismatch details) and the mirror is stale for that transaction until `refresh_transactions` is run. A mismatch usually means a Monarch rule or concurrent edit overrode the change.
- Rule writes (`create_rule` / `update_rule` / `delete_rule`, especially with `applyToExistingTransactions`) can affect many transactions at once and still leave the mirror stale until `refresh_transactions`.
- `split_transaction` validates that split amounts sum exactly to the live parent transaction amount (to the cent) before calling the API. Amounts are negative for expenses.
- `set_transaction_tags` replaces the complete tag set; include existing tag IDs you want to keep. Use `get_tags` to retrieve tag IDs.
- Rule create/update mutations return no rule entity (Monarch API limitation); use `list_rules` to confirm.
- `update_rule` genuinely supports partial updates: the Monarch update mutation silently ignores partial inputs (while reporting success), so the tool fetches the rule's current state, merges your fields over it, converts read shapes to write shapes (category/tag objects → IDs, merchant object → name), and sends the complete input. Goal-link, business-entity, notification, owner, and needs-review-by-user actions are returned by `list_rules` but are not round-tripped by `update_rule` and may be reset by an update.
- `delete_rule` treats the absence of API errors as success: Monarch's `deleted` response field is unreliable (it reports `false` even for successful deletes) and is echoed only as `apiDeletedField` for debugging.
- Recurring streams have no local mirror table — all three recurring tools talk to the live API (Monarch models recurring as merchant-level `RecurringTransactionStream`s; the mirror's per-transaction `is_recurring` flag is derived from stream membership). The stream write tools self-verify: `review_recurring_stream` checks the mutation's returned `reviewStatus`, and `mark_stream_not_recurring` re-fetches the stream list and confirms the stream is gone. Note: Monarch's stream resolvers silently no-op on unknown IDs (no GraphQL error; `success: false` / `stream: null`) — both tools surface that as a failed `verification` rather than success.
- Budgets have no local mirror table — `get_budget` and `set_budget_amount` both talk to the live API. Budget amounts use the **positive-spend** convention (planned `445` = plan to spend $445), the opposite of transaction amounts. `set_budget_amount` self-verifies by re-reading the month's budget after the write and comparing the planned amount (`verification.verified` in the result). Group-level targets require `groupLevelBudgetingEnabled` on the group; `flex: true` requires the fixed_and_flex budget system.

### Transaction Table Columns

`id`, `amount`, `date`, `merchant_name`, `plaid_name`, `category_name`, `category_group`, `category_type`, `account_name`, `notes`, `tags`, `is_split`, `parent_id`, `pending`, `is_recurring`

Amounts are negative for expenses, positive for income.

### Example Queries

```sql
-- Spending by category this month
SELECT category_name, COUNT(*) AS n, ROUND(SUM(amount), 2) AS total
FROM transactions
WHERE date >= '2026-03-01' AND category_type = 'expense'
GROUP BY category_name ORDER BY total

-- Uncategorized transactions
SELECT date, merchant_name, amount FROM transactions
WHERE category_name = 'Uncategorized' AND date >= '2026-01-01'

-- Top merchants by spend
SELECT merchant_name, COUNT(*) AS n, ROUND(SUM(amount), 2) AS total
FROM transactions WHERE amount < 0
GROUP BY merchant_name ORDER BY total LIMIT 10
```

## CLI Commands

The CLI has **zero external dependencies** (it imports `src/operations.js` directly without loading `@modelcontextprotocol/sdk` or `zod`), so every MCP resource and tool runs cleanly from any Node >= 22 environment—including sandboxed/cloud agent environments. All read/write commands except `init`, `serve`, and plain `refresh` emit JSON to stdout; command names accept both `kebab-case` and `snake_case` MCP tool names (e.g. `get-budget` or `get_budget`).

```bash
# Setup & diagnostics
monarch-mcp init                                   # Create ~/.monarch/ data directory
monarch-mcp serve                                  # Start stdio MCP server
monarch-mcp token-status                           # Redacted auth credential status
monarch-mcp --help                                 # Show full command reference

# Local SQLite reads (no auth required)
monarch-mcp schema
monarch-mcp stats                                  # Summary stats: counts, date range, top categories/merchants, yearly spend
monarch-mcp accounts
monarch-mcp categories                             # Used categories present in local DB
monarch-mcp tags                                   # Tag names only (for IDs: get-tags)
monarch-mcp query "SELECT * FROM transactions LIMIT 5"   # alias: query-transactions

# Live API reads (auth required)
monarch-mcp refresh [--full | --mode <recent|full> | --months <N> | --since <YYYY-MM-DD>] [--json ['{...}']]
                                                   # Plain text unless --json; alias refresh-transactions always outputs JSON
monarch-mcp get-tags [--json '{}']                 # All tags with IDs (incl. unused)
monarch-mcp get-categories [--json '{}']           # All categories with IDs & groups (incl. unused)
monarch-mcp get-transaction <id>                   # Single transaction detail; alias: transaction
monarch-mcp list-rules [--json '{}']               # alias: rules
monarch-mcp preview-rule '{"merchantNameCriteria":[...]}'  # Dry-run rule; optional actions, offset, limit
monarch-mcp get-budget [start] [end]               # Flags: --start[-month], --end[-month], --json '<obj>'; alias: budget
monarch-mcp get-recurring [startDate] [endDate]    # Flags: --start[-date], --end[-date], --json '<obj>'; alias: recurring

# Live API writes (auth required; mutate the live Monarch account)
monarch-mcp update-transaction <id> '{"notes":"..."}'
monarch-mcp split-transaction <txnId> '[{"amount":-10,"categoryId":"...","merchantName":"..."}]'
monarch-mcp create-tag "Travel" --color "#00aa88"
monarch-mcp set-transaction-tags <txnId> '["tag-id"]'    # alias: set-tags
monarch-mcp create-rule '{"merchantNameCriteria":[...],"setCategoryAction":"..."}'
monarch-mcp update-rule <id> '{"applyToExistingTransactions":true}'
monarch-mcp delete-rule <id>
monarch-mcp set-budget-amount --amount 445 --month 2026-12 --category-id <id> [--apply-to-future]
monarch-mcp review-recurring-stream --stream-id <id> --status approved [--amount -15.99]
monarch-mcp mark-stream-not-recurring <streamId>

# CLI-only escape hatch (auth required; not an MCP tool)
monarch-mcp graphql '<query>' ['<varsJson>']       # Flags: --file <path>, --variables/--vars <json>, --operation-name <name>, --json '<obj>'
```

Every MCP tool command (`query`, `refresh`/`refresh-transactions`, `get-tags`, `get-categories`, `get-transaction`, `list-rules`, `preview-rule`, `get-budget`, `get-recurring`, and all write commands) accepts `--json '<object>'` matching the corresponding MCP tool schema (do not mix `--json '<object>'` with other flags or positional arguments).

## Programmatic Usage

Downstream Node.js projects can import public subpaths directly via `package.json` `"exports"` instead of duplicating SQLite, token, or GraphQL client logic:

| Subpath | Primary Exports |
|---------|-----------------|
| `monarch-mcp` | `createServer`, `SERVER_NAME`, `SERVER_VERSION` |
| `monarch-mcp/config` | `defaultDataDir`, `resolveDataDir`, `resolveDbPath` |
| `monarch-mcp/db` | `queryDb`, `getSchema`, `getStats` |
| `monarch-mcp/token` | `loadToken`, `buildAuthHeaders`, `tokenStatus`, `extractCsrfFromCookie`, `defaultTokenPath` |
| `monarch-mcp/api` | `API_URL`, `graphqlRequest`, `getTransaction`, `getTags`, `getCategories`, `getRules`, `previewRule`, plus write mutations |
| `monarch-mcp/refresh` | `refreshDb` |
| `monarch-mcp/operations` | Validated shared operation handlers (`getStatsOp`, `getTagsOp`, `getCategoriesOp`, `getTransactionOp`, `previewRuleOp`, `executeGraphqlOp`, `refreshTransactionsOp`, etc.) |

```js
import { resolveDbPath } from 'monarch-mcp/config';
import { queryDb } from 'monarch-mcp/db';
import { loadToken } from 'monarch-mcp/token';
import { getRules } from 'monarch-mcp/api';

const rows = queryDb('SELECT COUNT(*) AS n FROM transactions', resolveDbPath());
const rules = await getRules(loadToken());
```

Internal modules (`src/fetch.js`, `src/import.js`, `src/mirror.js`) remain unexported. On Node.js `>=22.12.0`, all exported subpaths also support synchronous CommonJS `require('monarch-mcp/db')`. A generic, personal-data-free Agent Skill for CLI usage is bundled at `.agents/skills/monarch-cli/SKILL.md`.

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `MONARCH_COOKIE` | Session `Cookie` header (including `csrftoken=...`) for refresh and live API commands | — |
| `MONARCH_CSRF_TOKEN` | CSRF token override (required when `csrftoken` cannot be extracted from `MONARCH_COOKIE`, e.g., proxy-injected HTTP secrets) | — |
| `MONARCH_TOKEN` | Legacy auth token (alternative to `MONARCH_COOKIE` / `~/.monarch-token`) | — |
| `MONARCH_DATA_DIR` | Data directory path (holds `monarch.db`; created automatically by `refresh`) | `~/.monarch` |
| `NODE_USE_ENV_PROXY` | Set to `1` if outbound Node 22 `fetch()` requests must route through `HTTP_PROXY` / `HTTPS_PROXY` | — |

**Cloud / sandboxed environments note:** When storing cookie auth as proxy-injected HTTP secrets scoped to `api.monarch.com`, configure **both** `MONARCH_COOKIE` and `MONARCH_CSRF_TOKEN` — the environment sees an opaque placeholder in `MONARCH_COOKIE` rather than the raw `csrftoken=...` pair. Run `monarch-mcp token-status` to verify `"valid": true` and `"csrfPresent": true`.

## Development

```bash
npm test              # Run all tests
node --test test/db.test.js  # Run specific test file
```

## License

MIT
