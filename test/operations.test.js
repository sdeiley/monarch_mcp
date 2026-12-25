import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getSchemaOp,
  getStatsOp,
  listAccountsOp,
  listCategoriesOp,
  listTagsOp,
  queryTransactionsOp,
  refreshTransactionsOp,
  getTagsOp,
  getCategoriesOp,
  getTransactionOp,
  executeGraphqlOp,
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

  it('getStatsOp returns all 7 fixture summary sections and throws on missing DB', () => {
    const stats = getStatsOp(FIXTURE_DB);
    assert.equal(stats.total[0].n, 5);
    assert.equal(stats.dateRange[0].range, '2026-01-15 to 2026-01-18');
    assert.equal(stats.byCategoryType.length, 3);
    assert.equal(stats.topCategories.length, 5);
    assert.equal(stats.topMerchants[0].merchant_name, 'Whole Foods');
    assert.equal(stats.byYear[0].spending, -580.99);
    assert.equal(stats.accounts.length, 3);

    assert.throws(() => getStatsOp('/nonexistent/path/monarch.db'), /Database not found/);
  });
});

describe('operations (live API with strict mocked fetch)', () => {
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

  function mockFetchStrict(...responses) {
    let idx = 0;
    calls = [];
    globalThis.fetch = (url, opts) => {
      const body = opts?.body ? JSON.parse(opts.body) : null;
      calls.push({ url, opts, body });
      if (idx >= responses.length) {
        throw new Error(`Unexpected fetch #${idx + 1} (only ${responses.length} queued)`);
      }
      const entry = responses[idx++];
      if (entry instanceof Error) return Promise.reject(entry);
      return Promise.resolve({
        ok: entry.ok ?? true,
        status: entry.status ?? 200,
        json: () => Promise.resolve(entry.json ?? { data: entry }),
        text: () => Promise.resolve(entry.text ?? ''),
      });
    };
  }

  it('refreshTransactionsOp validates mode and auto-creates a missing nested dataDir', async () => {
    await assert.rejects(() => refreshTransactionsOp(FAKE_TOKEN, { mode: 'weekly' }), /recent.*full/i);
    await assert.rejects(() => refreshTransactionsOp(FAKE_TOKEN, { bogus: true }), /Unknown refresh field/i);

    const freshDir = path.join(tmpDir, 'nested', 'fresh-cloud-vm');
    assert.equal(fs.existsSync(freshDir), false);

    mockFetchStrict({
      allTransactions: {
        totalCount: 1,
        results: [makeTxn({ id: 'txn-900', notes: 'refreshed' })],
      },
    });
    const res = await refreshTransactionsOp(FAKE_TOKEN, { mode: 'recent', dataDir: freshDir });
    assert.equal(calls.length, 1);
    assert.equal(res.success, true);
    assert.equal(res.imported, 1);
    assert.ok(fs.existsSync(path.join(freshDir, 'monarch.db')));
  });

  it('refreshTransactionsOp validates since, months, calendar dates, and conflicting combinations', async () => {
    mockFetchStrict();
    // Malformed since
    for (const badSince of ['01/01/2026', '2026-1-1', '', null, 123]) {
      await assert.rejects(() => refreshTransactionsOp(FAKE_TOKEN, { since: badSince }), /YYYY-MM-DD/);
    }
    // Impossible calendar dates
    for (const impossibleDate of [
      '2026-02-30',
      '2026-02-29',
      '1900-02-29',
      '2026-13-01',
      '2026-04-31',
      '2026-00-10',
      '2026-01-00',
    ]) {
      await assert.rejects(() => refreshTransactionsOp(FAKE_TOKEN, { since: impossibleDate }), /YYYY-MM-DD/);
    }
    // Invalid months
    for (const badMonths of [0, -1, 1.5, '6', null, NaN, Infinity, 1201]) {
      await assert.rejects(() => refreshTransactionsOp(FAKE_TOKEN, { months: badMonths }), /integer/i);
    }
    // Null mode
    await assert.rejects(() => refreshTransactionsOp(FAKE_TOKEN, { mode: null }), /recent.*full/i);
    // Conflicting combinations
    await assert.rejects(() => refreshTransactionsOp(FAKE_TOKEN, { mode: 'full', since: '2026-01-01' }), /Cannot combine/i);
    await assert.rejects(() => refreshTransactionsOp(FAKE_TOKEN, { mode: 'full', months: 6 }), /Cannot combine/i);
    await assert.rejects(() => refreshTransactionsOp(FAKE_TOKEN, { since: '2026-01-01', months: 6 }), /Cannot combine/i);
    // Invalid onBatch / dataDir
    await assert.rejects(() => refreshTransactionsOp(FAKE_TOKEN, { onBatch: 'not-fn' }), /function/i);
    await assert.rejects(() => refreshTransactionsOp(FAKE_TOKEN, { dataDir: '' }), /dataDir/i);
    assert.equal(calls.length, 0);

    // Leap day since succeeds
    mockFetchStrict({
      allTransactions: { totalCount: 1, results: [makeTxn({ id: 'txn-901' })] },
    });
    const leapRes = await refreshTransactionsOp(FAKE_TOKEN, { since: '2024-02-29', dataDir: tmpDir });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body.variables.filters, { startDate: '2024-02-29' });
    assert.match(leapRes.message, /since 2024-02-29/);

    // months succeeds
    mockFetchStrict({
      allTransactions: { totalCount: 1, results: [makeTxn({ id: 'txn-902' })] },
    });
    const monthsRes = await refreshTransactionsOp(FAKE_TOKEN, { months: 6, dataDir: tmpDir });
    assert.equal(calls.length, 1);
    assert.match(monthsRes.message, /last 6 months/);

    // Explicit undefined keys handled cleanly
    mockFetchStrict({
      allTransactions: { totalCount: 1, results: [makeTxn({ id: 'txn-903' })] },
    });
    const undefRes = await refreshTransactionsOp(FAKE_TOKEN, {
      mode: undefined,
      since: '2026-01-01',
      months: undefined,
      dataDir: tmpDir,
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body.variables.filters, { startDate: '2026-01-01' });
    assert.match(undefRes.message, /since 2026-01-01/);
  });

  it('getTagsOp and getCategoriesOp fetch live reference data', async () => {
    mockFetchStrict(
      { householdTransactionTags: [{ id: 'tag-1', name: 'Travel', color: '#00aa88', order: 0 }] },
      { categories: [{ id: 'cat-1', name: 'Groceries', group: { id: 'grp-1', name: 'Food', type: 'expense' } }] },
    );

    const tags = await getTagsOp(FAKE_TOKEN);
    assert.deepEqual(tags, [{ id: 'tag-1', name: 'Travel', color: '#00aa88', order: 0 }]);
    assert.match(calls[0].body.query, /householdTransactionTags/);

    const categories = await getCategoriesOp(FAKE_TOKEN);
    assert.deepEqual(categories, [
      { id: 'cat-1', name: 'Groceries', group: { id: 'grp-1', name: 'Food', type: 'expense' } },
    ]);
    assert.match(calls[1].body.query, /categories/);
    assert.equal(calls.length, 2);
  });

  it('getTransactionOp validates id, trims whitespace, returns live txn, and throws when missing', async () => {
    mockFetchStrict();
    const badCases = [
      [null, /get_transaction must be a JSON object/i],
      [[], /get_transaction must be a JSON object/i],
      ['txn-002', /get_transaction must be a JSON object/i],
      [new Date(), /get_transaction must be a JSON object/i],
      [{}, /id must be a non-empty string/i],
      [{ id: '' }, /id must be a non-empty string/i],
      [{ id: '   ' }, /id must be a non-empty string/i],
      [{ id: 123 }, /id must be a non-empty string/i],
      [{ id: null }, /id must be a non-empty string/i],
      [{ id: 't1', extra: true }, /Unknown get_transaction field/i],
    ];
    for (const [badArgs, pattern] of badCases) {
      await assert.rejects(() => getTransactionOp(FAKE_TOKEN, badArgs), pattern);
    }
    assert.equal(calls.length, 0);

    const live = makeTxn({ id: 'txn-002' });
    mockFetchStrict({ getTransaction: live }, { getTransaction: null });

    const found = await getTransactionOp(FAKE_TOKEN, { id: ' txn-002 ' });
    assert.equal(found.id, 'txn-002');
    assert.deepEqual(calls[0].body.variables, { id: 'txn-002' });

    await assert.rejects(
      () => getTransactionOp(FAKE_TOKEN, { id: 'txn-missing' }),
      /Transaction txn-missing not found/
    );
    assert.equal(calls.length, 2);
  });

  it('executeGraphqlOp validates query, variables, operationName, and executes raw GraphQL', async () => {
    mockFetchStrict();
    class CustomBox { constructor() { this.a = 1; } }
    const badCases = [
      [null, /graphql must be a JSON object/i],
      [[], /graphql must be a JSON object/i],
      [new Date(), /graphql must be a JSON object/i],
      [{}, /query must be a non-empty string/i],
      [{ query: '' }, /query must be a non-empty string/i],
      [{ query: '   ' }, /query must be a non-empty string/i],
      [{ query: 123 }, /query must be a non-empty string/i],
      [{ query: '{ x }', variables: null }, /variables must be a JSON object/i],
      [{ query: '{ x }', variables: [] }, /variables must be a JSON object/i],
      [{ query: '{ x }', variables: '{}' }, /variables must be a JSON object/i],
      [{ query: '{ x }', variables: new Date() }, /variables must be a JSON object/i],
      [{ query: '{ x }', variables: /abc/ }, /variables must be a JSON object/i],
      [{ query: '{ x }', variables: new Map([['a', 1]]) }, /variables must be a JSON object/i],
      [{ query: '{ x }', variables: new Set([1]) }, /variables must be a JSON object/i],
      [{ query: '{ x }', variables: new Error('boom') }, /variables must be a JSON object/i],
      [{ query: '{ x }', variables: new Number(5) }, /variables must be a JSON object/i],
      [{ query: '{ x }', variables: new String('a') }, /variables must be a JSON object/i],
      [{ query: '{ x }', variables: new Boolean(true) }, /variables must be a JSON object/i],
      [{ query: '{ x }', variables: new CustomBox() }, /variables must be a JSON object/i],
      [{ query: '{ x }', operationName: '' }, /operationName must be a non-empty string/i],
      [{ query: '{ x }', operationName: '   ' }, /operationName must be a non-empty string/i],
      [{ query: '{ x }', operationName: 42 }, /operationName must be a non-empty string/i],
      [{ query: '{ x }', operationName: null }, /operationName must be a non-empty string/i],
      [{ query: '{ x }', extra: true }, /Unknown graphql field/i],
    ];
    for (const [badArgs, pattern] of badCases) {
      await assert.rejects(() => executeGraphqlOp(FAKE_TOKEN, badArgs), pattern);
    }
    assert.equal(calls.length, 0);

    mockFetchStrict(
      { categories: [{ id: 'cat-1' }] },
      { getTransaction: { id: 't1' } },
      { ok: true },
    );

    const res1 = await executeGraphqlOp(FAKE_TOKEN, { query: '{ categories { id } }' });
    assert.deepEqual(res1, { categories: [{ id: 'cat-1' }] });
    assert.deepEqual(calls[0].body, { query: '{ categories { id } }', variables: {} });
    assert.equal('operationName' in calls[0].body, false);

    const res2 = await executeGraphqlOp(FAKE_TOKEN, {
      query: 'query GetTxn($id: UUID!) { getTransaction(id: $id) { id } }',
      variables: { id: 't1' },
      operationName: ' GetTxn ',
    });
    assert.deepEqual(res2, { getTransaction: { id: 't1' } });
    assert.deepEqual(calls[1].body, {
      query: 'query GetTxn($id: UUID!) { getTransaction(id: $id) { id } }',
      variables: { id: 't1' },
      operationName: 'GetTxn',
    });

    const nullProtoVars = Object.assign(Object.create(null), { k: 'v' });
    const nullProtoArgs = Object.assign(Object.create(null), { query: '{ ok }', variables: nullProtoVars });
    const res3 = await executeGraphqlOp(FAKE_TOKEN, nullProtoArgs);
    assert.deepEqual(res3, { ok: true });
    assert.deepEqual(calls[2].body, { query: '{ ok }', variables: { k: 'v' } });
  });

  it('rejects non-plain objects in refreshTransactionsOp and previewRuleOp with 0 fetch calls', async () => {
    mockFetchStrict();
    class CustomObj { constructor() { this.mode = 'recent'; } }
    const nonPlain = [
      new Date(),
      /abc/,
      new Map(),
      new Set(),
      new Error('err'),
      new Number(5),
      new String('a'),
      new Boolean(true),
      new CustomObj(),
    ];
    for (const val of nonPlain) {
      await assert.rejects(() => refreshTransactionsOp(FAKE_TOKEN, val), /refresh options must be a JSON object/i);
      await assert.rejects(() => previewRuleOp(FAKE_TOKEN, val), /preview_rule must be a JSON object/i);
      await assert.rejects(() => previewRuleOp(FAKE_TOKEN, { amountCriteria: val }), /amountCriteria must be a JSON object/i);
    }
    assert.equal(calls.length, 0);
  });

  it('updateTransactionOp enforces strict validation, verifies read-back, and handles read-back errors', async () => {
    mockFetchStrict(); // zero calls expected for validation failures
    await assert.rejects(() => updateTransactionOp(FAKE_TOKEN, null), /JSON object/i);
    await assert.rejects(() => updateTransactionOp(FAKE_TOKEN, { id: '' }), /id/i);
    await assert.rejects(() => updateTransactionOp(FAKE_TOKEN, { id: 'txn-002', date: '01/16/2026' }), /YYYY-MM-DD/);
    await assert.rejects(() => updateTransactionOp(FAKE_TOKEN, { id: 'txn-002', date: '2026-02-30' }), /YYYY-MM-DD/);
    await assert.rejects(() => updateTransactionOp(FAKE_TOKEN, { id: 'txn-002' }), /No update fields/);
    await assert.rejects(() => updateTransactionOp(FAKE_TOKEN, { id: 'txn-002', category: 'cat-1' }), /Unknown update_transaction field/i);
    await assert.rejects(() => updateTransactionOp(FAKE_TOKEN, { id: 'txn-002', hideFromReports: 'false' }), /boolean/i);
    await assert.rejects(() => updateTransactionOp(FAKE_TOKEN, { id: 'txn-002', categoryId: null }), /non-empty string/i);
    await assert.rejects(() => updateTransactionOp(FAKE_TOKEN, { id: 'txn-002', categoryId: '' }), /non-empty string/i);
    assert.equal(calls.length, 0);

    // Clearing notes with empty string is allowed
    const updated = makeTxn({ notes: '' });
    mockFetchStrict(
      { updateTransaction: { transaction: updated, errors: null } },
      { getTransaction: updated },
    );
    const res = await updateTransactionOp(FAKE_TOKEN, { id: 'txn-002', notes: '' });
    assert.equal(calls.length, 2);
    assert.equal(res.verification.verified, true);
    assert.equal(res.mirror.synced, true);
    const [row] = queryTransactionsOp("SELECT notes FROM transactions WHERE id = 'txn-002'");
    assert.equal(row.notes, null);

    // Read-back failure does not throw (mutation already succeeded)
    mockFetchStrict(
      { updateTransaction: { transaction: updated, errors: null } },
      new Error('network blip'),
    );
    const failedReadback = await updateTransactionOp(FAKE_TOKEN, { id: 'txn-002', notes: 'retry' });
    assert.equal(failedReadback.verification.verified, false);
    assert.match(failedReadback.verification.warning, /read-back failed/i);
    assert.equal(failedReadback.mirror.synced, false);
  });

  it('splitTransactionOp validates split objects, strips nothing silently (rejects extra keys), and supports clearing', async () => {
    mockFetchStrict();
    await assert.rejects(() => splitTransactionOp(FAKE_TOKEN, { transactionId: 'txn-002', splits: 'bad' }), /array/i);
    await assert.rejects(() => splitTransactionOp(FAKE_TOKEN, {
      transactionId: 'txn-002',
      splits: [{ amount: -15.99, categoryId: 'cat-1', merchantName: 'A', notes: 123 }],
    }), /notes must be a string/i);
    await assert.rejects(() => splitTransactionOp(FAKE_TOKEN, {
      transactionId: 'txn-002',
      splits: [{ amount: -15.99, categoryId: 'cat-1', merchantName: 'A', extraField: 'boom' }],
    }), /Unknown splits\[0\] field/i);
    assert.equal(calls.length, 0);

    // Sum mismatch fails before mutation
    const parent = makeTxn({ id: 'txn-002', amount: -15.99 });
    mockFetchStrict({ getTransaction: parent });
    await assert.rejects(
      () => splitTransactionOp(FAKE_TOKEN, {
        transactionId: 'txn-002',
        splits: [{ amount: -10, categoryId: 'cat-1', merchantName: 'A' }],
      }),
      /-10\.00.*-15\.99/
    );
    assert.equal(calls.length, 1);

    // Clear splits skips parent fetch
    const cleared = makeTxn({ id: 'txn-002', amount: -15.99, hasSplitTransactions: false, splitTransactions: [] });
    mockFetchStrict(
      { updateTransactionSplit: { transaction: cleared, errors: null } },
      { getTransaction: cleared },
    );
    const clearRes = await splitTransactionOp(FAKE_TOKEN, { transactionId: 'txn-002', splits: [] });
    assert.equal(calls.length, 2);
    assert.equal(clearRes.verification.verified, true);
    assert.equal(clearRes.mirror.synced, true);
  });

  it('createTagOp and setTransactionTagsOp validate types and sync mirror', async () => {
    mockFetchStrict();
    await assert.rejects(() => createTagOp(FAKE_TOKEN, { name: '' }), /name/i);
    await assert.rejects(() => createTagOp(FAKE_TOKEN, { name: 'X', color: 123 }), /color/i);
    await assert.rejects(() => setTransactionTagsOp(FAKE_TOKEN, { transactionId: 'txn-002', tagIds: [123] }), /tagIds\[0\]/i);
    await assert.rejects(() => setTransactionTagsOp(FAKE_TOKEN, { transactionId: 'txn-002', tagIds: [''] }), /tagIds\[0\]/i);
    assert.equal(calls.length, 0);

    mockFetchStrict(
      { createTransactionTag: { __typename: 'CreateTransactionTagPayload' } },
      { householdTransactionTags: [{ id: 'tag-9', name: 'Travel', color: '#00ff00', order: 1 }] },
    );
    const tag = await createTagOp(FAKE_TOKEN, { name: 'Travel', color: '#00ff00' });
    assert.equal(calls.length, 2);
    assert.equal(tag.id, 'tag-9');

    const withTag = makeTxn({ tags: [{ id: 'tag-9', name: 'Travel', color: '#00ff00', order: 1 }] });
    mockFetchStrict(
      { setTransactionTags: { transaction: withTag, errors: null } },
      { getTransaction: withTag },
    );
    const res = await setTransactionTagsOp(FAKE_TOKEN, { transactionId: 'txn-002', tagIds: ['tag-9'] });
    assert.equal(calls.length, 2);
    assert.equal(res.verification.verified, true);
    assert.equal(res.mirror.synced, true);
  });

  it('rule ops validate full schema, reject null/unknown/empty updates, and merge-update cleanly', async () => {
    mockFetchStrict();
    await assert.rejects(() => createRuleOp(FAKE_TOKEN, { setCategoryAction: 'cat-1' }), /criteria field/i);
    await assert.rejects(() => createRuleOp(FAKE_TOKEN, { merchantNameCriteria: [{ operator: 'eq', value: 'X' }] }), /action field/i);
    await assert.rejects(() => createRuleOp(FAKE_TOKEN, { merchantNameCriteria: null, setCategoryAction: null }), /array/i);
    await assert.rejects(() => createRuleOp(FAKE_TOKEN, {
      merchantNameCriteria: [{ operator: 'regex', value: 'X' }],
      setCategoryAction: 'cat-1',
    }), /contains.*eq/i);
    await assert.rejects(() => createRuleOp(FAKE_TOKEN, {
      merchantNameCriteria: [{ operator: 'eq', value: 'X' }],
      setCategoryAction: { id: 'cat-1', name: 'ReadShape' },
    }), /non-empty string/i);
    await assert.rejects(() => updateRuleOp(FAKE_TOKEN, { id: 'rule-1' }), /No update fields/i);
    await assert.rejects(() => updateRuleOp(FAKE_TOKEN, { id: 'rule-1', setCategory: 'cat-1' }), /Unknown update_rule field/i);
    await assert.rejects(() => updateRuleOp(FAKE_TOKEN, { id: 'rule-1', merchantNameCriteria: null }), /array/i);
    await assert.rejects(() => deleteRuleOp(FAKE_TOKEN, { id: '' }), /id/i);
    assert.equal(calls.length, 0);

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

    mockFetchStrict(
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
    assert.equal(calls.length, 5);
  });

  it('previewRuleOp validates criteria, pagination, rejects applyToExistingTransactions, and forwards clean rule payload', async () => {
    mockFetchStrict();
    await assert.rejects(() => previewRuleOp(FAKE_TOKEN, null), /preview_rule must be a JSON object/i);
    await assert.rejects(() => previewRuleOp(FAKE_TOKEN, []), /preview_rule must be a JSON object/i);
    await assert.rejects(() => previewRuleOp(FAKE_TOKEN, {}), /criteria field/i);
    await assert.rejects(() => previewRuleOp(FAKE_TOKEN, { setCategoryAction: 'cat-1' }), /criteria field/i);
    await assert.rejects(() => previewRuleOp(FAKE_TOKEN, { offset: 0, limit: 10 }), /criteria field/i);
    await assert.rejects(() => previewRuleOp(FAKE_TOKEN, { merchantNameCriteria: [] }), /criteria field/i);
    await assert.rejects(() => previewRuleOp(FAKE_TOKEN, { categoryIds: [], accountIds: [] }), /criteria field/i);
    await assert.rejects(() => previewRuleOp(FAKE_TOKEN, {
      merchantNameCriteria: [{ operator: 'eq', value: 'X' }],
      applyToExistingTransactions: true,
    }), /Unknown preview_rule field/i);
    await assert.rejects(() => previewRuleOp(FAKE_TOKEN, {
      merchantNameCriteria: [{ operator: 'eq', value: 'X' }],
      applyToExistingTransactions: false,
    }), /Unknown preview_rule field/i);
    await assert.rejects(() => previewRuleOp(FAKE_TOKEN, {
      id: 'r1',
      merchantNameCriteria: [{ operator: 'eq', value: 'X' }],
    }), /Unknown preview_rule field/i);
    await assert.rejects(() => previewRuleOp(FAKE_TOKEN, {
      merchantNameCriteria: [{ operator: 'eq', value: 'X' }],
      bogus: 1,
    }), /Unknown preview_rule field/i);
    await assert.rejects(() => previewRuleOp(FAKE_TOKEN, {
      merchantNameCriteria: [{ operator: 'regex', value: 'X' }],
    }), /contains.*eq/i);
    await assert.rejects(() => previewRuleOp(FAKE_TOKEN, {
      merchantNameCriteria: [{ operator: 'eq', value: 'X' }],
      setCategoryAction: { id: 'cat-1' },
    }), /non-empty string/i);
    for (const badOffset of [-1, 1.5, '0', null, NaN, Infinity]) {
      await assert.rejects(() => previewRuleOp(FAKE_TOKEN, {
        merchantNameCriteria: [{ operator: 'eq', value: 'X' }],
        offset: badOffset,
      }), /offset/i);
    }
    for (const badLimit of [0, -1, 101, 1.5, '30', null, NaN, Infinity]) {
      await assert.rejects(() => previewRuleOp(FAKE_TOKEN, {
        merchantNameCriteria: [{ operator: 'eq', value: 'X' }],
        limit: badLimit,
      }), /limit/i);
    }
    assert.equal(calls.length, 0);

    // Criteria-only with defaults
    mockFetchStrict(
      { transactionRulePreview: { totalCount: 3, results: [] } },
      { transactionRulePreview: { totalCount: 3, results: [] } },
      { transactionRulePreview: { totalCount: 3, results: [] } },
    );

    const res1 = await previewRuleOp(FAKE_TOKEN, {
      merchantNameCriteria: [{ operator: 'contains', value: 'Coffee' }],
    });
    assert.deepEqual(res1, { totalCount: 3, results: [] });
    assert.deepEqual(calls[0].body.variables, {
      rule: { merchantNameCriteria: [{ operator: 'contains', value: 'Coffee' }] },
      offset: 0,
      limit: 30,
    });
    assert.equal('offset' in calls[0].body.variables.rule, false);
    assert.equal('limit' in calls[0].body.variables.rule, false);

    // Criteria + actions + boundary offset/limit
    await previewRuleOp(FAKE_TOKEN, {
      merchantNameCriteria: [{ operator: 'eq', value: 'Acme' }],
      setCategoryAction: 'cat-1',
      offset: 0,
      limit: 1,
    });
    assert.deepEqual(calls[1].body.variables, {
      rule: {
        merchantNameCriteria: [{ operator: 'eq', value: 'Acme' }],
        setCategoryAction: 'cat-1',
      },
      offset: 0,
      limit: 1,
    });

    await previewRuleOp(FAKE_TOKEN, {
      categoryIds: ['cat-1'],
      offset: 20,
      limit: 100,
    });
    assert.deepEqual(calls[2].body.variables, {
      rule: { categoryIds: ['cat-1'] },
      offset: 20,
      limit: 100,
    });
  });

  it('ruleToWriteInput omits all 9 newly-selected read-only audit fields from getRules', () => {
    const richRule = {
      id: 'rule-99',
      merchantNameCriteria: [{ operator: 'eq', value: 'Acme' }],
      setCategoryAction: { id: 'cat-1', name: 'Shopping' },
      accounts: [{ id: 'acct-1', displayName: 'Checking' }],
      sendNotificationAction: true,
      needsReviewByUserAction: { id: 'u1', displayName: 'Member' },
      unassignNeedsReviewByUserAction: false,
      linkGoalAction: { id: 'g1', name: 'Vacation' },
      linkSavingsGoalAction: { id: 'sg1', name: 'Emergency' },
      actionSetOwnerIsJoint: true,
      actionSetOwner: { id: 'u1', displayName: 'Member' },
      actionSetBusinessEntity: { id: 'be1', name: 'LLC' },
    };
    const writeShape = ruleToWriteInput(richRule);
    assert.deepEqual(writeShape, {
      merchantNameCriteria: [{ operator: 'eq', value: 'Acme' }],
      setCategoryAction: 'cat-1',
    });
    for (const excluded of [
      'accounts',
      'sendNotificationAction',
      'needsReviewByUserAction',
      'unassignNeedsReviewByUserAction',
      'linkGoalAction',
      'linkSavingsGoalAction',
      'actionSetOwnerIsJoint',
      'actionSetOwner',
      'actionSetBusinessEntity',
    ]) {
      assert.equal(excluded in writeShape, false, `ruleToWriteInput must not leak ${excluded}`);
    }
  });

  it('budget ops reject invalid types/nulls/flex:"false" and verify writes accurately', async () => {
    assert.equal(toMonthStart('2026-12'), '2026-12-01');
    assert.equal(toMonthStart('2026-12-19'), '2026-12-01');
    assert.throws(() => toMonthStart('2026'), /YYYY-MM/);
    assert.throws(() => toMonthStart(['2026-12']), /YYYY-MM/);

    mockFetchStrict();
    await assert.rejects(() => getBudgetOp(FAKE_TOKEN, { startMonth: null }), /Invalid month/i);
    await assert.rejects(() => setBudgetAmountOp(FAKE_TOKEN, { amount: 500, month: '2026-12', flex: 'false' }), /flex must be a boolean/i);
    await assert.rejects(() => setBudgetAmountOp(FAKE_TOKEN, { amount: 500, month: '2026-12', categoryId: '' }), /categoryId/i);
    await assert.rejects(() => setBudgetAmountOp(FAKE_TOKEN, { amount: 500, month: '2026-12', categoryId: null }), /categoryId/i);
    await assert.rejects(() => setBudgetAmountOp(FAKE_TOKEN, { amount: 500, month: '2026-12', flex: true, applyToFuture: 'false' }), /applyToFuture must be a boolean/i);
    await assert.rejects(() => setBudgetAmountOp(FAKE_TOKEN, { amount: 100, month: '2026-12', categoryId: 'c1', flex: true }), /exactly one/i);
    assert.equal(calls.length, 0);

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
          monthlyAmounts: [{ month: '2026-12-01', plannedCashFlowAmount: 0, actualAmount: 100, remainingAmount: -100 }],
        }],
        monthlyAmountsByCategoryGroup: [],
        monthlyAmountsForFlexExpense: null,
      },
      goalsV2: [],
    };
    mockFetchStrict(
      payload,
      { updateOrCreateBudgetItem: { budgetItem: { id: 'bi-1', budgetAmount: 0, startDate: '2026-12-01', timeframe: 'month' } } },
      payload,
    );

    const budget = await getBudgetOp(FAKE_TOKEN, { startMonth: '2026-12' });
    assert.equal(budget.categories[0].name, 'Groceries');

    // amount: 0 is valid
    const setRes = await setBudgetAmountOp(FAKE_TOKEN, { amount: 0, month: '2026-12', categoryId: 'cat-1' });
    assert.equal(setRes.verification.verified, true);
    assert.equal(calls.length, 3);
  });

  it('recurring ops reject malformed types/nulls and verify review/removal', async () => {
    mockFetchStrict();
    await assert.rejects(() => getRecurringOp(FAKE_TOKEN, { startDate: '2026-12-01' }), /both startDate and endDate/i);
    await assert.rejects(() => getRecurringOp(FAKE_TOKEN, { startDate: null, endDate: null }), /YYYY-MM-DD/);
    await assert.rejects(() => reviewRecurringStreamOp(FAKE_TOKEN, { streamId: 's1', reviewStatus: 'nope' }), /approved.*ignored/i);
    await assert.rejects(() => reviewRecurringStreamOp(FAKE_TOKEN, { streamId: 's1', reviewStatus: 'approved', dayOfTheMonth: 15 }), /dayOfTheMonth must be a string/i);
    await assert.rejects(() => reviewRecurringStreamOp(FAKE_TOKEN, { streamId: 's1', reviewStatus: 'approved', isActive: 'false' }), /isActive must be a boolean/i);
    await assert.rejects(() => reviewRecurringStreamOp(FAKE_TOKEN, { streamId: 's1', reviewStatus: 'approved', amount: '-10' }), /amount must be a finite number/i);
    await assert.rejects(() => markStreamNotRecurringOp(FAKE_TOKEN, { streamId: '' }), /streamId/i);
    assert.equal(calls.length, 0);

    const stream = {
      id: 's1', name: 'Netflix', merchant: { id: 'm1', name: 'Netflix' },
      recurringType: 'expense', frequency: 'monthly', amount: -15.99,
      isApproximate: false, reviewStatus: 'approved', baseDate: '2026-01-16',
      dayOfTheMonth: '16', isActive: true,
    };
    mockFetchStrict(
      { recurringTransactionStreams: [{ stream }] },
      { recurringTransactionStreams: [{ stream, nextForecastedTransaction: null, category: null, account: null }] },
      { aggregatedRecurringItems: { groups: [{ groupBy: { status: 'upcoming' }, results: [] }], aggregatedSummary: { total: 0 } } },
      { reviewRecurringStream: { stream: { id: 's1', name: 'Netflix', reviewStatus: 'approved', frequency: 'monthly', isActive: true, baseDate: '2026-01-16', dayOfTheMonth: '16' }, errors: null } },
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
    assert.equal(calls.length, 7);
  });
});
