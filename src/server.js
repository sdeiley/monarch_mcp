/**
 * Monarch Money MCP Server.
 *
 * Exposes local transaction data as MCP resources and tools.
 * Reads from local SQLite database and auth token for API access.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { queryDb, getSchema } from './db.js';
import { loadToken } from './token.js';
import { refreshDb } from './refresh.js';
import * as api from './api.js';
import {
  syncTransactionToMirror, verifyTransactionUpdate,
  verifyTransactionTags, verifyTransactionSplits,
} from './mirror.js';

export const SERVER_NAME = 'monarch-money';
export const SERVER_VERSION = '0.9.0';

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
 * Wrap a write tool handler: loads the token, runs the mutation, and
 * formats success/error as MCP tool results. Never includes the token
 * in error output.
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
        '- For lists of accounts, categories, or tags → read the monarch:// resource (fast, pre-computed)\n' +
        '- For filtered/aggregated transaction queries → use query_transactions tool with SQL\n' +
        '- To update the local mirror from the live API → use refresh_transactions tool\n\n' +
        'WRITE TOOLS (update_transaction, split_transaction, create_tag, set_transaction_tags, ' +
        'create_rule, update_rule, delete_rule) mutate the user\'s REAL Monarch account. ' +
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
        'expected-vs-actual amountDiff) for a date range — read-only; streams are not ' +
        'mirrored, the mirror only has the derived per-transaction is_recurring flag. ' +
        'Transaction/category/tag IDs come from the local mirror (query_transactions and ' +
        'monarch:// resources); rule IDs come from list_rules.\n\n' +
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
      const { schema, metadata } = getSchema();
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
      const rows = queryDb(
        `SELECT account_id, account_name, COUNT(*) AS txn_count
         FROM transactions
         GROUP BY account_id, account_name
         ORDER BY txn_count DESC`
      );
      return { contents: [{ uri: uri.href, text: JSON.stringify(rows) }] };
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
      const rows = queryDb(
        `SELECT DISTINCT category_id, category_name, category_group, category_type
         FROM transactions
         WHERE category_id IS NOT NULL
         ORDER BY category_type, category_group, category_name`
      );
      return { contents: [{ uri: uri.href, text: JSON.stringify(rows) }] };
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
      const rows = queryDb(
        `SELECT DISTINCT tags FROM transactions WHERE tags IS NOT NULL`
      );
      // Tags are comma-separated in each row; flatten and deduplicate
      const tagSet = new Set();
      for (const row of rows) {
        for (const tag of row.tags.split(',')) {
          const trimmed = tag.trim();
          if (trimmed) tagSet.add(trimmed);
        }
      }
      const sorted = [...tagSet].sort((a, b) => a.localeCompare(b));
      return { contents: [{ uri: uri.href, text: JSON.stringify(sorted) }] };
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
        const rows = queryDb(sql);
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
        'Use "recent" for last 3 months (fast) or "full" for complete history (slow).',
      inputSchema: z.object({
        mode: z.enum(['recent', 'full']).default('recent')
          .describe('recent = last 3 months, full = all history'),
      }),
    },
    async ({ mode }) => {
      try {
        const token = loadToken();
        const result = await refreshDb(token, { mode });
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err.message }],
        };
      }
    }
  );

  registerWriteTools(server);
  registerBudgetTools(server);
  registerRecurringTools(server);
}

// ─── Recurring tools (live API; the mirror has only the per-txn is_recurring flag) ─

/**
 * Merge the two stream reads (metadata + forecast/category/account) into one
 * row per stream, keyed by stream id.
 */
function shapeRecurringStreams(metaRows, overviewRows) {
  const overviewById = new Map(
    (overviewRows ?? []).map(row => [row.stream.id, row])
  );
  return (metaRows ?? []).map(({ stream }) => {
    const overview = overviewById.get(stream.id);
    return {
      streamId: stream.id,
      name: stream.name,
      merchantId: stream.merchant?.id ?? null,
      merchantName: overview?.stream.merchant?.name ?? null,
      recurringType: stream.recurringType,
      frequency: stream.frequency,
      expectedAmount: stream.amount,
      isApproximate: stream.isApproximate,
      isActive: overview?.stream.isActive ?? null,
      reviewStatus: stream.reviewStatus,
      baseDate: stream.baseDate,
      dayOfTheMonth: stream.dayOfTheMonth,
      nextForecasted: overview?.nextForecastedTransaction ?? null,
      category: overview?.category ?? null,
      account: overview?.account ?? null,
      isLiability: stream.creditReportLiabilityAccount != null || undefined,
    };
  });
}

