/**
 * Monarch Money MCP Server.
 *
 * Exposes local transaction data as MCP resources and tools.
 * Reads from local SQLite database and auth token for API access.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { loadToken } from './token.js';
import {
  getSchemaOp,
  listAccountsOp,
  listCategoriesOp,
  listTagsOp,
  queryTransactionsOp,
  refreshTransactionsOp,
  getTagsOp,
  getCategoriesOp,
  getTransactionOp,
  updateTransactionOp,
  splitTransactionOp,
  createTagOp,
  setTransactionTagsOp,
  listRulesOp,
  previewRuleOp,
  createRuleOp,
  updateRuleOp,
  deleteRuleOp,
  getBudgetOp,
  setBudgetAmountOp,
  getRecurringOp,
  reviewRecurringStreamOp,
  markStreamNotRecurringOp,
} from './operations.js';

export const SERVER_NAME = 'monarch-money';
export const SERVER_VERSION = '0.10.0';

/**
 * Standard suffix for write tool descriptions (rules/tags — writes whose
 * effect on the mirror cannot be confirmed by re-fetching one transaction).
 */
const WRITE_WARNING =
  ' WRITES TO THE LIVE MONARCH ACCOUNT — confirm with the user before calling. ' +
  'The local SQLite mirror becomes stale for affected transactions until refresh_transactions is run.';

/** Suffix for stream write tools — streams have no mirror table to go stale. */
const STREAM_WRITE_WARNING =
  ' WRITES TO THE LIVE MONARCH ACCOUNT — confirm with the user before calling.';

/**
 * Suffix for transaction write tools that self-verify: after the mutation
 * the tool re-fetches the transaction from the live API, verifies the
 * requested changes took effect, and syncs the local mirror.
 */
const VERIFIED_WRITE_WARNING =
  ' WRITES TO THE LIVE MONARCH ACCOUNT — confirm with the user before calling. ' +
  'After the write, the tool re-fetches the transaction from the live API, verifies the change, ' +
  'and syncs it into the local mirror. Check the result: if verification.verified is true and ' +
  'mirror.synced is true, no refresh_transactions is needed; otherwise surface the ' +
  'verification.warning/mismatches to the user, and treat the mirror as stale until ' +
  'refresh_transactions is run.';

/**
 * Wrap a live Monarch API tool handler (read or write): loads the token, runs
 * the operation, and formats success/error as MCP tool results. Never includes
 * credentials in error output.
 */
function writeHandler(fn) {
  return async (args) => {
    try {
      const token = loadToken();
      const result = await fn(token, args);
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err.message }],
      };
    }
  };
}

/**
 * Create and configure the MCP server instance.
 * Resources and tools are registered here; transport is handled by the caller.
 * @returns {McpServer}
 */
