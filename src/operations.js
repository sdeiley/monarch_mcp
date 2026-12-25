/**
 * Shared Monarch Money operations (zero external dependencies).
 *
 * Used by both the MCP server (src/server.js) and the CLI (src/bin/cli.js)
 * so both surfaces share identical runtime validation, fetch-merge-write
 * logic, read-back verification, and local-mirror syncing without pulling in
 * @modelcontextprotocol/sdk or zod when running the CLI standalone.
 */

import { queryDb, getSchema, getStats } from './db.js';
import { refreshDb } from './refresh.js';
import * as api from './api.js';
import {
  syncTransactionToMirror,
  verifyTransactionUpdate,
  verifyTransactionTags,
  verifyTransactionSplits,
} from './mirror.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_REFRESH_MONTHS = 1200; // 100 years; prevents Date overflow / negative ISO years
const CRITERIA_OPERATORS = new Set(['contains', 'eq']);
const AMOUNT_OPERATORS = new Set(['eq', 'gt', 'lt', 'between']);
const REVIEW_STATUS_ACTIONS = new Set(['reviewed', 'needs_review']);
const SPLIT_AMOUNT_TYPES = new Set(['PERCENTAGE', 'ABSOLUTE']);

// ─── Runtime validation helpers ─────────────────────────────────────────

function assertPlainObject(value, label = 'input') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  const proto = Object.getPrototypeOf(value);
  const isPlain =
    proto === null ||
    proto === Object.prototype ||
    (Object.prototype.toString.call(value) === '[object Object]' && Object.getPrototypeOf(proto) === null);
  if (!isPlain) {
    throw new Error(`${label} must be a JSON object.`);
  }
}

function assertKnownKeys(obj, allowedKeys, label = 'input') {
  const allowed = new Set(allowedKeys);
  const unknown = Object.keys(obj).filter(k => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`Unknown ${label} field(s): ${unknown.join(', ')}.`);
  }
}

function assertNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${fieldName} must be a non-empty string.`);
  }
}

function assertOptionalString(value, fieldName) {
  if (value !== undefined && typeof value !== 'string') {
    throw new Error(`${fieldName} must be a string.`);
  }
}

function assertOptionalNonEmptyString(value, fieldName) {
  if (value !== undefined) {
    assertNonEmptyString(value, fieldName);
  }
}

function assertOptionalBoolean(value, fieldName) {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new Error(`${fieldName} must be a boolean.`);
  }
}

function assertFiniteNumber(value, fieldName) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${fieldName} must be a finite number.`);
  }
}

function assertOptionalFiniteNumber(value, fieldName) {
  if (value !== undefined) {
    assertFiniteNumber(value, fieldName);
  }
}

function assertSafeInteger(value, fieldName, { min, max } = {}) {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    (min !== undefined && value < min) ||
    (max !== undefined && value > max)
  ) {
    if (min !== undefined && max !== undefined) {
      throw new Error(`${fieldName} must be an integer between ${min} and ${max}.`);
    }
    if (min !== undefined) {
      throw new Error(`${fieldName} must be an integer >= ${min}.`);
    }
    throw new Error(`${fieldName} must be an integer.`);
  }
}

function assertDateString(value, fieldName, message) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    throw new Error(message ?? `${fieldName} must be YYYY-MM-DD`);
  }
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    throw new Error(message ?? `${fieldName} must be a valid calendar date (YYYY-MM-DD)`);
  }
}