/** Flatten the status-grouped items into one array with a status field. */
function shapeRecurringItems(agg) {
  const items = [];
  for (const group of agg.groups ?? []) {
    for (const r of group.results ?? []) {
      items.push({
        status: group.groupBy?.status ?? null,
        date: r.date,
        streamId: r.stream?.id ?? null,
        name: r.stream?.name ?? null,
        frequency: r.stream?.frequency ?? null,
        expectedAmount: r.stream?.amount ?? null,
        actualAmount: r.amount,
        amountDiff: r.amountDiff,
        transactionId: r.transactionId,
        isPast: r.isPast,
        isLate: r.isLate || undefined,
        isMissed: r.isMissed || undefined,
        isCompleted: r.isCompleted,
        markedPaidAt: r.markedPaidAt ?? undefined,
        category: r.category ?? null,
        account: r.account ?? null,
      });
    }
  }
  items.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return { items, summary: agg.aggregatedSummary ?? null };
}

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
    writeHandler(async (token, { startDate, endDate }) => {
      if ((startDate == null) !== (endDate == null)) {
        throw new Error('Provide both startDate and endDate, or neither.');
      }
      const [metaRows, overviewRows] = await Promise.all([
        api.getRecurringStreams(token),
        api.getRecurringStreamsOverview(token),
      ]);
      const result = { streams: shapeRecurringStreams(metaRows, overviewRows) };
      if (startDate != null) {
        Object.assign(result, shapeRecurringItems(
          await api.getRecurringItems(token, startDate, endDate)
        ));
      }
      return result;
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
    writeHandler(async (token, { streamId, reviewStatus, amount, frequency, baseDate, dayOfTheMonth, isActive }) => {
      const input = { streamId, reviewStatus };
      if (amount !== undefined) input.amount = amount;
      if (frequency !== undefined) input.frequency = frequency;
      if (baseDate !== undefined) input.baseDate = baseDate;
      if (dayOfTheMonth !== undefined) input.dayOfTheMonth = dayOfTheMonth;
      if (isActive !== undefined) input.isActive = isActive;

      const stream = await api.reviewRecurringStream(token, input);
      const verification = stream?.reviewStatus === reviewStatus
        ? { verified: true }
        : {
            verified: false,
            liveReviewStatus: stream?.reviewStatus ?? null,
            warning: `The mutation returned reviewStatus "${stream?.reviewStatus}" instead of ` +
              `the requested "${reviewStatus}" — inform the user.`,
          };
      return { stream, verification };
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
    writeHandler(async (token, { streamId }) => {
      const result = await api.markStreamAsNotRecurring(token, streamId);

      // The resolver silently no-ops on unknown IDs (success=false, no
      // error — verified live 2026-07-28), so success=false means the
      // stream was not removed, even though it is absent from the list.
      if (!result.success) {
        return {
          ...result,
          verification: {
            verified: false,
            warning: `The API reported success=false for stream ${streamId} — it was not ` +
              'removed (the ID may not exist; check get_recurring). Inform the user.',
          },
        };
      }

      let verification;
      try {
        const rows = await api.getRecurringStreams(token);
        const stillThere = (rows ?? []).some(r => r.stream.id === streamId);
        verification = stillThere
          ? {
              verified: false,
              warning: `The mutation reported success but stream ${streamId} still appears ` +
                'in the live stream list — inform the user.',
            }
          : { verified: true };
      } catch (err) {
        verification = {
          verified: false,
          warning: `The write succeeded but the stream-list read-back failed (${err.message}).`,
        };
      }
      return { ...result, verification };
    })
  );
}

// ─── Budget tools (live API; no mirror table for budgets) ───────────────

/** Normalize "YYYY-MM" or "YYYY-MM-DD" to the first of the month. */
function toMonthStart(value) {
  const m = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(value);
  if (!m) throw new Error(`Invalid month "${value}" — use YYYY-MM or YYYY-MM-DD.`);
  return `${m[1]}-${m[2]}-01`;
}

/**
 * Reshape the raw Common_BudgetDataQuery response into a compact structure
 * with category/group names resolved (the raw response keys budget rows by
 * bare category IDs).
 */
function shapeBudget(data) {
  const categoryIndex = new Map();
  const groupIndex = new Map();
  for (const group of data.categoryGroups ?? []) {
    groupIndex.set(group.id, group);
    for (const cat of group.categories ?? []) {
      categoryIndex.set(cat.id, { ...cat, groupId: group.id, groupName: group.name });
    }
  }

  const compactMonths = (monthlyAmounts) => (monthlyAmounts ?? []).map(m => {
    const out = {
      month: m.month,
      planned: m.plannedCashFlowAmount,
      actual: m.actualAmount,
      remaining: m.remainingAmount,
    };
    if (m.plannedSetAsideAmount) out.plannedSetAside = m.plannedSetAsideAmount;
    if (m.rolloverType) {
      out.rolloverType = m.rolloverType;
      out.priorRollover = m.previousMonthRolloverAmount;
      out.cumulativeActual = m.cumulativeActualAmount;
      if (m.rolloverTargetAmount != null) out.rolloverTarget = m.rolloverTargetAmount;
    }
    return out;
  });

  return {
    budgetSystem: data.budgetSystem,
    budgetStatus: data.budgetStatus,
    totalsByMonth: data.budgetData?.totalsByMonth ?? [],
    categories: (data.budgetData?.monthlyAmountsByCategory ?? []).map(row => {
      const cat = categoryIndex.get(row.category.id);
      return {
        categoryId: row.category.id,
        name: cat?.name ?? null,
        group: cat?.groupName ?? null,
        groupId: cat?.groupId ?? null,
        variability: cat?.budgetVariability ?? null,
        excludeFromBudget: cat?.excludeFromBudget || undefined,
        months: compactMonths(row.monthlyAmounts),
      };
    }),
    categoryGroups: (data.budgetData?.monthlyAmountsByCategoryGroup ?? []).map(row => {
      const group = groupIndex.get(row.categoryGroup.id);
      return {
        categoryGroupId: row.categoryGroup.id,
        name: group?.name ?? null,
        type: group?.type ?? null,
        variability: group?.budgetVariability ?? null,
        groupLevelBudgetingEnabled: group?.groupLevelBudgetingEnabled ?? null,
        months: compactMonths(row.monthlyAmounts),
      };
    }),
    flexExpense: data.budgetData?.monthlyAmountsForFlexExpense
      ? {
          budgetVariability: data.budgetData.monthlyAmountsForFlexExpense.budgetVariability,
          months: compactMonths(data.budgetData.monthlyAmountsForFlexExpense.monthlyAmounts),
        }
      : null,
    goals: (data.goalsV2 ?? [])
      .filter(g => !g.archivedAt)
      .map(g => ({
        goalId: g.id,
        name: g.name,
        plannedContributions: g.plannedContributions ?? [],
        actualContributionsByMonth: g.monthlyContributionSummaries ?? [],
      })),
  };
}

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
    writeHandler(async (token, { startMonth, endMonth }) => {
      const start = toMonthStart(startMonth ?? new Date().toISOString().slice(0, 10));
      const end = toMonthStart(endMonth ?? start);
      const data = await api.getBudgetData(token, start, end);
      return shapeBudget(data);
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
          .describe('Category ID to budget (see monarch://categories or get_budget)'),
        categoryGroupId: z.string().optional()
          .describe('Category group ID — only for groups with groupLevelBudgetingEnabled'),
        flex: z.boolean().optional()
          .describe('true = set the household flex-expense budget instead of a category'),
        applyToFuture: z.boolean().default(false)
          .describe('Also apply this amount to all future months'),
      }),
    },
    writeHandler(async (token, { amount, month, categoryId, categoryGroupId, flex, applyToFuture }) => {
      const targets = [categoryId, categoryGroupId, flex ? 'flex' : undefined]
        .filter(t => t !== undefined);
      if (targets.length !== 1) {
        throw new Error('Provide exactly one of: categoryId, categoryGroupId, or flex: true.');
      }
      const startDate = toMonthStart(month);

      let budgetItem;
      if (flex) {
        budgetItem = await api.updateFlexBudgetItem(token, {
          startDate, amount, applyToFuture,
        });
      } else {
        budgetItem = await api.updateBudgetItem(token, {
          startDate,
          timeframe: 'month',
          amount,
          applyToFuture,
          categoryId,
          categoryGroupId,
        });
      }

      // Read-back verification against the live budget for that month.
      let verification;
      try {
        const data = await api.getBudgetData(token, startDate, startDate);
        let live;
        if (flex) {
          live = data.budgetData?.monthlyAmountsForFlexExpense?.monthlyAmounts
            ?.find(m => m.month === startDate);
        } else {
          const rows = categoryId
            ? data.budgetData?.monthlyAmountsByCategory
            : data.budgetData?.monthlyAmountsByCategoryGroup;
          const row = (rows ?? []).find(r =>
            (categoryId ? r.category?.id === categoryId : r.categoryGroup?.id === categoryGroupId));
          live = row?.monthlyAmounts?.find(m => m.month === startDate);
        }
        const livePlanned = live?.plannedCashFlowAmount;
        verification = livePlanned === amount
          ? { verified: true }
          : {
              verified: false,
              livePlanned: livePlanned ?? null,
              warning: 'The write returned success but the live planned amount for ' +
                `${startDate} reads back as ${livePlanned ?? 'missing'} instead of ${amount}. ` +
                'Check the target ID (group targets require groupLevelBudgetingEnabled) and ' +
                'inform the user.',
            };
      } catch (err) {
        verification = {
          verified: false,
          warning: `The write succeeded but the read-back failed (${err.message}).`,
        };
      }

      return { budgetItem, verification };
    })
  );
}