export function createServer() {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      instructions:
        'Monarch Money personal finance server backed by a local SQLite mirror, ' +
        'with write tools that mutate the live Monarch account.\n\n' +
        'RESOURCES vs TOOLS:\n' +
        '- For lists of accounts, categories (used in mirror), or tag names → read the monarch:// resource (fast, pre-computed from local SQLite)\n' +
        '- For live Monarch reference/detail reads (all tags with IDs, all categories incl. unused, single transaction details, rule match preview) → use get_tags, get_categories, get_transaction, preview_rule\n' +
        '- For filtered/aggregated transaction queries → use query_transactions tool with SQL\n' +
        '- To update the local mirror from the live API → use refresh_transactions tool (supports mode="recent"|"full", or narrow recent fetches with since or months)\n\n' +
        'WRITE TOOLS (update_transaction, split_transaction, create_tag, set_transaction_tags, ' +
        'create_rule, update_rule, delete_rule, set_budget_amount, review_recurring_stream, ' +
        'mark_stream_not_recurring) mutate the user\'s REAL Monarch account. ' +
        'Confirm with the user before calling them. The transaction write tools ' +
        '(update_transaction, split_transaction, set_transaction_tags) self-verify: after the ' +
        'mutation they re-fetch the transaction from the live API, confirm the change took ' +
        'effect, and sync the local mirror — check `verification` and `mirror` in the result; ' +
        'when both succeed no refresh_transactions is needed, and when either fails the result ' +
        'says so and the mirror is stale for that transaction until refresh_transactions is run. ' +
        'Rule writes (especially applyToExistingTransactions) can change many transactions at ' +
        'once and still require refresh_transactions to update the mirror. ' +
        'BUDGETS: get_budget reads planned/actual/remaining amounts per category and group ' +
        'from the live API; set_budget_amount sets a planned monthly amount (category, group, ' +
        'or flex) and self-verifies by re-reading the live budget — budgets are not in the ' +
        'local mirror, so no refresh is involved. Budget amounts are positive-spend ' +
        '(planned 445 = spend $445), unlike transaction amounts. ' +
        'RECURRING: get_recurring reads Monarch\'s recurring streams (frequency, expected ' +
        'amount, review status, next forecasted date, category, account) from the live API, ' +
        'optionally with per-occurrence items (late/missed flags, matched transaction id, ' +
        'expected-vs-actual amountDiff) for a date range; review_recurring_stream approves, ' +
        'dismisses, or corrects a stream and mark_stream_not_recurring removes a stream — ' +
        'both self-verify. Streams are not mirrored; the mirror only has the derived ' +
        'per-transaction is_recurring flag. ' +
        'Transaction IDs come from query_transactions or get_transaction; tag IDs come from ' +
        'get_tags (monarch://tags only lists tag names); all category IDs (including unused ' +
        'categories) come from get_categories; rule IDs come from list_rules (use preview_rule ' +
        'to test criteria before create_rule).\n\n' +
        'The transactions table has columns: id, amount, date, merchant_name, plaid_name, ' +
        'category_name, category_group, category_type, account_name, notes, tags, ' +
        'is_split, parent_id, pending, is_recurring. ' +
        'Amounts are negative for expenses, positive for income.',
    }
  );

  registerResources(server);
  registerTools(server);

  return server;
}

// ─── Resources ─────────────────────────────────────────────────────────

function registerResources(server) {

  server.registerResource(
    'schema',
    'monarch://schema',
    {
      description: 'SQLite database schema and metadata for the transactions table',
      mimeType: 'application/json',
    },
    async (uri) => {
      const { schema, metadata } = getSchemaOp();
      const text = schema + '\n\nMetadata:\n' +
        metadata.map(m => `  ${m.key}: ${m.value}`).join('\n');
      return { contents: [{ uri: uri.href, text }] };
    }
  );

  server.registerResource(
    'accounts',
    'monarch://accounts',
    {
      description: 'All financial accounts with transaction counts, sorted by activity',
      mimeType: 'application/json',
    },
    async (uri) => {
      return { contents: [{ uri: uri.href, text: JSON.stringify(listAccountsOp()) }] };
    }
  );

  server.registerResource(
    'categories',
    'monarch://categories',
    {
      description: 'All Monarch categories with group and type (expense/income/transfer)',
      mimeType: 'application/json',
    },
    async (uri) => {
      return { contents: [{ uri: uri.href, text: JSON.stringify(listCategoriesOp()) }] };
    }
  );

  server.registerResource(
    'tags',
    'monarch://tags',
    {
      description: 'All unique transaction tag names, sorted alphabetically',
      mimeType: 'application/json',
    },
    async (uri) => {
      return { contents: [{ uri: uri.href, text: JSON.stringify(listTagsOp()) }] };
    }
  );
}

// ─── Tools ──────────────────────────────────────────────────────────────

