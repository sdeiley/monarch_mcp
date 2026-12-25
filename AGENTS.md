# Monarch MCP Server

Standalone MCP server for Monarch Money personal finance data.

## Repository Structure

```
.agents/
  environment.json # Cloud environment setup (npm ci)
  skills/
    monarch-cli/
      SKILL.md     # Generic, personal-data-free CLI/MCP usage skill
src/
  config.js        # Data dir + DB path resolution (MONARCH_DATA_DIR env var)
  db.js            # SQLite read-only query layer (node:sqlite DatabaseSync)
  token.js         # Auth token loader (env var or ~/.monarch-token file)
  fetch.js         # Monarch GraphQL API transaction fetcher
  import.js        # JSON → SQLite importer with upsert + pending prune
  refresh.js       # Async orchestrator: fetch → import
  api.js           # Monarch GraphQL client (live reads + mutations)
  mirror.js        # Post-write read-back verification + local-mirror sync (shared row mapping)
  operations.js    # Shared zero-dependency operation handlers used by both server.js and cli.js
  server.js        # MCP server factory: 4 resources + 19 tools (v0.10.0, thin wrapper over operations.js)
  bin/
    stdio.js       # stdio transport entry point
    cli.js         # Zero-dep CLI: init, serve, token-status, stats, graphql + full parity for all MCP resources/tools
test/
  *.test.js        # node:test suite (incl. zero-dep operations.test.js, cli.test.js, exports.test.js)
  fixtures/
    monarch.db     # Committed 5-row fixture DB
    create-fixture-db.js  # Regenerates the fixture
```

## Tech Stack

- **Node.js ESM** — `"type": "module"`, requires Node >= 22.0.0 for `node:sqlite`
- **MCP SDK** — `@modelcontextprotocol/sdk` with `zod` for tool schemas
- **SQLite** — `node:sqlite` `DatabaseSync` (no native dependencies)
- **Tests** — `node:test` runner, all tests use fixture DB or mocked fetch

## Running Tests

```bash
npm test                          # Full fixture-based node:test suite
node --test test/db.test.js       # Single file
```

## Key Design Decisions

- **Configurable data dir:** `MONARCH_DATA_DIR` env var or `~/.monarch` default (`refreshDb` / `importTransactions` auto-create missing directories). Every DB function accepts optional `dbPath` override for testability.
- **Credentials at `~/.monarch-token`:** JSON file supporting Monarch's current cookie+CSRF session (`{ "authType": "cookie", "cookie": "...", "csrfToken": "..." }`) as well as legacy `{ "token": "..." }`. `MONARCH_TOKEN` / `MONARCH_COOKIE` (+ `MONARCH_CSRF_TOKEN`) env vars take priority; in sandboxed/cloud environments using proxy-injected HTTP secrets scoped to `api.monarch.com`, both `MONARCH_COOKIE` and `MONARCH_CSRF_TOKEN` must be set because `csrftoken` cannot be extracted from a proxy placeholder (set `NODE_USE_ENV_PROXY=1` if routing through `HTTP_PROXY`/`HTTPS_PROXY`).
- **`fetchTransactions` returns data, not files.** The caller (refresh.js) decides where to persist.
- **`refreshDb` is async** — no `execSync`, direct function calls.
- **Fixture DB committed.** 5 deterministic rows spanning 3 accounts, 3 category types, tags, and splits. Tests never touch real financial data.
- **Package exports & published files (`package.json`, v0.10.0):** `"exports"` exposes `"."`, `"./config"`, `"./db"`, `"./token"`, `"./api"`, `"./refresh"`, and `"./operations"` (ESM on Node `>=22.0.0`, CJS `require(esm)` on Node `>=22.12.0`; internals `fetch.js`, `import.js`, `mirror.js`, and `bin/*` stay unexported). `"files": ["src/", ".agents/skills/"]` ships source and the generic skill while excluding `test/` and `.mcp.json`.

## MCP Resources

- `monarch://schema` — DB schema + metadata
- `monarch://accounts` — Accounts with transaction counts
- `monarch://categories` — Categories present in the local mirror with group/type (use `get_categories` for all categories incl. unused)
- `monarch://tags` — Deduplicated, sorted tag names from the local mirror (use `get_tags` for tag IDs and unused tags)

## MCP Tools

Read:

