import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/bin/cli.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, '..', 'src', 'bin', 'cli.js');
const FIXTURE_DIR = path.join(__dirname, 'fixtures');
const FIXTURE_DB = path.join(FIXTURE_DIR, 'monarch.db');
const TEST_DATA_DIR = path.join(__dirname, 'fixtures', 'cli-test-data');

function run(args, env = {}) {
  return execSync(`node ${CLI} ${args}`, {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 5000,
  }).trim();
}

function makeIo() {
  let out = '';
  let err = '';
  return {
    io: {
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { err += s; } },
    },
    get stdout() { return out; },
    get stderr() { return err; },
  };
}

describe('CLI', () => {
  afterEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
    }
  });

  it('--help prints usage with available commands', () => {
    const output = run('--help');
    assert.ok(output.includes('monarch-mcp'), 'should mention monarch-mcp');
    assert.ok(output.includes('init'), 'should list init command');
    assert.ok(output.includes('refresh'), 'should list refresh command');
    assert.ok(output.includes('serve'), 'should list serve command');
    assert.ok(output.includes('get-budget'), 'should list get-budget command');
    assert.ok(output.includes('review-recurring-stream'), 'should list review-recurring-stream command');
  });

  it('unknown command prints help', () => {
    const output = run('bogus');
    assert.ok(output.includes('monarch-mcp'), 'should print help for unknown command');
  });

  it('init creates data directory', () => {
    run('init', { MONARCH_DATA_DIR: TEST_DATA_DIR });
    assert.ok(fs.existsSync(TEST_DATA_DIR), 'data dir should be created');
  });

  it('init is idempotent', () => {
    run('init', { MONARCH_DATA_DIR: TEST_DATA_DIR });
    run('init', { MONARCH_DATA_DIR: TEST_DATA_DIR });
    assert.ok(fs.existsSync(TEST_DATA_DIR), 'data dir should still exist');
  });

  it('init prints setup instructions', () => {
    const output = run('init', { MONARCH_DATA_DIR: TEST_DATA_DIR });
    assert.ok(output.includes('MONARCH_TOKEN') || output.includes('token'),
      'should mention token setup');
  });

  it('refresh without token prints error', () => {
    // Ensure no token is available
    assert.throws(
      () => run('refresh', {
        MONARCH_DATA_DIR: TEST_DATA_DIR,
        MONARCH_TOKEN: '',
        MONARCH_COOKIE: '',
        MONARCH_CSRF_TOKEN: '',
        HOME: '/tmp/nonexistent-home',
      }),
      /token|error/i
    );
  });

  it('local SQLite commands output valid JSON without auth', () => {
    const env = {
      MONARCH_DATA_DIR: FIXTURE_DIR,
      MONARCH_TOKEN: '',
      MONARCH_COOKIE: '',
      MONARCH_CSRF_TOKEN: '',
      HOME: '/tmp/nonexistent-home',
    };

    const schema = JSON.parse(run('schema', env));
    assert.ok(schema.schema.includes('TABLE: transactions'));
    assert.equal(schema.metadata.length, 4);

    const accounts = JSON.parse(run('accounts', env));
    assert.equal(accounts.length, 3);

    const categories = JSON.parse(run('categories', env));
    assert.equal(categories.length, 5);

    const tags = JSON.parse(run('tags', env));
    assert.deepEqual(tags, ['Grocery']);

    const rows = JSON.parse(run('query "SELECT id FROM transactions ORDER BY id"', env));
    assert.equal(rows.length, 5);

    const aliasRows = JSON.parse(run('query_transactions --json \'{"sql":"SELECT COUNT(*) AS n FROM transactions"}\'', env));
    assert.equal(aliasRows[0].n, 5);
  });

  it('token-status redacts raw credentials', () => {
    const secret = 'super-secret-token-value-123456';
    const status = JSON.parse(run('token-status', { MONARCH_TOKEN: secret }));
    assert.equal(status.authType, 'token');
    assert.ok(!JSON.stringify(status).includes(secret));
    assert.ok(status.token.startsWith('super-se'));
  });

  it('invalid SQL and invalid JSON exit non-zero', () => {
    assert.throws(() => run('query "DROP TABLE transactions"', { MONARCH_DATA_DIR: FIXTURE_DIR }));
    assert.throws(() => run('create-rule "not-json"', { MONARCH_TOKEN: 'fake' }));
  });
});