function registerTools(server) {

  server.registerTool(
    'query_transactions',
    {
      description: 'Execute a read-only SQL query against the local Monarch transactions database. ' +
        'Supports SELECT and WITH (CTE) queries. The table is "transactions" with columns: ' +
        'id, amount, date, merchant_name, category_name, category_group, category_type, ' +
        'account_name, plaid_name, notes, tags, is_split, parent_id, etc.',
      inputSchema: z.object({
        sql: z.string().describe('Read-only SQL query (SELECT or WITH only)'),
      }),
    },
    async ({ sql }) => {
      try {
        const rows = queryTransactionsOp(sql);
        return {
          content: [{ type: 'text', text: JSON.stringify(rows) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err.message }],
        };
      }
    }
  );

  server.registerTool(
    'refresh_transactions',
    {
      description: 'Refresh the local transaction database by fetching from the Monarch Money API. ' +
        'Requires valid auth credentials (MONARCH_TOKEN / MONARCH_COOKIE env var or ~/.monarch-token file). ' +
        'Use mode="recent" for last 3 months (fast, default), mode="full" for complete history (slow), ' +
        'or narrow a recent fetch with either since (YYYY-MM-DD) or months (integer 1..1200). ' +
        'since and months cannot be combined with each other or with mode="full".',
      inputSchema: z.object({
        mode: z.enum(['recent', 'full']).default('recent')
          .describe('recent = partial refresh (default last 3 months), full = all history'),
        since: z.string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, 'since must be in YYYY-MM-DD format')
          .optional()
          .describe('Fetch transactions on or after this date (YYYY-MM-DD); cannot combine with mode="full" or months'),
        months: z.number().int().min(1).max(1200).optional()
          .describe('Fetch transactions from the last N months (integer 1..1200); cannot combine with mode="full" or since'),
      }).strict(),
    },
    writeHandler(async (token, args) => {
      return refreshTransactionsOp(token, args);
    })
  );

  registerLiveReadTools(server);
  registerWriteTools(server);
  registerBudgetTools(server);
  registerRecurringTools(server);
}

// ─── Live read tools (live Monarch API, read-only) ──────────────────────

function registerLiveReadTools(server) {

  server.registerTool(
    'get_tags',
    {
      description: 'Fetch all household transaction tags from the live Monarch API, including ' +
        'tag IDs, names, colors, and sort order (includes tags with zero transactions). ' +
        'Read-only. Use this — not monarch://tags, which only lists tag names in the local mirror — ' +
        'to look up tag IDs for set_transaction_tags, create_rule, or update_rule.',
      inputSchema: z.object({}),
    },
    writeHandler(async (token) => {
      return getTagsOp(token);
    })
  );

  server.registerTool(
    'get_categories',
    {
      description: 'Fetch all Monarch transaction categories from the live API, including ' +
        'category IDs, names, and parent groups (id, name, type). Read-only. Unlike ' +
        'monarch://categories (which only shows categories with transactions in the local mirror), ' +
        'this includes unused categories.',
      inputSchema: z.object({}),
    },
    writeHandler(async (token) => {
      return getCategoriesOp(token);
    })
  );

  server.registerTool(
    'get_transaction',
    {
      description: 'Fetch a single Monarch transaction by ID from the live API, including full ' +
        'category/group, merchant, account, tags, original transaction link, and split child ' +
        'transactions. Read-only. Errors if the transaction ID is not found.',
      inputSchema: z.object({
        id: z.string().describe('Monarch transaction ID (UUID)'),
      }),
    },
    writeHandler(async (token, { id }) => {
      return getTransactionOp(token, { id });
    })
  );
}

// ─── Recurring tools (live API; the mirror has only the per-txn is_recurring flag) ─