// ─── Write tools (live Monarch API mutations) ───────────────────────────

/**
 * Post-write confirmation: re-fetch the transaction from the live API,
 * verify the requested changes took effect, and sync the live state into
 * the local mirror.
 *
 * A read-back or sync failure is reported inside the result, never thrown —
 * the remote mutation already succeeded and must not be masked as a failure.
 *
 * @param {string} token
 * @param {string} transactionId
 * @param {(live: object) => Array} verify - Returns mismatches for the live txn
 * @param {object} mutationResult - Fallback transaction from the mutation payload
 * @returns {Promise<{transaction: object, verification: object, mirror: object}>}
 */
async function confirmTransactionWrite(token, transactionId, verify, mutationResult) {
  let live;
  try {
    live = await api.getTransaction(token, transactionId);
  } catch (err) {
    return {
      transaction: mutationResult,
      verification: {
        verified: false,
        warning: 'The write succeeded, but the confirmation read-back failed ' +
          `(${err.message}). The local mirror was NOT updated — run refresh_transactions ` +
          'before relying on it for this transaction.',
      },
      mirror: { synced: false, reason: 'read-back failed' },
    };
  }

  if (!live) {
    return {
      transaction: mutationResult,
      verification: {
        verified: false,
        warning: `The write succeeded, but transaction ${transactionId} was not found on ` +
          'read-back. The local mirror was NOT updated — run refresh_transactions.',
      },
      mirror: { synced: false, reason: 'transaction not found on read-back' },
    };
  }

  const mismatches = verify(live);
  const verification = mismatches.length === 0
    ? { verified: true }
    : {
        verified: false,
        mismatches,
        warning: 'The live transaction does not match the requested changes — a Monarch ' +
          'rule or concurrent edit may have overridden them. The mirror was synced to the ' +
          'LIVE state shown in `transaction`. Inform the user before retrying.',
      };

  return { transaction: live, verification, mirror: syncTransactionToMirror(live) };
}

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
          .describe('Category ID to assign (see monarch://categories)'),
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
    writeHandler(async (token, { id, categoryId, merchantName, notes, date, hideFromReports, needsReview }) => {
      const input = { id };
      if (categoryId !== undefined) input.category = categoryId;
      if (merchantName !== undefined) input.name = merchantName;
      if (notes !== undefined) input.notes = notes;
      if (date !== undefined) input.date = date;
      if (hideFromReports !== undefined) input.hideFromReports = hideFromReports;
      if (needsReview !== undefined) input.needsReview = needsReview;

      if (Object.keys(input).length === 1) {
        throw new Error(
          'No update fields provided. Supply at least one of: categoryId, merchantName, notes, date, hideFromReports, needsReview.'
        );
      }

      const mutated = await api.updateTransaction(token, input);
      return confirmTransactionWrite(
        token, id, live => verifyTransactionUpdate(input, live), mutated
      );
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
    writeHandler(async (token, { transactionId, splits }) => {
      if (splits.length > 0) {
        // Validate against the live parent amount, not the local mirror.
        const parent = await api.getTransaction(token, transactionId);
        if (!parent) {
          throw new Error(`Transaction ${transactionId} not found`);
        }
        const sumCents = Math.round(
          splits.reduce((total, s) => total + Math.round(s.amount * 100), 0)
        );
        const parentCents = Math.round(parent.amount * 100);
        if (sumCents !== parentCents) {
          throw new Error(
            `Split amounts sum to ${(sumCents / 100).toFixed(2)} but the transaction amount is ` +
            `${(parentCents / 100).toFixed(2)}. Splits must sum exactly to the parent amount ` +
            '(remember: amounts are negative for expenses).'
          );
        }
      }

      const mutated = await api.splitTransaction(token, transactionId, splits);
      return confirmTransactionWrite(
        token, transactionId, live => verifyTransactionSplits(splits, live), mutated
      );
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
    writeHandler(async (token, { name, color }) => {
      return api.createTag(token, name, color);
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
          .describe('Complete replacement list of tag IDs (see monarch://tags for names; create_tag returns IDs)'),
      }),
    },
    writeHandler(async (token, { transactionId, tagIds }) => {
      const mutated = await api.setTransactionTags(token, transactionId, tagIds);
      return confirmTransactionWrite(
        token, transactionId, live => verifyTransactionTags(tagIds, live), mutated
      );
    })
  );

  registerRuleTools(server);
}

// ─── Rule tools (TransactionRuleV2 CRUD) ────────────────────────────────

const ruleCriteriaSchema = z.object({
  operator: z.enum(['contains', 'eq']),
  value: z.string(),
});

/** Shared criteria + action fields for create_rule / update_rule. */
const ruleFieldsSchema = {
  // Filter criteria
  merchantNameCriteria: z.array(ruleCriteriaSchema).optional()
    .describe('Match on merchant display name'),
  originalStatementCriteria: z.array(ruleCriteriaSchema).optional()
    .describe('Match on raw bank statement text'),
  amountCriteria: z.object({
    operator: z.enum(['eq', 'gt', 'lt', 'between']),
    isExpense: z.boolean(),
    value: z.number().nullable().optional(),
    valueRange: z.object({ lower: z.number(), upper: z.number() }).nullable().optional()
      .describe('Required when operator is "between"'),
  }).optional(),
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
    })),
  }).optional(),
  applyToExistingTransactions: z.boolean().optional()
    .describe('Apply the rule retroactively to existing transactions'),
};