describe('CLI live commands (in-process runCli with mocked fetch)', () => {
  let originalFetch;
  let originalDataDir;
  let originalToken;
  let tmpDir;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalDataDir = process.env.MONARCH_DATA_DIR;
    originalToken = process.env.MONARCH_TOKEN;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monarch-cli-live-'));
    fs.copyFileSync(FIXTURE_DB, path.join(tmpDir, 'monarch.db'));
    process.env.MONARCH_DATA_DIR = tmpDir;
    process.env.MONARCH_TOKEN = 'fake-cli-token';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalDataDir === undefined) delete process.env.MONARCH_DATA_DIR;
    else process.env.MONARCH_DATA_DIR = originalDataDir;
    if (originalToken === undefined) delete process.env.MONARCH_TOKEN;
    else process.env.MONARCH_TOKEN = originalToken;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function mockFetch(...payloads) {
    let i = 0;
    const calls = [];
    globalThis.fetch = (url, opts) => {
      calls.push({ url, body: JSON.parse(opts.body) });
      const data = payloads[Math.min(i, payloads.length - 1)];
      i++;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data }),
        text: () => Promise.resolve(''),
      });
    };
    return calls;
  }

  function makeTxn(overrides = {}) {
    return {
      id: 'txn-002',
      amount: -15.99,
      pending: false,
      date: '2026-01-16',
      originalDate: '2026-01-16',
      hideFromReports: false,
      needsReview: false,
      plaidName: 'NETFLIX.COM',
      notes: 'Updated',
      isRecurring: true,
      isSplitTransaction: false,
      hasSplitTransactions: false,
      merchant: { id: 'merch-002', name: 'Netflix' },
      category: { id: 'cat-002', name: 'Subscriptions', group: { id: 'grp-1', name: 'Travel & Lifestyle', type: 'expense' } },
      account: { id: 'acct-002', displayName: 'Credit Card (...5678)' },
      tags: [],
      originalTransaction: null,
      splitTransactions: [],
      ...overrides,
    };
  }

  it('refresh --json outputs JSON and sends progress to stderr', async () => {
    mockFetch({ allTransactions: { totalCount: 1, results: [makeTxn({ id: 'txn-777' })] } });
    const cap = makeIo();
    const code = await runCli(['refresh', '--json'], cap.io);
    assert.equal(code, 0);
    const parsed = JSON.parse(cap.stdout);
    assert.equal(parsed.success, true);
    assert.equal(parsed.imported, 1);
    assert.ok(cap.stderr.includes('Fetching'));
  });

  it('list-rules, get-budget, and get-recurring support aliases and flags', async () => {
    mockFetch(
      { transactionRules: [{ id: 'r1' }] },
      { budgetSystem: 'fixed_and_flex', budgetStatus: {}, categoryGroups: [], budgetData: { totalsByMonth: [], monthlyAmountsByCategory: [], monthlyAmountsByCategoryGroup: [] }, goalsV2: [] },
      { recurringTransactionStreams: [{ stream: { id: 's1', name: 'Netflix', amount: -15.99, frequency: 'monthly', reviewStatus: 'approved' } }] },
      { recurringTransactionStreams: [{ stream: { id: 's1', isActive: true, merchant: { name: 'Netflix' } }, nextForecastedTransaction: null, category: null, account: null }] },
      { aggregatedRecurringItems: { groups: [], aggregatedSummary: null } },
    );

    const rCap = makeIo();
    assert.equal(await runCli(['list_rules'], rCap.io), 0);
    assert.equal(JSON.parse(rCap.stdout)[0].id, 'r1');

    const bCap = makeIo();
    assert.equal(await runCli(['get-budget', '--start-month', '2026-12', '--end-month', '2026-12'], bCap.io), 0);
    assert.equal(JSON.parse(bCap.stdout).budgetSystem, 'fixed_and_flex');

    const recCap = makeIo();
    assert.equal(await runCli(['get_recurring', '2026-12-01', '2026-12-31'], recCap.io), 0);
    assert.equal(JSON.parse(recCap.stdout).streams[0].streamId, 's1');
  });

  it('update-transaction, split-transaction, create-tag, and set-transaction-tags work', async () => {
    const updated = makeTxn({ notes: 'CLI note' });
    const splitTxn = makeTxn({
      hasSplitTransactions: true,
      splitTransactions: [
        { id: 'sp-1', amount: -10, notes: null, hideFromReports: false, merchant: { id: 'm1', name: 'A' }, category: { id: 'c1', name: 'C1', group: { id: 'g1', name: 'G1', type: 'expense' } }, tags: [] },
        { id: 'sp-2', amount: -5.99, notes: null, hideFromReports: false, merchant: { id: 'm2', name: 'B' }, category: { id: 'c2', name: 'C2', group: { id: 'g1', name: 'G1', type: 'expense' } }, tags: [] },
      ],
    });
    const tagged = makeTxn({ tags: [{ id: 'tag-1', name: 'Tracked', color: '#112233', order: 0 }] });

    mockFetch(
      { updateTransaction: { transaction: updated, errors: null } },
      { getTransaction: updated },
      { getTransaction: makeTxn() },
      { updateTransactionSplit: { transaction: splitTxn, errors: null } },
      { getTransaction: splitTxn },
      { createTransactionTag: { __typename: 'CreateTransactionTagPayload' } },
      { householdTransactionTags: [{ id: 'tag-1', name: 'Tracked', color: '#112233', order: 0 }] },
      { setTransactionTags: { transaction: tagged, errors: null } },
      { getTransaction: tagged },
    );

    const uCap = makeIo();
    assert.equal(await runCli(['update-transaction', 'txn-002', '{"notes":"CLI note"}'], uCap.io), 0);
    assert.equal(JSON.parse(uCap.stdout).verification.verified, true);

    const sCap = makeIo();
    assert.equal(await runCli(['split_transaction', '--json', JSON.stringify({
      transactionId: 'txn-002',
      splits: [
        { amount: -10, categoryId: 'c1', merchantName: 'A' },
        { amount: -5.99, categoryId: 'c2', merchantName: 'B' },
      ],
    })], sCap.io), 0);
    assert.equal(JSON.parse(sCap.stdout).verification.verified, true);

    const tCap = makeIo();
    assert.equal(await runCli(['create-tag', 'Tracked', '--color', '#112233'], tCap.io), 0);
    assert.equal(JSON.parse(tCap.stdout).id, 'tag-1');

    const stCap = makeIo();
    assert.equal(await runCli(['set-tags', 'txn-002', '["tag-1"]'], stCap.io), 0);
    assert.equal(JSON.parse(stCap.stdout).verification.verified, true);
  });

  it('create-rule, update-rule, and delete-rule work', async () => {
    const existingRule = {
      id: 'rule-42',
      merchantNameCriteria: [{ operator: 'eq', value: 'Netflix' }],
      setCategoryAction: { id: 'cat-002', name: 'Subscriptions' },
    };
    mockFetch(
      { createTransactionRuleV2: { errors: null } },
      { transactionRules: [existingRule] },
      { updateTransactionRuleV2: { errors: null } },
      { deleteTransactionRule: { deleted: false, errors: null } },
    );

    const cCap = makeIo();
    assert.equal(await runCli(['create-rule', JSON.stringify({
      merchantNameCriteria: [{ operator: 'eq', value: 'Spotify' }],
      setCategoryAction: 'cat-002',
    })], cCap.io), 0);
    assert.equal(JSON.parse(cCap.stdout).created, true);

    const uCap = makeIo();
    assert.equal(await runCli(['update-rule', 'rule-42', '{"applyToExistingTransactions":true}'], uCap.io), 0);
    assert.equal(JSON.parse(uCap.stdout).updated, true);
    assert.equal(JSON.parse(uCap.stdout).input.setCategoryAction, 'cat-002');

    const dCap = makeIo();
    assert.equal(await runCli(['delete_rule', 'rule-42'], dCap.io), 0);
    assert.equal(JSON.parse(dCap.stdout).deleted, true);
  });

  it('set-budget-amount, review-recurring-stream (negative --amount), and mark-stream-not-recurring work', async () => {
    const calls = mockFetch(
      { updateOrCreateFlexBudgetItem: { budgetItem: { id: 'flex-1', plannedAmount: 4500 }, errors: null } },
      {
        budgetData: {
          monthlyAmountsForFlexExpense: {
            monthlyAmounts: [{ month: '2026-12-01', plannedCashFlowAmount: 4500 }],
          },
        },
      },
      { reviewRecurringStream: { stream: { id: 's1', reviewStatus: 'approved', amount: -15.99 }, errors: null } },
      { markStreamAsNotRecurring: { success: true, errors: null } },
      { recurringTransactionStreams: [] },
    );

    const bCap = makeIo();
    assert.equal(await runCli([
      'set-budget-amount', '--amount', '4500', '--month', '2026-12', '--flex', '--apply-to-future',
    ], bCap.io), 0);
    assert.equal(JSON.parse(bCap.stdout).verification.verified, true);

    const rCap = makeIo();
    assert.equal(await runCli([
      'review-recurring-stream',
      '--stream-id', 's1',
      '--status', 'approved',
      '--amount', '-15.99',
      '--frequency', 'monthly',
      '--base-date', '2026-12-01',
      '--day-of-month', '1',
      '--active', 'true',
    ], rCap.io), 0);
    assert.equal(JSON.parse(rCap.stdout).verification.verified, true);
    assert.equal(calls[2].body.variables.input.amount, -15.99);
    assert.equal(calls[2].body.variables.input.isActive, true);

    const mCap = makeIo();
    assert.equal(await runCli(['mark_stream_not_recurring', 's1'], mCap.io), 0);
    assert.equal(JSON.parse(mCap.stdout).verification.verified, true);
  });
});