function registerRecurringTools(server) {

  server.registerTool(
    'get_recurring',
    {
      description: 'Fetch Monarch\'s recurring-transaction streams from the live API: one row ' +
        'per detected recurring series (merchant, frequency, expected amount, review status, ' +
        'active flag, next forecasted date, category, account). Monarch models recurring as ' +
        'merchant-level streams; each transaction\'s is_recurring flag in the mirror is derived ' +
        'from stream membership. Optionally pass startDate+endDate (YYYY-MM-DD) to also get ' +
        'per-occurrence items in that range with late/missed flags, the matched transaction id, ' +
        'and expected-vs-actual amountDiff — the raw material for auditing noisy or inaccurate ' +
        'recurring detection. Read-only; streams are not in the local mirror.',
      inputSchema: z.object({
        startDate: z.string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, 'startDate must be YYYY-MM-DD')
          .optional()
          .describe('Start of the per-occurrence items window (requires endDate)'),
        endDate: z.string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, 'endDate must be YYYY-MM-DD')
          .optional()
          .describe('End of the per-occurrence items window (requires startDate)'),
      }),
    },
    writeHandler(async (token, args) => {
      return getRecurringOp(token, args);
    })
  );

  server.registerTool(
    'review_recurring_stream',
    {
      description: 'Review a Monarch recurring stream: approve it, dismiss it (reviewStatus ' +
        '"ignored"), or correct its expected amount / frequency / base date while approving. ' +
        'Use get_recurring for stream IDs and current state. Self-verifies against the ' +
        'mutation payload\'s returned reviewStatus. Streams are not in the local mirror, so ' +
        'no refresh is involved.' +
        STREAM_WRITE_WARNING,
      inputSchema: z.object({
        streamId: z.string().describe('Recurring stream ID (from get_recurring)'),
        reviewStatus: z.enum(['approved', 'ignored'])
          .describe('approved = confirm as recurring; ignored = dismiss the detection'),
        amount: z.number().optional()
          .describe('Correct the expected amount (signed like transactions: negative for expenses)'),
        frequency: z.string().optional()
          .describe('Correct the cadence, e.g. "weekly", "monthly", "yearly"'),
        baseDate: z.string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, 'baseDate must be YYYY-MM-DD')
          .optional()
          .describe('Correct the anchor date the cadence counts from'),
        dayOfTheMonth: z.string().optional()
          .describe('Correct the day-of-month for monthly streams'),
        isActive: z.boolean().optional().describe('Activate/deactivate the stream'),
      }),
    },
    writeHandler(async (token, args) => {
      return reviewRecurringStreamOp(token, args);
    })
  );

  server.registerTool(
    'mark_stream_not_recurring',
    {
      description: 'Remove a stream from Monarch\'s recurring list ("this is not recurring"). ' +
        'Use for stale or wrongly-detected streams. Self-verifies by re-fetching the stream ' +
        'list and confirming the stream is gone. Streams are not in the local mirror, so no ' +
        'refresh is involved; the derived per-transaction is_recurring flags update on ' +
        'Monarch\'s side over time.' +
        STREAM_WRITE_WARNING,
      inputSchema: z.object({
        streamId: z.string().describe('Recurring stream ID (from get_recurring)'),
      }),
    },
    writeHandler(async (token, args) => {
      return markStreamNotRecurringOp(token, args);
    })
  );
}

// ─── Budget tools (live API; no mirror table for budgets) ───────────────

