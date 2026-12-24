import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getSchemaOp,
  listAccountsOp,
  listCategoriesOp,
  listTagsOp,
  queryTransactionsOp,
  refreshTransactionsOp,
  updateTransactionOp,
  splitTransactionOp,
  createTagOp,
  setTransactionTagsOp,
  listRulesOp,
  createRuleOp,
  updateRuleOp,
  deleteRuleOp,
  getBudgetOp,
  setBudgetAmountOp,
  getRecurringOp,
  reviewRecurringStreamOp,
  markStreamNotRecurringOp,
  toMonthStart,
  ruleToWriteInput,
} from '../src/operations.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DB = path.join(__dirname, 'fixtures', 'monarch.db');
const FAKE_TOKEN = 'fake-ops-test-token';

function makeTempDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monarch-ops-test-'));
  fs.copyFileSync(FIXTURE_DB, path.join(dir, 'monarch.db'));
  return dir;
}

function makeTxn({
  id = 'txn-002',
  amount = -15.99,
  date = '2026-01-16',
  notes = 'Monthly subscription',
  merchantName = 'Netflix',
  categoryId = 'cat-002',
  categoryName = 'Subscriptions',
  tags = [],
  hasSplitTransactions = false,
  splitTransactions = [],
} = {}) {
  return {
    id,
    amount,
    pending: false,
    date,
    originalDate: date,
    hideFromReports: false,
    needsReview: false,
    plaidName: 'NETFLIX.COM',
    notes,
    isRecurring: true,
    isSplitTransaction: false,
    hasSplitTransactions,
    merchant: { id: 'merch-002', name: merchantName },
    category: { id: categoryId, name: categoryName, group: { id: 'grp-1', name: 'Travel & Lifestyle', type: 'expense' } },
    account: { id: 'acct-002', displayName: 'Credit Card (...5678)' },
    tags,
    originalTransaction: null,
    splitTransactions,
  };
}

describe('operations (local SQLite)', () => {
  it('reads schema, accounts, categories, tags, and queries against fixture DB', () => {
    const schema = getSchemaOp(FIXTURE_DB);
    assert.ok(schema.schema.includes('TABLE: transactions'));
    assert.equal(schema.metadata.length, 4);

    const accounts = listAccountsOp(FIXTURE_DB);
    assert.equal(accounts.length, 3);
    assert.equal(accounts[0].account_id, 'acct-001');
    assert.equal(accounts[0].txn_count, 3);

    const categories = listCategoriesOp(FIXTURE_DB);
    assert.equal(categories.length, 5);

    const tags = listTagsOp(FIXTURE_DB);
    assert.deepEqual(tags, ['Grocery']);

    const rows = queryTransactionsOp('SELECT id FROM transactions ORDER BY id', FIXTURE_DB);
    assert.equal(rows.length, 5);
  });

  it('rejects empty SQL and non-read-only SQL', () => {
    assert.throws(() => queryTransactionsOp('', FIXTURE_DB), /non-empty string/i);
    assert.throws(() => queryTransactionsOp('DELETE FROM transactions', FIXTURE_DB), /SELECT/i);
  });
});