const RULE_CRITERIA_KEYS = [
  'merchantNameCriteria', 'originalStatementCriteria', 'amountCriteria',
  'categoryIds', 'accountIds',
];
const RULE_ACTION_KEYS = [
  'setCategoryAction', 'setMerchantAction', 'addTagsAction',
  'reviewStatusAction', 'setHideFromReportsAction', 'splitTransactionsAction',
];

/** Copy only defined rule fields from tool args into a mutation input. */
function pickRuleInput(args) {
  const input = {};
  for (const key of [...RULE_CRITERIA_KEYS, ...RULE_ACTION_KEYS, 'applyToExistingTransactions']) {
    if (args[key] !== undefined) input[key] = args[key];
  }
  return input;
}

/**
 * Convert a rule as read from getRules (read shape) into the write shape
 * accepted by UpdateTransactionRuleInput, so the caller's partial update can
 * be merged over the rule's full current state. The Monarch update mutation
 * silently ignores partial inputs (verified live 2026-07-15: an input with
 * only criteria + applyToExistingTransactions returned success but changed
 * nothing), so every update must resend the complete rule.
 *
 * Read → write conversions (per docs/api-reference.md, HAR-validated):
 * - setCategoryAction  { id, name }        → category ID string
 * - setMerchantAction  { id, name }        → merchant NAME string (the API
 *   creates a new merchant for unknown names, so reuse the name exactly)
 * - addTagsAction      [{ id, name, ... }] → [tag ID strings]
 * - criteria fields (merchantNameCriteria, originalStatementCriteria,
 *   amountCriteria, categoryIds, accountIds, legacy merchantCriteria +
 *   merchantCriteriaUseOriginalStatement) read and write in the same shape.
 * - splitTransactionsAction's read selection matches its write shape.
 *
 * NOT round-tripped (not in the getRules selection; write shape unverified):
 * goal-link, business-entity, notification, and needs-review-by-user actions.
 */
