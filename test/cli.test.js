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

function run(args, env = {}) {
  return execSync(`node ${CLI} ${args}`, {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 5000,
    stdio: ['pipe', 'pipe', 'pipe'],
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
  let tempDataDir;

  beforeEach(() => {
    tempDataDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'monarch-cli-init-')), 'data');
  });

  afterEach(() => {
    fs.rmSync(path.dirname(tempDataDir), { recursive: true, force: true });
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

  it('unknown command writes error to stderr and exits non-zero', () => {
    assert.throws(
      () => run('bogus'),
      (err) => err.status === 1 && /Unknown command "bogus"/.test(err.stderr) && /--help/.test(err.stderr)
    );
  });

  it('init creates data directory', () => {
    run('init', { MONARCH_DATA_DIR: tempDataDir });
    assert.ok(fs.existsSync(tempDataDir), 'data dir should be created');
  });

  it('init is idempotent', () => {
    run('init', { MONARCH_DATA_DIR: tempDataDir });
    run('init', { MONARCH_DATA_DIR: tempDataDir });
    assert.ok(fs.existsSync(tempDataDir), 'data dir should still exist');
  });

  it('init prints setup instructions', () => {
    const output = run('init', { MONARCH_DATA_DIR: tempDataDir });
    assert.ok(output.includes('MONARCH_TOKEN') || output.includes('token'),
      'should mention token setup');
  });

  it('refresh without token prints error', () => {
    assert.throws(
      () => run('refresh', {
        MONARCH_DATA_DIR: tempDataDir,
        MONARCH_TOKEN: '',
        MONARCH_COOKIE: '',
        MONARCH_CSRF_TOKEN: '',
        HOME: '/tmp/nonexistent-home',
      }),
      (err) => err.status === 1 && /token|error/i.test(err.stderr)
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

  it('token-status redacts raw credentials and flags missing CSRF on cookie auth', () => {
    const secret = 'super-secret-token-value-123456';
    const status = JSON.parse(run('token-status', {
      MONARCH_TOKEN: secret,
      MONARCH_COOKIE: '',
      MONARCH_CSRF_TOKEN: '',
    }));
    assert.equal(status.authType, 'token');
    assert.equal(status.valid, true);
    assert.ok(!JSON.stringify(status).includes(secret));

    const brokenCookie = JSON.parse(run('token-status', {
      MONARCH_TOKEN: '',
      MONARCH_COOKIE: '__proxy_placeholder_without_csrf__',
      MONARCH_CSRF_TOKEN: '',
    }));
    assert.equal(brokenCookie.authType, 'cookie');
    assert.equal(brokenCookie.valid, false);
    assert.equal(brokenCookie.csrfPresent, false);
  });

  it('invalid SQL and invalid JSON exit non-zero with clear stderr messages', () => {
    assert.throws(
      () => run('query "DROP TABLE transactions"', { MONARCH_DATA_DIR: FIXTURE_DIR }),
      (err) => err.status === 1 && /Only SELECT/i.test(err.stderr)
    );
    assert.throws(
      () => run('create-rule "not-json"', { MONARCH_TOKEN: 'fake' }),
      (err) => err.status === 1 && /Invalid JSON/i.test(err.stderr)
    );
  });
});

describe('CLI live commands and argument validation (in-process runCli with strict mocked fetch)', () => {
  let originalFetch;
  let savedEnv;
  let tmpDir;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    savedEnv = {
      MONARCH_DATA_DIR: process.env.MONARCH_DATA_DIR,
      MONARCH_TOKEN: process.env.MONARCH_TOKEN,
      MONARCH_COOKIE: process.env.MONARCH_COOKIE,
      MONARCH_CSRF_TOKEN: process.env.MONARCH_CSRF_TOKEN,
    };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monarch-cli-live-'));
    fs.copyFileSync(FIXTURE_DB, path.join(tmpDir, 'monarch.db'));
    process.env.MONARCH_DATA_DIR = tmpDir;
    process.env.MONARCH_TOKEN = 'fake-cli-token';
    delete process.env.MONARCH_COOKIE;
    delete process.env.MONARCH_CSRF_TOKEN;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function mockFetchStrict(...payloads) {
    let i = 0;
    const calls = [];
    globalThis.fetch = (url, opts) => {
      if (i >= payloads.length) {
        throw new Error(`Unexpected fetch #${i + 1} (only ${payloads.length} queued)`);
      }
      calls.push({ url, opts, body: JSON.parse(opts.body) });
      const data = payloads[i++];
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

  it('refresh supports plain output, --json, --mode, refresh_transactions --json payload, and fresh dataDir', async () => {
    const freshDir = path.join(tmpDir, 'brand-new', 'dir');
    process.env.MONARCH_DATA_DIR = freshDir;

    const calls = mockFetchStrict(
      { allTransactions: { totalCount: 1, results: [makeTxn({ id: 'txn-777' })] } },
      { allTransactions: { totalCount: 1, results: [makeTxn({ id: 'txn-778' })] } },
      { allTransactions: { totalCount: 1, results: [makeTxn({ id: 'txn-779' })] } },
    );

    const cap1 = makeIo();
    assert.equal(await runCli(['refresh'], cap1.io), 0);
    assert.match(cap1.stdout, /Database updated with 1 recent transactions/);
    assert.ok(fs.existsSync(path.join(freshDir, 'monarch.db')));

    const cap2 = makeIo();
    assert.equal(await runCli(['refresh', '--mode', 'full', '--json'], cap2.io), 0);
    const parsed2 = JSON.parse(cap2.stdout);
    assert.equal(parsed2.success, true);
    assert.equal(parsed2.imported, 1);
    assert.ok(cap2.stderr.includes('Fetching ALL'));

    const cap3 = makeIo();
    assert.equal(await runCli(['refresh_transactions', '--json', '{"mode":"full"}'], cap3.io), 0);
    assert.equal(JSON.parse(cap3.stdout).imported, 1);
    assert.equal(calls.length, 3);
  });

  it('supports MONARCH_COOKIE + MONARCH_CSRF_TOKEN env auth in CLI commands', async () => {
    delete process.env.MONARCH_TOKEN;
    process.env.MONARCH_COOKIE = '__proxy_cookie_placeholder__';
    process.env.MONARCH_CSRF_TOKEN = '__proxy_csrf_placeholder__';

    const calls = mockFetchStrict({ transactionRules: [{ id: 'r1' }] });
    const cap = makeIo();
    assert.equal(await runCli(['list-rules', '--json', '{}'], cap.io), 0);
    assert.equal(JSON.parse(cap.stdout)[0].id, 'r1');
    assert.equal(calls[0].opts.headers.Cookie, '__proxy_cookie_placeholder__');
    assert.equal(calls[0].opts.headers['x-csrftoken'], '__proxy_csrf_placeholder__');
  });

  it('list-rules, get-budget, and get-recurring support aliases and flags', async () => {
    const calls = mockFetchStrict(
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
    assert.equal(calls.length, 5);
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

    const calls = mockFetchStrict(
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
    assert.equal(calls.length, 9);
  });

  it('create-rule, update-rule, and delete-rule work', async () => {
    const existingRule = {
      id: 'rule-42',
      merchantNameCriteria: [{ operator: 'eq', value: 'Netflix' }],
      setCategoryAction: { id: 'cat-002', name: 'Subscriptions' },
    };
    const calls = mockFetchStrict(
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
    assert.equal(calls.length, 4);
  });

  it('set-budget-amount, review-recurring-stream (negative --amount & --flag=val), and mark-stream-not-recurring work', async () => {
    const calls = mockFetchStrict(
      { updateOrCreateFlexBudgetItem: { budgetItem: { id: 'flex-1', plannedCashFlowAmount: 4500, month: '2026-12-01' } } },
      {
        budgetData: {
          monthlyAmountsForFlexExpense: {
            monthlyAmounts: [{ month: '2026-12-01', plannedCashFlowAmount: 4500 }],
          },
        },
      },
      { reviewRecurringStream: { stream: { id: 's1', name: 'Netflix', reviewStatus: 'approved', frequency: 'monthly', isActive: false, baseDate: '2026-12-01', dayOfTheMonth: '1' }, errors: null } },
      { markStreamAsNotRecurring: { success: true, errors: null } },
      { recurringTransactionStreams: [] },
    );

    const bCap = makeIo();
    assert.equal(await runCli([
      'set-budget-amount', '--amount=4500', '--month=2026-12', '--flex=true', '--apply-to-future=false',
    ], bCap.io), 0);
    assert.equal(JSON.parse(bCap.stdout).verification.verified, true);
    assert.equal(calls[0].body.variables.input.applyToFuture, false);

    const rCap = makeIo();
    assert.equal(await runCli([
      'review-recurring-stream',
      '--stream-id', 's1',
      '--status', 'approved',
      '--amount', '-15.99',
      '--frequency', 'monthly',
      '--base-date', '2026-12-01',
      '--day-of-month', '1',
      '--active', 'false',
    ], rCap.io), 0);
    assert.equal(JSON.parse(rCap.stdout).verification.verified, true);
    assert.equal(calls[2].body.variables.input.amount, -15.99);
    assert.equal(calls[2].body.variables.input.isActive, false);

    const mCap = makeIo();
    assert.equal(await runCli(['mark_stream_not_recurring', 's1'], mCap.io), 0);
    assert.equal(JSON.parse(mCap.stdout).verification.verified, true);
    assert.equal(calls.length, 5);
  });

  it('rejects flag/JSON conflicts, extra positionals, mismatched IDs, single-dash flags, and missing flag values without calling fetch', async () => {
    const calls = mockFetchStrict(); // zero API calls allowed!

    const errorCases = [
      // --json mixed with other flags
      [['set-budget-amount', '--json', '{"amount":500,"month":"2026-12","categoryId":"c1"}', '--apply-to-future'], /Cannot combine --json/],
      [['set-budget-amount', '{"amount":500,"month":"2026-12","categoryId":"c1"}', '--apply-to-future'], /Cannot combine positional JSON/],
      [['review-recurring-stream', '--json', '{"streamId":"s1","reviewStatus":"approved"}', '--amount', '-10'], /Cannot combine --json/],
      [['review-recurring-stream', 's1', '{"reviewStatus":"approved"}', '--amount', '-10'], /Cannot combine positional JSON/],
      [['create-tag', '--json', '{"name":"Travel"}', '--color', '#fff'], /Cannot combine --json/],
      [['get-budget', '--json', '{"startMonth":"2026-01"}', '--end', '2026-03'], /Cannot combine --json/],
      [['refresh', '--json', '{"mode":"full"}', '--full'], /Cannot combine --json/],
      // Conflicting positional ID vs JSON id/streamId
      [['update-transaction', 'txn-A', '{"id":"txn-B","notes":"x"}'], /Conflicting id/],
      [['update-rule', 'rule-A', '{"id":"rule-B","setCategoryAction":"c1"}'], /Conflicting id/],
      [['review-recurring-stream', 's-A', '{"streamId":"s-B","reviewStatus":"ignored"}'], /Conflicting streamId/],
      // Extra positional args & unexpected flags on zero-arg commands
      [['delete-rule', 'r1', 'r2'], /Usage:/],
      [['mark-stream-not-recurring', 's1', 's2'], /Usage:/],
      [['review-recurring-stream', 'a', 'b', 'c'], /Usage:/],
      [['create-tag', 'Travel', '#111', '--color', '#222'], /not both/],
      [['get-budget', '--start', '2026-01', '2026-02'], /Cannot combine positional/],
      [['get-budget', '--start', '2026-01', '--start-month', '2026-02'], /Conflicting flags/],
      [['list-rules', '--bogus'], /Unknown flag/],
      [['accounts', '--bogus'], /Unknown flag/],
      [['schema', 'extra'], /Unexpected argument/],
      // Missing value before another flag, malformed refresh --json payload, and unknown single-dash flags
      [['create-tag', '--color', '--json', '{"name":"X"}'], /Missing value for --color/],
      [['create-tag', 'Travel', '--color', '--bogus'], /Missing value for --color/],
      [['create-tag', 'Travel', '--color', '-x'], /Missing value for --color/],
      [['refresh', '--json', 'not-json'], /Invalid JSON for --json/],
      [['refresh', '--json', '[]'], /--json must be a JSON object/],
      [['create-tag', '-x'], /Unknown flag: -x/],
      [['delete-rule', '-x'], /Unknown flag: -x/],
    ];

    for (const [argv, pattern] of errorCases) {
      const cap = makeIo();
      const code = await runCli(argv, cap.io);
      assert.equal(code, 1, `expected exit 1 for ${argv.join(' ')}`);
      assert.match(cap.stderr, pattern, `unexpected stderr for ${argv.join(' ')}: ${cap.stderr}`);
    }

    // Subcommand -h prints help and exits 0 without touching the API
    const helpCap = makeIo();
    assert.equal(await runCli(['delete-rule', '-h'], helpCap.io), 0);
    assert.ok(helpCap.stdout.includes('monarch-mcp'));
    assert.equal(calls.length, 0);
  });
});