function registerBudgetTools(server) {

  server.registerTool(
    'get_budget',
    {
      description: 'Fetch the Monarch budget from the live API for a month range: planned vs ' +
        'actual vs remaining amounts per category, per category group, flex-expense totals ' +
        '(fixed_and_flex budget system), month totals, and goal contributions. Months are ' +
        'YYYY-MM or YYYY-MM-DD (day is ignored; budgets are monthly). Omit both to get the ' +
        'current month. Read-only. NOTE: budget amounts use a positive-spend convention ' +
        '(planned 445 = plan to spend $445), unlike the transactions table where expenses ' +
        'are negative.',
      inputSchema: z.object({
        startMonth: z.string().optional()
          .describe('First month of the range, YYYY-MM or YYYY-MM-DD (defaults to the current month)'),
        endMonth: z.string().optional()
          .describe('Last month of the range (defaults to startMonth)'),
      }),
    },
    writeHandler(async (token, args) => {
      return getBudgetOp(token, args);
    })
  );

  server.registerTool(
    'set_budget_amount',
    {
      description: 'Set the planned monthly budget amount for a category, a category group ' +
        '(group-level budgeting), or the household flex-expense budget (fixed_and_flex ' +
        'system). Provide exactly one of categoryId / categoryGroupId / flex. Amounts use ' +
        'the positive-spend convention (445 = budget $445 of spending). After the write, the ' +
        'tool re-reads the budget for that month from the live API and verifies the planned ' +
        'amount took effect — check `verification` in the result. ' +
        'WRITES TO THE LIVE MONARCH ACCOUNT — confirm with the user before calling. ' +
        '(Budgets are not part of the local SQLite mirror, so no refresh is needed.)',
      inputSchema: z.object({
        amount: z.number().describe('Planned amount in dollars (positive-spend convention)'),
        month: z.string().describe('Budget month, YYYY-MM or YYYY-MM-DD'),
        categoryId: z.string().optional()
          .describe('Category ID to budget (see get_categories, monarch://categories, or get_budget)'),
        categoryGroupId: z.string().optional()
          .describe('Category group ID — only for groups with groupLevelBudgetingEnabled'),
        flex: z.boolean().optional()
          .describe('true = set the household flex-expense budget instead of a category'),
        applyToFuture: z.boolean().default(false)
          .describe('Also apply this amount to all future months'),
      }),
    },
    writeHandler(async (token, args) => {
      return setBudgetAmountOp(token, args);
    })
  );
}

// ─── Write tools (live Monarch API mutations) ───────────────────────────

function registerWriteTools(server) {

  server.registerTool(
    'update_transaction',
    {
      description: 'Update a Monarch transaction: set category, merchant name, notes, date, ' +
        'hide-from-reports, or needs-review. Returns { transaction, verification, mirror }.' +
        VERIFIED_WRITE_WARNING,
      inputSchema: z.object({
        id: z.string().describe('Monarch transaction ID (UUID)'),
        categoryId: z.string().optional()
          .describe('Category ID to assign (see get_categories or monarch://categories)'),
        merchantName: z.string().optional()
          .describe('New merchant/display name for the transaction'),
        notes: z.string().optional().describe('Notes text (replaces existing notes)'),
        date: z.string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be in YYYY-MM-DD format')
          .optional()
          .describe('Move the transaction to this date (used e.g. to re-date return credits to the original purchase date)'),
        hideFromReports: z.boolean().optional().describe('Hide transaction from reports'),
        needsReview: z.boolean().optional().describe('Mark as needing review'),
      }),
    },
    writeHandler(async (token, args) => {
      return updateTransactionOp(token, args);
    })
  );

  server.registerTool(
    'split_transaction',
    {
      description: 'Replace a Monarch transaction\'s splits. Each split gets its own amount, ' +
        'category, merchant name, and optional notes. Split amounts MUST sum exactly to the ' +
        'parent transaction amount (amounts are negative for expenses) — validated against the ' +
        'live parent amount before applying. Pass an empty splits array to remove all splits. ' +
        'Returns { transaction, verification, mirror } with the parent transaction and its splitTransactions.' +
        VERIFIED_WRITE_WARNING,
      inputSchema: z.object({
        transactionId: z.string().describe('Parent Monarch transaction ID (UUID)'),
        splits: z.array(z.object({
          amount: z.number().describe('Split amount (negative for expenses); all splits must sum to the parent amount'),
          categoryId: z.string().describe('Category ID for this split'),
          merchantName: z.string().describe('Display name for this split item'),
          notes: z.string().optional().describe('Notes for this split'),
        })).describe('Complete replacement set of splits; empty array clears existing splits'),
      }),
    },
    writeHandler(async (token, args) => {
      return splitTransactionOp(token, args);
    })
  );

  server.registerTool(
    'create_tag',
    {
      description: 'Create a new Monarch transaction tag. Returns the created tag with its ID.' +
        WRITE_WARNING,
      inputSchema: z.object({
        name: z.string().describe('Tag name'),
        color: z.string().optional().describe('Hex color, e.g. "#e07a5f"'),
      }),
    },
    writeHandler(async (token, args) => {
      return createTagOp(token, args);
    })
  );

  server.registerTool(
    'set_transaction_tags',
    {
      description: 'Replace the complete set of tags on a Monarch transaction. ' +
        'Pass ALL desired tag IDs — existing tags not included are removed; an empty array clears all tags. ' +
        'Returns { transaction, verification, mirror } with the updated tags.' +
        VERIFIED_WRITE_WARNING,
      inputSchema: z.object({
        transactionId: z.string().describe('Monarch transaction ID (UUID)'),
        tagIds: z.array(z.string())
          .describe('Complete replacement list of tag IDs (call get_tags for existing tag IDs; create_tag returns IDs for new tags)'),
      }),
    },
    writeHandler(async (token, args) => {
      return setTransactionTagsOp(token, args);
    })
  );

  registerRuleTools(server);
}