- `query_transactions(sql)` — Read-only SQL (SELECT/WITH/PRAGMA only; SQLite opened `{ readOnly: true }`)
- `refresh_transactions(mode?, since?, months?)` — `mode` (`recent` = 3 months, `full` = all history), `since` (`YYYY-MM-DD`), or `months` (int 1..1200); `full`, `since`, and `months` are mutually exclusive
- `get_tags()` — All household transaction tags with IDs, colors, and order, including unused tags (live API read; required for `set_transaction_tags`)
- `get_categories()` — All categories with IDs and groups, including categories with 0 transactions (live API read)
- `get_transaction(id)` — Single transaction detail with splits and tags (live API read; throws if not found)
- `list_rules()` — All TransactionRuleV2 rules including `accounts` and extended action fields (live API read)
- `preview_rule(...)` — Dry-run a candidate rule against historical transactions (`>=1` criteria field, optional actions, `offset`, `limit`; live API read)
- `get_budget(startMonth?, endMonth?)` — Budget for a month range (live API read): planned/actual/remaining per category + group, flex totals, month totals, goal contributions; category/group names resolved
- `get_recurring(startDate?, endDate?)` — Recurring streams (frequency, expected amount, review status, active flag, next forecasted date, category, account) + optional per-occurrence items with late/missed flags and amountDiff (live API read)

CLI-only commands (not MCP tools):

- `stats` — Local SQLite summary statistics via `getStats` (no auth required)
- `graphql` — Raw GraphQL escape hatch against `api.monarch.com` (auth required; can run queries or mutations)

Write (mutate the LIVE Monarch account; agents must confirm with the user first):

- `update_transaction(id, ...)` — category, merchant name, notes, date (YYYY-MM-DD), hideFromReports, needsReview
- `split_transaction(transactionId, splits)` — replace splits; amounts must sum exactly to parent; `[]` clears
- `create_tag(name, color?)` — returns created tag with ID
- `set_transaction_tags(transactionId, tagIds)` — replaces the full tag set
- `create_rule(...)` / `update_rule(id, ...)` / `delete_rule(id)` — TransactionRuleV2 CRUD
- `set_budget_amount(amount, month, categoryId|categoryGroupId|flex, applyToFuture?)` — set a planned monthly budget amount
- `review_recurring_stream(streamId, reviewStatus, ...)` — approve/ignore a recurring stream, optionally correcting amount, frequency, baseDate, dayOfTheMonth, or isActive
- `mark_stream_not_recurring(streamId)` — remove a stream from Monarch's recurring list (self-verifies stream is gone)

Transaction write tools self-verify (`src/mirror.js`): after the mutation they re-fetch the
transaction via `getTransaction`, verify the requested changes took effect, and upsert the live
state (parent + split children, pruning removed children) into monarch.db. They return
`{ transaction, verification, mirror }`; when `verification.verified` and `mirror.synced` are both
true no `refresh_transactions` is needed, otherwise the result carries a warning/mismatches and the
mirror is stale for that transaction. A read-back or sync failure is reported in the result, never
thrown — the remote write already succeeded. Rule writes (especially
`applyToExistingTransactions`) can touch many transactions and still require
`refresh_transactions`. The row mapping (`UPSERT_TRANSACTION_SQL` + `transactionToRow`) is shared
between mirror.js and import.js so the sync and bulk-refresh paths cannot drift. Tests that
exercise writes must point `MONARCH_DATA_DIR` at a temp COPY of the fixture DB, never the
committed fixture.

Write-tool conventions (`src/api.js`): endpoint `https://api.monarch.com/graphql`, auth headers built via `buildAuthHeaders` (either `Cookie` + `x-csrftoken` + `Origin`/`Referer` + `client-platform`/`monarch-client`, or legacy `Authorization: Token <token>` + `Client-Platform: web`). Payload-level `errors` arrays are surfaced as thrown errors. Never log or echo credentials.

Budget tools (`get_budget` / `set_budget_amount`): budgets have NO mirror table — both tools hit the live API directly. Amounts use the positive-spend convention (planned 445 = plan to spend $445), the opposite of transaction amounts. `set_budget_amount` targets exactly one of a category (`updateOrCreateBudgetItem` with `timeframe: "month"`), a group (requires `groupLevelBudgetingEnabled` on the group), or the household flex budget (`updateOrCreateFlexBudgetItem`, fixed_and_flex system only), then self-verifies by re-reading `budgetData` for that month and comparing the planned amount. GraphQL operations were extracted from the Monarch web app JS bundle (introspection is disabled server-side); the read path was verified against the live API 2026-07-18.

Rule API quirks (both verified live 2026-07-15): (1) `deleteTransactionRule` returns `deleted: false` even on successful deletes — `deleteRule` treats the absence of payload errors as success and only echoes the raw field as `apiDeletedField`. (2) `updateTransactionRuleV2` silently ignores partial inputs while reporting success — `update_rule` therefore does fetch-merge-write: it loads the rule via `getRules`, merges the caller's fields over the full current state, converts read shapes to write shapes (`setCategoryAction` object → category ID, `setMerchantAction` object → merchant NAME, `addTagsAction` objects → tag IDs), and sends the complete input. Goal-link, business-entity, notification, owner, and needs-review-by-user actions are returned by `list_rules` (`getRules`) but are not round-tripped by `update_rule` (write shapes unverified) and may be reset by an update.