function ruleToWriteInput(rule) {
  const input = {};
  const copy = (key, value) => {
    if (value !== null && value !== undefined) input[key] = value;
  };

  // Criteria — read shape === write shape.
  copy('merchantCriteria', rule.merchantCriteria);
  copy('merchantCriteriaUseOriginalStatement', rule.merchantCriteriaUseOriginalStatement);
  copy('merchantNameCriteria', rule.merchantNameCriteria);
  copy('originalStatementCriteria', rule.originalStatementCriteria);
  copy('amountCriteria', rule.amountCriteria);
  copy('categoryIds', rule.categoryIds);
  copy('accountIds', rule.accountIds);

  // Actions — objects read back must be written as bare strings.
  copy('setCategoryAction', rule.setCategoryAction?.id);
  copy('setMerchantAction', rule.setMerchantAction?.name);
  if (rule.addTagsAction != null) {
    input.addTagsAction = rule.addTagsAction.map(t => t.id);
  }
  copy('reviewStatusAction', rule.reviewStatusAction);
  copy('setHideFromReportsAction', rule.setHideFromReportsAction);
  copy('splitTransactionsAction', rule.splitTransactionsAction);

  return input;
}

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
      return api.getRules(token);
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
      const input = pickRuleInput(args);
      if (!RULE_CRITERIA_KEYS.some(k => input[k] !== undefined)) {
        throw new Error(
          'At least one criteria field is required: merchantNameCriteria, originalStatementCriteria, amountCriteria, categoryIds, or accountIds.'
        );
      }
      if (!RULE_ACTION_KEYS.some(k => input[k] !== undefined)) {
        throw new Error(
          'At least one action field is required: setCategoryAction, setMerchantAction, addTagsAction, reviewStatusAction, setHideFromReportsAction, or splitTransactionsAction.'
        );
      }
      return api.createRule(token, input);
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
        'Not preserved across updates (rare; not returned by list_rules): goal-link, ' +
        'business-entity, notification, and needs-review-by-user actions. The API returns no ' +
        'rule entity on success — the result echoes the merged input actually sent; call ' +
        'list_rules to confirm.' +
        WRITE_WARNING,
      inputSchema: z.object({
        id: z.string().describe('Rule ID (from list_rules)'),
        ...ruleFieldsSchema,
      }),
    },
    writeHandler(async (token, args) => {
      // Fetch-merge-write: the update mutation silently no-ops on partial
      // input, so merge the caller's fields over the rule's current state
      // and always send the complete rule.
      const rules = await api.getRules(token);
      const current = rules.find(r => r.id === args.id);
      if (!current) {
        throw new Error(
          `Rule ${args.id} not found. Call list_rules to get valid rule IDs.`
        );
      }

      const base = ruleToWriteInput(current);
      const overrides = pickRuleInput(args);
      // New-style merchant/statement criteria supersede the legacy
      // representation — keeping both would AND the two criteria sets.
      if (overrides.merchantNameCriteria !== undefined ||
          overrides.originalStatementCriteria !== undefined) {
        delete base.merchantCriteria;
        delete base.merchantCriteriaUseOriginalStatement;
      }

      const input = { ...base, ...overrides, id: args.id };
      const result = await api.updateRule(token, input);
      return { ...result, input };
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
      return api.deleteRule(token, id);
    })
  );
}