// ─── Rule tools (TransactionRuleV2 CRUD) ────────────────────────────────

const ruleCriteriaSchema = z.object({
  operator: z.enum(['contains', 'eq']),
  value: z.string(),
}).strict();

/** Criteria + action fields shared by preview_rule, create_rule, and update_rule. */
const ruleBaseFieldsSchema = {
  // Filter criteria
  merchantNameCriteria: z.array(ruleCriteriaSchema).optional()
    .describe('Match on merchant display name'),
  originalStatementCriteria: z.array(ruleCriteriaSchema).optional()
    .describe('Match on raw bank statement text'),
  amountCriteria: z.object({
    operator: z.enum(['eq', 'gt', 'lt', 'between']),
    isExpense: z.boolean(),
    value: z.number().nullable().optional(),
    valueRange: z.object({ lower: z.number(), upper: z.number() }).strict().nullable().optional()
      .describe('Required when operator is "between"'),
  }).strict().optional(),
  categoryIds: z.array(z.string()).optional()
    .describe('Only apply to transactions currently in these categories'),
  accountIds: z.array(z.string()).optional()
    .describe('Only apply to transactions in these accounts'),

  // Actions
  setCategoryAction: z.string().optional().describe('Category ID to assign'),
  setMerchantAction: z.string().optional().describe('Merchant NAME to assign (renames the transaction). Must be an existing merchant name — passing an ID or unknown name silently creates a new merchant with that literal string as its name'),
  addTagsAction: z.array(z.string()).optional().describe('Tag IDs to add'),
  reviewStatusAction: z.enum(['reviewed', 'needs_review']).optional(),
  setHideFromReportsAction: z.boolean().optional(),
  splitTransactionsAction: z.object({
    amountType: z.enum(['PERCENTAGE', 'ABSOLUTE'])
      .describe('PERCENTAGE splits use decimal fractions summing to 1.0; ABSOLUTE splits use dollar amounts (negative for expenses) and require amountCriteria with operator "eq"'),
    splitsInfo: z.array(z.object({
      merchantName: z.string(),
      categoryId: z.string(),
      amount: z.number(),
      tags: z.array(z.string()).nullable().optional(),
      hideFromReports: z.boolean().optional(),
      reviewStatus: z.string().nullable().optional(),
    }).strict()),
  }).strict().optional(),
};

/** Full rule fields for create_rule / update_rule (adds retroactive application). */
const ruleFieldsSchema = {
  ...ruleBaseFieldsSchema,
  applyToExistingTransactions: z.boolean().optional()
    .describe('Apply the rule retroactively to existing transactions'),
};