function assertStringArray(value, fieldName) {
  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array of strings.`);
  }
  for (let i = 0; i < value.length; i++) {
    assertNonEmptyString(value[i], `${fieldName}[${i}]`);
  }
}

// ─── Local SQLite resource operations ───────────────────────────────────

export function getSchemaOp(dbPath) {
  return getSchema(dbPath);
}

export function getStatsOp(dbPath) {
  return getStats(dbPath);
}

export function listAccountsOp(dbPath) {
  return queryDb(
    `SELECT account_id, account_name, COUNT(*) AS txn_count
     FROM transactions
     GROUP BY account_id, account_name
     ORDER BY txn_count DESC`,
    dbPath
  );
}

export function listCategoriesOp(dbPath) {
  return queryDb(
    `SELECT DISTINCT category_id, category_name, category_group, category_type
     FROM transactions
     WHERE category_id IS NOT NULL
     ORDER BY category_type, category_group, category_name`,
    dbPath
  );
}

export function listTagsOp(dbPath) {
  const rows = queryDb(
    `SELECT DISTINCT tags FROM transactions WHERE tags IS NOT NULL`,
    dbPath
  );
  // Tags are comma-separated in each row; flatten and deduplicate
  const tagSet = new Set();
  for (const row of rows) {
    for (const tag of row.tags.split(',')) {
      const trimmed = tag.trim();
      if (trimmed) tagSet.add(trimmed);
    }
  }
  return [...tagSet].sort((a, b) => a.localeCompare(b));
}

export function queryTransactionsOp(sql, dbPath) {
  assertNonEmptyString(sql, 'sql');
  return queryDb(sql, dbPath);
}

// ─── Refresh operation ──────────────────────────────────────────────────

export async function refreshTransactionsOp(token, options = {}) {
  assertPlainObject(options, 'refresh options');
  assertKnownKeys(options, ['mode', 'since', 'months', 'onBatch', 'dataDir'], 'refresh');
  const { mode = 'recent', since, months, onBatch, dataDir } = options;

  if (mode !== 'recent' && mode !== 'full') {
    throw new Error(`Invalid refresh mode "${mode}" — use "recent" or "full".`);
  }
  if (since !== undefined) {
    assertDateString(since, 'since');
  }
  if (months !== undefined) {
    assertSafeInteger(months, 'months', { min: 1, max: MAX_REFRESH_MONTHS });
  }
  if (since !== undefined && months !== undefined) {
    throw new Error('Cannot combine since and months — provide one or the other.');
  }
  if (mode === 'full' && (since !== undefined || months !== undefined)) {
    throw new Error('Cannot combine mode "full" with since or months.');
  }
  if (onBatch !== undefined && typeof onBatch !== 'function') {
    throw new Error('onBatch must be a function.');
  }
  assertOptionalNonEmptyString(dataDir, 'dataDir');

  const refreshOpts = { mode };
  if (since !== undefined) refreshOpts.since = since;
  if (months !== undefined) refreshOpts.months = months;
  if (onBatch !== undefined) refreshOpts.onBatch = onBatch;
  if (dataDir !== undefined) refreshOpts.dataDir = dataDir;
  return refreshDb(token, refreshOpts);
}

// ─── Live read operations (auth required) ───────────────────────────────

export async function getTagsOp(token) {
  return api.getTags(token);
}

export async function getCategoriesOp(token) {
  return api.getCategories(token);
}

export async function getTransactionOp(token, args = {}) {
  assertPlainObject(args, 'get_transaction');
  assertKnownKeys(args, ['id'], 'get_transaction');
  assertNonEmptyString(args.id, 'id');
  const id = args.id.trim();
  const txn = await api.getTransaction(token, id);
  if (!txn) {
    throw new Error(`Transaction ${id} not found`);
  }
  return txn;
}

export async function executeGraphqlOp(token, args = {}) {
  assertPlainObject(args, 'graphql');
  assertKnownKeys(args, ['query', 'variables', 'operationName'], 'graphql');
  const { query, variables, operationName } = args;
  assertNonEmptyString(query, 'query');
  if (variables !== undefined) {
    assertPlainObject(variables, 'variables');
  }
  assertOptionalNonEmptyString(operationName, 'operationName');
  const cleanOpName = operationName !== undefined ? operationName.trim() : undefined;
  return api.graphqlRequest(token, query, variables ?? {}, cleanOpName);
}

// ─── Transaction write operations (self-verifying + mirror sync) ────────

/**
 * Post-write confirmation: re-fetch the transaction from the live API,
 * verify the requested changes took effect, and sync the live state into
 * the local mirror.
 *
 * A read-back or sync failure is reported inside the result, never thrown —
 * the remote mutation already succeeded and must not be masked as a failure.
 *
 * @param {string|object} token
 * @param {string} transactionId
 * @param {(live: object) => Array} verify - Returns mismatches for the live txn
 * @param {object} mutationResult - Fallback transaction from the mutation payload
 * @param {string} [dbPath] - Optional mirror DB path override
 * @returns {Promise<{transaction: object, verification: object, mirror: object}>}
 */
export async function confirmTransactionWrite(token, transactionId, verify, mutationResult, dbPath) {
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

  return { transaction: live, verification, mirror: syncTransactionToMirror(live, dbPath) };
}

export async function updateTransactionOp(token, args = {}, dbPath) {
  assertPlainObject(args, 'update_transaction');
  assertKnownKeys(
    args,
    ['id', 'categoryId', 'merchantName', 'notes', 'date', 'hideFromReports', 'needsReview'],
    'update_transaction'
  );
  const { id, categoryId, merchantName, notes, date, hideFromReports, needsReview } = args;

  assertNonEmptyString(id, 'id');
  assertOptionalNonEmptyString(categoryId, 'categoryId');
  assertOptionalNonEmptyString(merchantName, 'merchantName');
  assertOptionalString(notes, 'notes');
  if (date !== undefined) {
    assertDateString(date, 'date', 'date must be in YYYY-MM-DD format');
  }
  assertOptionalBoolean(hideFromReports, 'hideFromReports');
  assertOptionalBoolean(needsReview, 'needsReview');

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
    token, id, live => verifyTransactionUpdate(input, live), mutated, dbPath
  );
}

export async function splitTransactionOp(token, args = {}, dbPath) {
  assertPlainObject(args, 'split_transaction');
  assertKnownKeys(args, ['transactionId', 'splits'], 'split_transaction');
  const { transactionId, splits } = args;

  assertNonEmptyString(transactionId, 'transactionId');
  if (!Array.isArray(splits)) {
    throw new Error('splits must be an array.');
  }

  const cleanSplits = splits.map((s, i) => {
    assertPlainObject(s, `splits[${i}]`);
    assertKnownKeys(s, ['amount', 'categoryId', 'merchantName', 'notes'], `splits[${i}]`);
    assertFiniteNumber(s.amount, `splits[${i}].amount`);
    assertNonEmptyString(s.categoryId, `splits[${i}].categoryId`);
    assertNonEmptyString(s.merchantName, `splits[${i}].merchantName`);
    assertOptionalString(s.notes, `splits[${i}].notes`);
    return {
      amount: s.amount,
      categoryId: s.categoryId,
      merchantName: s.merchantName,
      ...(s.notes !== undefined ? { notes: s.notes } : {}),
    };
  });

  if (cleanSplits.length > 0) {
    // Validate against the live parent amount, not the local mirror.
    const parent = await api.getTransaction(token, transactionId);
    if (!parent) {
      throw new Error(`Transaction ${transactionId} not found`);
    }
    const sumCents = Math.round(
      cleanSplits.reduce((total, s) => total + Math.round(s.amount * 100), 0)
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

  const mutated = await api.splitTransaction(token, transactionId, cleanSplits);
  return confirmTransactionWrite(
    token, transactionId, live => verifyTransactionSplits(cleanSplits, live), mutated, dbPath
  );
}

export async function createTagOp(token, args = {}) {
  assertPlainObject(args, 'create_tag');
  assertKnownKeys(args, ['name', 'color'], 'create_tag');
  const { name, color } = args;
  assertNonEmptyString(name, 'name');
  assertOptionalNonEmptyString(color, 'color');
  return api.createTag(token, name, color);
}

export async function setTransactionTagsOp(token, args = {}, dbPath) {
  assertPlainObject(args, 'set_transaction_tags');
  assertKnownKeys(args, ['transactionId', 'tagIds'], 'set_transaction_tags');
  const { transactionId, tagIds } = args;
  assertNonEmptyString(transactionId, 'transactionId');
  assertStringArray(tagIds, 'tagIds');
  const mutated = await api.setTransactionTags(token, transactionId, tagIds);
  return confirmTransactionWrite(
    token, transactionId, live => verifyTransactionTags(tagIds, live), mutated, dbPath
  );
}

// ─── Rule operations (TransactionRuleV2 CRUD) ───────────────────────────

export const RULE_CRITERIA_KEYS = [
  'merchantNameCriteria', 'originalStatementCriteria', 'amountCriteria',
  'categoryIds', 'accountIds',
];

export const RULE_ACTION_KEYS = [
  'setCategoryAction', 'setMerchantAction', 'addTagsAction',
  'reviewStatusAction', 'setHideFromReportsAction', 'splitTransactionsAction',
];

function validateStringCriteriaList(items, fieldName) {
  if (!Array.isArray(items)) {
    throw new Error(`${fieldName} must be an array of { operator, value } objects.`);
  }
  return items.map((item, i) => {
    assertPlainObject(item, `${fieldName}[${i}]`);
    assertKnownKeys(item, ['operator', 'value'], `${fieldName}[${i}]`);
    if (!CRITERIA_OPERATORS.has(item.operator)) {
      throw new Error(`${fieldName}[${i}].operator must be "contains" or "eq".`);
    }
    if (typeof item.value !== 'string') {
      throw new Error(`${fieldName}[${i}].value must be a string.`);
    }
    return { operator: item.operator, value: item.value };
  });
}

function validateAmountCriteria(criteria) {
  assertPlainObject(criteria, 'amountCriteria');
  assertKnownKeys(criteria, ['operator', 'isExpense', 'value', 'valueRange'], 'amountCriteria');
  if (!AMOUNT_OPERATORS.has(criteria.operator)) {
    throw new Error('amountCriteria.operator must be one of: eq, gt, lt, between.');
  }
  if (typeof criteria.isExpense !== 'boolean') {
    throw new Error('amountCriteria.isExpense must be a boolean.');
  }
  if (criteria.value !== undefined && criteria.value !== null) {
    assertFiniteNumber(criteria.value, 'amountCriteria.value');
  }
  let valueRange;
  if (criteria.valueRange !== undefined) {
    if (criteria.valueRange === null) {
      valueRange = null;
    } else {
      assertPlainObject(criteria.valueRange, 'amountCriteria.valueRange');
      assertKnownKeys(criteria.valueRange, ['lower', 'upper'], 'amountCriteria.valueRange');
      assertFiniteNumber(criteria.valueRange.lower, 'amountCriteria.valueRange.lower');
      assertFiniteNumber(criteria.valueRange.upper, 'amountCriteria.valueRange.upper');
      valueRange = { lower: criteria.valueRange.lower, upper: criteria.valueRange.upper };
    }
  }
  const out = { operator: criteria.operator, isExpense: criteria.isExpense };
  if (criteria.value !== undefined) out.value = criteria.value;
  if (criteria.valueRange !== undefined) out.valueRange = valueRange;
  return out;
}

function validateSplitTransactionsAction(action) {
  assertPlainObject(action, 'splitTransactionsAction');
  assertKnownKeys(action, ['amountType', 'splitsInfo'], 'splitTransactionsAction');
  if (!SPLIT_AMOUNT_TYPES.has(action.amountType)) {
    throw new Error('splitTransactionsAction.amountType must be "PERCENTAGE" or "ABSOLUTE".');
  }
  if (!Array.isArray(action.splitsInfo)) {
    throw new Error('splitTransactionsAction.splitsInfo must be an array.');
  }
  const splitsInfo = action.splitsInfo.map((s, i) => {
    const label = `splitTransactionsAction.splitsInfo[${i}]`;
    assertPlainObject(s, label);
    assertKnownKeys(s, ['merchantName', 'categoryId', 'amount', 'tags', 'hideFromReports', 'reviewStatus'], label);
    assertNonEmptyString(s.merchantName, `${label}.merchantName`);
    assertNonEmptyString(s.categoryId, `${label}.categoryId`);
    assertFiniteNumber(s.amount, `${label}.amount`);
    if (s.tags !== undefined && s.tags !== null) {
      assertStringArray(s.tags, `${label}.tags`);
    }
    assertOptionalBoolean(s.hideFromReports, `${label}.hideFromReports`);
    if (s.reviewStatus !== undefined && s.reviewStatus !== null && typeof s.reviewStatus !== 'string') {
      throw new Error(`${label}.reviewStatus must be a string or null.`);
    }
    const clean = {
      merchantName: s.merchantName,
      categoryId: s.categoryId,
      amount: s.amount,
    };
    if (s.tags !== undefined) clean.tags = s.tags;
    if (s.hideFromReports !== undefined) clean.hideFromReports = s.hideFromReports;
    if (s.reviewStatus !== undefined) clean.reviewStatus = s.reviewStatus;
    return clean;
  });
  return { amountType: action.amountType, splitsInfo };
}

/**
 * Validate and extract defined rule fields into a clean mutation input.
 * Mirrors `ruleFieldsSchema` in src/server.js so CLI and MCP enforce the same
 * runtime contract.
 */
export function pickRuleInput(
  args,
  { allowId = false, allowApplyToExisting = true, extraAllowedKeys = [], label } = {}
) {
  const opLabel = label ?? (allowId ? 'update_rule' : 'create_rule');
  assertPlainObject(args, opLabel);
  const allowed = [
    ...RULE_CRITERIA_KEYS,
    ...RULE_ACTION_KEYS,
    ...(allowApplyToExisting ? ['applyToExistingTransactions'] : []),
    ...(allowId ? ['id'] : []),
    ...extraAllowedKeys,
  ];
  assertKnownKeys(args, allowed, opLabel);

  const input = {};
  if (args.merchantNameCriteria !== undefined) {
    input.merchantNameCriteria = validateStringCriteriaList(args.merchantNameCriteria, 'merchantNameCriteria');
  }
  if (args.originalStatementCriteria !== undefined) {
    input.originalStatementCriteria = validateStringCriteriaList(args.originalStatementCriteria, 'originalStatementCriteria');
  }
  if (args.amountCriteria !== undefined) {
    input.amountCriteria = validateAmountCriteria(args.amountCriteria);
  }
  if (args.categoryIds !== undefined) {
    assertStringArray(args.categoryIds, 'categoryIds');
    input.categoryIds = [...args.categoryIds];
  }
  if (args.accountIds !== undefined) {
    assertStringArray(args.accountIds, 'accountIds');
    input.accountIds = [...args.accountIds];
  }
  if (args.setCategoryAction !== undefined) {
    assertNonEmptyString(args.setCategoryAction, 'setCategoryAction');
    input.setCategoryAction = args.setCategoryAction;
  }
  if (args.setMerchantAction !== undefined) {
    assertNonEmptyString(args.setMerchantAction, 'setMerchantAction');
    input.setMerchantAction = args.setMerchantAction;
  }
  if (args.addTagsAction !== undefined) {
    assertStringArray(args.addTagsAction, 'addTagsAction');
    input.addTagsAction = [...args.addTagsAction];
  }
  if (args.reviewStatusAction !== undefined) {
    if (!REVIEW_STATUS_ACTIONS.has(args.reviewStatusAction)) {
      throw new Error('reviewStatusAction must be "reviewed" or "needs_review".');
    }
    input.reviewStatusAction = args.reviewStatusAction;
  }
  if (args.setHideFromReportsAction !== undefined) {
    assertOptionalBoolean(args.setHideFromReportsAction, 'setHideFromReportsAction');
    input.setHideFromReportsAction = args.setHideFromReportsAction;
  }
  if (args.splitTransactionsAction !== undefined) {
    input.splitTransactionsAction = validateSplitTransactionsAction(args.splitTransactionsAction);
  }
  if (allowApplyToExisting && args.applyToExistingTransactions !== undefined) {
    assertOptionalBoolean(args.applyToExistingTransactions, 'applyToExistingTransactions');
    input.applyToExistingTransactions = args.applyToExistingTransactions;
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
 * Read → write conversions (HAR-validated):
 * - setCategoryAction  { id, name }        → category ID string
 * - setMerchantAction  { id, name }        → merchant NAME string (the API
 *   creates a new merchant for unknown names, so reuse the name exactly)
 * - addTagsAction      [{ id, name, ... }] → [tag ID strings]
 * - criteria fields (merchantNameCriteria, originalStatementCriteria,
 *   amountCriteria, categoryIds, accountIds, legacy merchantCriteria +
 *   merchantCriteriaUseOriginalStatement) read and write in the same shape.
 * - splitTransactionsAction's read selection matches its write shape.
 *
 * NOT round-tripped (selected by getRules for auditing; write shape unverified):
 * goal-link, business-entity, owner, notification, and needs-review-by-user actions.
 */
export function ruleToWriteInput(rule) {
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

export async function listRulesOp(token) {
  return api.getRules(token);
}

export async function previewRuleOp(token, args = {}) {
  const rule = pickRuleInput(args, {
    allowId: false,
    allowApplyToExisting: false,
    extraAllowedKeys: ['offset', 'limit'],
    label: 'preview_rule',
  });

  const { offset = 0, limit = 30 } = args;
  assertSafeInteger(offset, 'offset', { min: 0 });
  assertSafeInteger(limit, 'limit', { min: 1, max: 100 });

  const hasCriteria = RULE_CRITERIA_KEYS.some(k => {
    const v = rule[k];
    return Array.isArray(v) ? v.length > 0 : v !== undefined;
  });
  if (!hasCriteria) {
    throw new Error(
      'At least one criteria field is required: merchantNameCriteria, originalStatementCriteria, amountCriteria, categoryIds, or accountIds.'
    );
  }

  return api.previewRule(token, rule, { offset, limit });
}

export async function createRuleOp(token, args = {}) {
  const input = pickRuleInput(args, { allowId: false });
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
}

export async function updateRuleOp(token, args = {}) {
  const overrides = pickRuleInput(args, { allowId: true });
  assertNonEmptyString(args.id, 'id');
  if (Object.keys(overrides).length === 0) {
    throw new Error(
      'No update fields provided. Supply at least one rule criteria, action, or applyToExistingTransactions field.'
    );
  }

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
}

export async function deleteRuleOp(token, args = {}) {
  assertPlainObject(args, 'delete_rule');
  assertKnownKeys(args, ['id'], 'delete_rule');
  assertNonEmptyString(args.id, 'id');
  return api.deleteRule(token, args.id);
}

// ─── Budget operations (live API; no mirror table for budgets) ──────────

/** Normalize "YYYY-MM" or "YYYY-MM-DD" to the first of the month. */
export function toMonthStart(value) {
  if (typeof value !== 'string') {
    throw new Error(`Invalid month "${value}" — use YYYY-MM or YYYY-MM-DD.`);
  }
  const m = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(value);
  if (!m) throw new Error(`Invalid month "${value}" — use YYYY-MM or YYYY-MM-DD.`);
  return `${m[1]}-${m[2]}-01`;
}

/**
 * Reshape the raw Common_BudgetDataQuery response into a compact structure
 * with category/group names resolved (the raw response keys budget rows by
 * bare category IDs).
 */
export function shapeBudget(data) {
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

export async function getBudgetOp(token, args = {}) {
  assertPlainObject(args, 'get_budget');
  assertKnownKeys(args, ['startMonth', 'endMonth'], 'get_budget');
  const { startMonth, endMonth } = args;
  const start = toMonthStart(startMonth !== undefined ? startMonth : new Date().toISOString().slice(0, 10));
  const end = toMonthStart(endMonth !== undefined ? endMonth : start);
  const data = await api.getBudgetData(token, start, end);
  return shapeBudget(data);
}

export async function setBudgetAmountOp(token, args = {}) {
  assertPlainObject(args, 'set_budget_amount');
  assertKnownKeys(
    args,
    ['amount', 'month', 'categoryId', 'categoryGroupId', 'flex', 'applyToFuture'],
    'set_budget_amount'
  );
  const { amount, month, categoryId, categoryGroupId, flex, applyToFuture = false } = args;

  assertFiniteNumber(amount, 'amount');
  assertNonEmptyString(month, 'month');
  assertOptionalNonEmptyString(categoryId, 'categoryId');
  assertOptionalNonEmptyString(categoryGroupId, 'categoryGroupId');
  assertOptionalBoolean(flex, 'flex');
  if (typeof applyToFuture !== 'boolean') {
    throw new Error('applyToFuture must be a boolean.');
  }

  const targetCount = [
    categoryId !== undefined,
    categoryGroupId !== undefined,
    flex === true,
  ].filter(Boolean).length;
  if (targetCount !== 1) {
    throw new Error('Provide exactly one of: categoryId, categoryGroupId, or flex: true.');
  }
  const startDate = toMonthStart(month);

  let budgetItem;
  if (flex === true) {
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
    if (flex === true) {
      live = data.budgetData?.monthlyAmountsForFlexExpense?.monthlyAmounts
        ?.find(m => m.month === startDate);
    } else {
      const rows = categoryId !== undefined
        ? data.budgetData?.monthlyAmountsByCategory
        : data.budgetData?.monthlyAmountsByCategoryGroup;
      const row = (rows ?? []).find(r =>
        (categoryId !== undefined ? r.category?.id === categoryId : r.categoryGroup?.id === categoryGroupId));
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
}

// ─── Recurring operations (live API; the mirror has only is_recurring) ──

/**
 * Merge the two stream reads (metadata + forecast/category/account) into one
 * row per stream, keyed by stream id.
 */
export function shapeRecurringStreams(metaRows, overviewRows) {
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
export function shapeRecurringItems(agg) {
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

export async function getRecurringOp(token, args = {}) {
  assertPlainObject(args, 'get_recurring');
  assertKnownKeys(args, ['startDate', 'endDate'], 'get_recurring');
  const { startDate, endDate } = args;

  const hasStart = startDate !== undefined;
  const hasEnd = endDate !== undefined;
  if (hasStart !== hasEnd) {
    throw new Error('Provide both startDate and endDate, or neither.');
  }
  if (hasStart) {
    assertDateString(startDate, 'startDate', 'startDate must be YYYY-MM-DD');
    assertDateString(endDate, 'endDate', 'endDate must be YYYY-MM-DD');
  }

  const [metaRows, overviewRows] = await Promise.all([
    api.getRecurringStreams(token),
    api.getRecurringStreamsOverview(token),
  ]);
  const result = { streams: shapeRecurringStreams(metaRows, overviewRows) };
  if (hasStart) {
    Object.assign(result, shapeRecurringItems(
      await api.getRecurringItems(token, startDate, endDate)
    ));
  }
  return result;
}

export async function reviewRecurringStreamOp(token, args = {}) {
  assertPlainObject(args, 'review_recurring_stream');
  assertKnownKeys(
    args,
    ['streamId', 'reviewStatus', 'amount', 'frequency', 'baseDate', 'dayOfTheMonth', 'isActive'],
    'review_recurring_stream'
  );
  const { streamId, reviewStatus, amount, frequency, baseDate, dayOfTheMonth, isActive } = args;

  assertNonEmptyString(streamId, 'streamId');
  if (reviewStatus !== 'approved' && reviewStatus !== 'ignored') {
    throw new Error('reviewStatus must be "approved" or "ignored".');
  }
  assertOptionalFiniteNumber(amount, 'amount');
  assertOptionalNonEmptyString(frequency, 'frequency');
  if (baseDate !== undefined) {
    assertDateString(baseDate, 'baseDate', 'baseDate must be YYYY-MM-DD');
  }
  assertOptionalString(dayOfTheMonth, 'dayOfTheMonth');
  assertOptionalBoolean(isActive, 'isActive');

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
}

export async function markStreamNotRecurringOp(token, args = {}) {
  assertPlainObject(args, 'mark_stream_not_recurring');
  assertKnownKeys(args, ['streamId'], 'mark_stream_not_recurring');
  const { streamId } = args;
  assertNonEmptyString(streamId, 'streamId');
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
}