describe('operations (live API with mocked fetch)', () => {
  let originalFetch;
  let originalDataDir;
  let tmpDir;
  let calls;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalDataDir = process.env.MONARCH_DATA_DIR;
    tmpDir = makeTempDataDir();
    process.env.MONARCH_DATA_DIR = tmpDir;
    calls = [];
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalDataDir === undefined) delete process.env.MONARCH_DATA_DIR;
    else process.env.MONARCH_DATA_DIR = originalDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function mockFetchSequence(...responses) {
    let idx = 0;
    globalThis.fetch = (url, opts) => {
      const body = JSON.parse(opts.body);
      calls.push({ url, opts, body });
      const entry = responses[Math.min(idx, responses.length - 1)];
      idx++;
      if (entry instanceof Error) return Promise.reject(entry);
      return Promise.resolve({
        ok: entry.ok ?? true,
        status: entry.status ?? 200,
        json: () => Promise.resolve(entry.json ?? { data: entry }),
        text: () => Promise.resolve(entry.text ?? ''),
      });
    };
  }

  it('refreshTransactionsOp validates mode and refreshes temp DB', async () => {
    await assert.rejects(() => refreshTransactionsOp(FAKE_TOKEN, { mode: 'weekly' }), /recent.*full/i);

    mockFetchSequence({
      allTransactions: {
        totalCount: 1,
        results: [makeTxn({ id: 'txn-900', notes: 'refreshed' })],
      },
    });
    const res = await refreshTransactionsOp(FAKE_TOKEN, { mode: 'recent' });
    assert.equal(res.success, true);
    assert.equal(res.imported, 1);
    assert.ok(res.message.includes('1'));
  });

  it('updateTransactionOp validates inputs, verifies live read-back, and syncs mirror', async () => {
    await assert.rejects(() => updateTransactionOp(FAKE_TOKEN, { id: '' }), /id/i);
    await assert.rejects(() => updateTransactionOp(FAKE_TOKEN, { id: 'txn-002', date: '01/16/2026' }), /YYYY-MM-DD/);
    await assert.rejects(() => updateTransactionOp(FAKE_TOKEN, { id: 'txn-002' }), /No update fields/);

    const updated = makeTxn({ notes: 'Updated note' });
    mockFetchSequence(
      { updateTransaction: { transaction: updated, errors: null } },
      { getTransaction: updated },
    );

    const res = await updateTransactionOp(FAKE_TOKEN, { id: 'txn-002', notes: 'Updated note' });
    assert.equal(res.verification.verified, true);
    assert.equal(res.mirror.synced, true);
    const [row] = queryTransactionsOp("SELECT notes FROM transactions WHERE id = 'txn-002'");
    assert.equal(row.notes, 'Updated note');
  });

  it('splitTransactionOp validates split sum against live parent and syncs splits', async () => {
    await assert.rejects(
      () => splitTransactionOp(FAKE_TOKEN, { transactionId: 'txn-002', splits: 'bad' }),
      /array/i
    );

    const parent = makeTxn({ id: 'txn-002', amount: -15.99 });
    mockFetchSequence({ getTransaction: parent });
    await assert.rejects(
      () => splitTransactionOp(FAKE_TOKEN, {
        transactionId: 'txn-002',
        splits: [{ amount: -10, categoryId: 'cat-1', merchantName: 'A' }],
      }),
      /-10\.00.*-15\.99/
    );

    const splitChildren = [
      { id: 'sp-1', amount: -10, notes: 'a', hideFromReports: false, merchant: { id: 'm1', name: 'A' }, category: { id: 'cat-1', name: 'Cat1', group: { id: 'g1', name: 'G1', type: 'expense' } }, tags: [] },
      { id: 'sp-2', amount: -5.99, notes: 'b', hideFromReports: false, merchant: { id: 'm2', name: 'B' }, category: { id: 'cat-2', name: 'Cat2', group: { id: 'g1', name: 'G1', type: 'expense' } }, tags: [] },
    ];
    const parentAfter = makeTxn({ id: 'txn-002', amount: -15.99, hasSplitTransactions: true, splitTransactions: splitChildren });
    mockFetchSequence(
      { getTransaction: parent },
      { updateTransactionSplit: { transaction: parentAfter, errors: null } },
      { getTransaction: parentAfter },
    );
    const res = await splitTransactionOp(FAKE_TOKEN, {
      transactionId: 'txn-002',
      splits: [
        { amount: -10, categoryId: 'cat-1', merchantName: 'A', notes: 'a' },
        { amount: -5.99, categoryId: 'cat-2', merchantName: 'B', notes: 'b' },
      ],
    });
    assert.equal(res.verification.verified, true);
    assert.equal(res.mirror.synced, true);
  });

  it('createTagOp and setTransactionTagsOp work end-to-end', async () => {
    mockFetchSequence(
      { createTransactionTag: { __typename: 'CreateTransactionTagPayload' } },
      { householdTransactionTags: [{ id: 'tag-9', name: 'Travel', color: '#00ff00', order: 1 }] },
    );
    const tag = await createTagOp(FAKE_TOKEN, { name: 'Travel', color: '#00ff00' });
    assert.equal(tag.id, 'tag-9');

    const withTag = makeTxn({ tags: [{ id: 'tag-9', name: 'Travel', color: '#00ff00', order: 1 }] });
    mockFetchSequence(
      { setTransactionTags: { transaction: withTag, errors: null } },
      { getTransaction: withTag },
    );
    const res = await setTransactionTagsOp(FAKE_TOKEN, { transactionId: 'txn-002', tagIds: ['tag-9'] });
    assert.equal(res.verification.verified, true);
    assert.equal(res.mirror.synced, true);
  });

  it('rule ops validate create, merge-update (dropping legacy criteria), list, and delete', async () => {
    await assert.rejects(() => createRuleOp(FAKE_TOKEN, { setCategoryAction: 'cat-1' }), /criteria field/i);
    await assert.rejects(() => createRuleOp(FAKE_TOKEN, { merchantNameCriteria: [{ operator: 'eq', value: 'X' }] }), /action field/i);

    const legacyRule = {
      id: 'rule-1',
      merchantCriteria: [{ operator: 'contains', value: 'OLD' }],
      merchantCriteriaUseOriginalStatement: true,
      setCategoryAction: { id: 'cat-1', name: 'Groceries' },
      setMerchantAction: { id: 'm-1', name: 'Whole Foods' },
      addTagsAction: [{ id: 't-1', name: 'Grocery' }],
    };
    const writeShape = ruleToWriteInput(legacyRule);
    assert.equal(writeShape.setCategoryAction, 'cat-1');
    assert.equal(writeShape.setMerchantAction, 'Whole Foods');
    assert.deepEqual(writeShape.addTagsAction, ['t-1']);

    mockFetchSequence(
      { transactionRules: [legacyRule] },
      { createTransactionRuleV2: { errors: null } },
      { transactionRules: [legacyRule] },
      { updateTransactionRuleV2: { errors: null } },
      { deleteTransactionRule: { deleted: false, errors: null } },
    );

    const rules = await listRulesOp(FAKE_TOKEN);
    assert.equal(rules.length, 1);

    const created = await createRuleOp(FAKE_TOKEN, {
      merchantNameCriteria: [{ operator: 'eq', value: 'Netflix' }],
      setCategoryAction: 'cat-002',
    });
    assert.equal(created.created, true);

    const updated = await updateRuleOp(FAKE_TOKEN, {
      id: 'rule-1',
      merchantNameCriteria: [{ operator: 'contains', value: 'WHOLE FOODS' }],
    });
    assert.equal(updated.updated, true);
    assert.equal(updated.input.merchantCriteria, undefined);
    assert.equal(updated.input.setCategoryAction, 'cat-1');

    const deleted = await deleteRuleOp(FAKE_TOKEN, { id: 'rule-1' });
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.apiDeletedField, false);
  });

  it('budget ops normalize months, shape output, and verify writes', async () => {
    assert.equal(toMonthStart('2026-12'), '2026-12-01');
    assert.equal(toMonthStart('2026-12-19'), '2026-12-01');
    assert.throws(() => toMonthStart('2026'), /YYYY-MM/);

    await assert.rejects(
      () => setBudgetAmountOp(FAKE_TOKEN, { amount: 100, month: '2026-12', categoryId: 'c1', flex: true }),
      /exactly one/i
    );

    const payload = {
      budgetSystem: 'fixed_and_flex',
      budgetStatus: { hasBudget: true },
      categoryGroups: [{
        id: 'grp-1', name: 'Food', type: 'expense', budgetVariability: 'flexible',
        groupLevelBudgetingEnabled: false,
        categories: [{ id: 'cat-1', name: 'Groceries', budgetVariability: 'flexible' }],
      }],
      budgetData: {
        totalsByMonth: [],
        monthlyAmountsByCategory: [{
          category: { id: 'cat-1' },
          monthlyAmounts: [{ month: '2026-12-01', plannedCashFlowAmount: 500, actualAmount: 100, remainingAmount: 400 }],
        }],
        monthlyAmountsByCategoryGroup: [],
        monthlyAmountsForFlexExpense: null,
      },
      goalsV2: [],
    };
    mockFetchSequence(
      payload,
      { updateOrCreateBudgetItem: { budgetItem: { id: 'bi-1', plannedAmount: 500 }, errors: null } },
      payload,
    );

    const budget = await getBudgetOp(FAKE_TOKEN, { startMonth: '2026-12' });
    assert.equal(budget.categories[0].name, 'Groceries');

    const setRes = await setBudgetAmountOp(FAKE_TOKEN, { amount: 500, month: '2026-12', categoryId: 'cat-1' });
    assert.equal(setRes.verification.verified, true);
  });

  it('recurring ops validate inputs and verify review/removal', async () => {
    await assert.rejects(() => getRecurringOp(FAKE_TOKEN, { startDate: '2026-12-01' }), /both startDate and endDate/i);
    await assert.rejects(() => reviewRecurringStreamOp(FAKE_TOKEN, { streamId: 's1', reviewStatus: 'nope' }), /approved.*ignored/i);

    const stream = {
      id: 's1', name: 'Netflix', merchant: { id: 'm1', name: 'Netflix' },
      recurringType: 'expense', frequency: 'monthly', amount: -15.99,
      isApproximate: false, reviewStatus: 'approved', baseDate: '2026-01-16',
      dayOfTheMonth: '16', isActive: true,
    };
    mockFetchSequence(
      { recurringTransactionStreams: [{ stream }] },
      { recurringTransactionStreams: [{ stream, nextForecastedTransaction: null, category: null, account: null }] },
      { aggregatedRecurringItems: { groups: [{ groupBy: { status: 'upcoming' }, results: [] }], aggregatedSummary: { total: 0 } } },
      { reviewRecurringStream: { stream, errors: null } },
      { markStreamAsNotRecurring: { success: false, errors: null } },
      { markStreamAsNotRecurring: { success: true, errors: null } },
      { recurringTransactionStreams: [] },
    );

    const recurring = await getRecurringOp(FAKE_TOKEN, { startDate: '2026-12-01', endDate: '2026-12-31' });
    assert.equal(recurring.streams[0].streamId, 's1');
    assert.deepEqual(recurring.items, []);

    const reviewed = await reviewRecurringStreamOp(FAKE_TOKEN, {
      streamId: 's1', reviewStatus: 'approved', amount: -15.99,
    });
    assert.equal(reviewed.verification.verified, true);

    const notRemoved = await markStreamNotRecurringOp(FAKE_TOKEN, { streamId: 'missing' });
    assert.equal(notRemoved.verification.verified, false);

    const removed = await markStreamNotRecurringOp(FAKE_TOKEN, { streamId: 's1' });
    assert.equal(removed.verification.verified, true);
  });
});