function registerRuleTools(server) {

  server.registerTool(
    'list_rules',
    {
      description: 'List all Monarch transaction rules (TransactionRuleV2) from the live API, ' +
        'including criteria, actions, and application stats. Read-only. ' +
        'Use this to find rule IDs for update_rule/delete_rule.',
      inputSchema: z.object({}),
    },
    writeHandler(async (token) => {
      return listRulesOp(token);
    })
  );

  server.registerTool(
    'preview_rule',
    {
      description: 'Preview which Monarch transactions match a proposed TransactionRuleV2 against ' +
        'the live API, along with the simulated category, merchant, tag, hide, and split changes. ' +
        'Read-only — does not create or modify any rule or transaction. Requires at least one ' +
        'criteria field; action fields are optional (criteria-only previews return match counts ' +
        'and matching transactions). Supports offset (default 0) and limit (1..100, default 30) ' +
        'pagination.',
      inputSchema: z.object({
        ...ruleBaseFieldsSchema,
        offset: z.number().int().min(0).optional()
          .describe('Pagination offset for matching preview rows (integer >= 0, default 0)'),
        limit: z.number().int().min(1).max(100).optional()
          .describe('Maximum preview rows to return (integer 1..100, default 30)'),
      }).strict(),
    },
    writeHandler(async (token, args) => {
      return previewRuleOp(token, args);
    })
  );

  server.registerTool(
    'create_rule',
    {
      description: 'Create a Monarch transaction rule that auto-applies actions (set category, ' +
        'add tags, rename, hide, split) to transactions matching criteria (merchant name, ' +
        'statement text, amount, category, account). Requires at least one criteria field and ' +
        'one action field. The API returns no rule entity on success — call list_rules to see ' +
        'the created rule.' +
        WRITE_WARNING,
      inputSchema: z.object(ruleFieldsSchema),
    },
    writeHandler(async (token, args) => {
      return createRuleOp(token, args);
    })
  );

  server.registerTool(
    'update_rule',
    {
      description: 'Update an existing Monarch transaction rule by ID. Provide only the fields ' +
        'to change (same shape as create_rule): the tool fetches the rule\'s current state, ' +
        'merges your fields over it, and writes the complete input — required because the ' +
        'Monarch API silently ignores partial inputs while reporting success. Errors if the ' +
        'rule ID does not exist. Provided fields REPLACE the current value wholesale (e.g. ' +
        'addTagsAction replaces the full tag-action list); providing merchantNameCriteria or ' +
        'originalStatementCriteria also replaces any legacy merchantCriteria on the rule. ' +
        'Not preserved across updates (returned by list_rules, but write shapes unverified): ' +
        'goal-link, business-entity, owner, notification, and needs-review-by-user actions. The ' +
        'API returns no rule entity on success — the result echoes the merged input actually ' +
        'sent; call list_rules to confirm.' +
        WRITE_WARNING,
      inputSchema: z.object({
        id: z.string().describe('Rule ID (from list_rules)'),
        ...ruleFieldsSchema,
      }),
    },
    writeHandler(async (token, args) => {
      return updateRuleOp(token, args);
    })
  );

  server.registerTool(
    'delete_rule',
    {
      description: 'Delete a Monarch transaction rule by ID. Success is determined by the ' +
        'absence of API errors: Monarch\'s own `deleted` response field is unreliable (it ' +
        'reports false even for successful deletes) and is echoed as apiDeletedField for ' +
        'debugging only — trust `deleted` in the result, not apiDeletedField.' +
        WRITE_WARNING,
      inputSchema: z.object({
        id: z.string().describe('Rule ID (from list_rules)'),
      }),
    },
    writeHandler(async (token, { id }) => {
      return deleteRuleOp(token, { id });
    })
  );
}
