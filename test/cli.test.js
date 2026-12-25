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
    assert.ok(output.includes('--since'), 'should document refresh --since');
    assert.ok(output.includes('--months'), 'should document refresh --months');
    assert.ok(output.includes('serve'), 'should list serve command');
    assert.ok(output.includes('stats'), 'should list stats command');
    assert.ok(output.includes('get-tags'), 'should list get-tags command');
    assert.ok(output.includes('get-categories'), 'should list get-categories command');
    assert.ok(output.includes('get-transaction'), 'should list get-transaction command');
    assert.ok(output.includes('preview-rule'), 'should list preview-rule command');
    assert.ok(output.includes('graphql'), 'should list graphql command');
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

    const stats = JSON.parse(run('stats', env));
    assert.deepEqual(Object.keys(stats).sort(), [
      'accounts',
      'byCategoryType',
      'byYear',
      'dateRange',
      'topCategories',
      'topMerchants',
      'total',
    ]);
    assert.equal(stats.total[0].n, 5);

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
      HOME: process.env.HOME,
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
      const body = opts?.body ? JSON.parse(opts.body) : null;
      calls.push({ url, opts, body });
      if (i >= payloads.length) {
        throw new Error(`Unexpected fetch #${i + 1} (only ${payloads.length} queued)`);
      }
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

  it('stats, tags, and categories work without auth and without calling fetch', async () => {
    delete process.env.MONARCH_TOKEN;
    delete process.env.MONARCH_COOKIE;
    delete process.env.MONARCH_CSRF_TOKEN;
    process.env.HOME = '/tmp/nonexistent-home';
    const calls = mockFetchStrict();

    const sCap = makeIo();
    assert.equal(await runCli(['stats'], sCap.io), 0);
    const stats = JSON.parse(sCap.stdout);
    assert.equal(stats.total[0].n, 5);
    assert.equal(stats.dateRange[0].range, '2026-01-15 to 2026-01-18');
    assert.equal(stats.accounts.length, 3);

    const tCap = makeIo();
    assert.equal(await runCli(['tags'], tCap.io), 0);
    assert.deepEqual(JSON.parse(tCap.stdout), ['Grocery']);

    const cCap = makeIo();
    assert.equal(await runCli(['categories'], cCap.io), 0);
    assert.equal(JSON.parse(cCap.stdout).length, 5);

    assert.equal(calls.length, 0);
  });

  it('refresh supports --since, --since=, --months, --months=, --json=true/false, and JSON payloads', async () => {
    const calls = mockFetchStrict(
      { allTransactions: { totalCount: 1, results: [makeTxn({ id: 'txn-s1' })] } },
      { allTransactions: { totalCount: 1, results: [makeTxn({ id: 'txn-s2' })] } },
      { allTransactions: { totalCount: 1, results: [makeTxn({ id: 'txn-m1' })] } },
      { allTransactions: { totalCount: 1, results: [makeTxn({ id: 'txn-m2' })] } },
      { allTransactions: { totalCount: 1, results: [makeTxn({ id: 'txn-j1' })] } },
      { allTransactions: { totalCount: 1, results: [makeTxn({ id: 'txn-j2' })] } },
      { allTransactions: { totalCount: 1, results: [makeTxn({ id: 'txn-jt' })] } },
      { allTransactions: { totalCount: 1, results: [makeTxn({ id: 'txn-jf' })] } },
    );

    const cap1 = makeIo();
    assert.equal(await runCli(['refresh', '--since', '2026-01-01'], cap1.io), 0);
    assert.match(cap1.stderr, /Fetching transactions since 2026-01-01/);
    assert.match(cap1.stdout, /Database updated with 1 transactions since 2026-01-01/);
    assert.deepEqual(calls[0].body.variables.filters, { startDate: '2026-01-01' });

    const cap2 = makeIo();
    assert.equal(await runCli(['refresh', '--since=2026-01-15', '--json'], cap2.io), 0);
    assert.equal(JSON.parse(cap2.stdout).imported, 1);
    assert.deepEqual(calls[1].body.variables.filters, { startDate: '2026-01-15' });

    const cap3 = makeIo();
    assert.equal(await runCli(['refresh', '--json', '--months', '6'], cap3.io), 0);
    assert.match(cap3.stderr, /last 6 months/);
    assert.equal(JSON.parse(cap3.stdout).imported, 1);
    assert.match(calls[2].body.variables.filters.startDate, /^\d{4}-\d{2}-\d{2}$/);

    const cap4 = makeIo();
    assert.equal(await runCli(['refresh', '--months=1'], cap4.io), 0);
    assert.match(cap4.stderr, /last 1 month\./);
    assert.match(cap4.stdout, /last 1 month/);

    const cap5 = makeIo();
    assert.equal(await runCli(['refresh_transactions', '--json', '{"since":"2026-01-01"}'], cap5.io), 0);
    assert.equal(JSON.parse(cap5.stdout).imported, 1);
    assert.deepEqual(calls[4].body.variables.filters, { startDate: '2026-01-01' });

    const cap6 = makeIo();
    assert.equal(await runCli(['refresh_transactions', '--json', '{"months":6}'], cap6.io), 0);
    assert.equal(JSON.parse(cap6.stdout).imported, 1);

    const cap7 = makeIo();
    assert.equal(await runCli(['refresh', '--json=true', '--since', '2026-01-01'], cap7.io), 0);
    assert.equal(JSON.parse(cap7.stdout).imported, 1);
    assert.deepEqual(calls[6].body.variables.filters, { startDate: '2026-01-01' });

    const cap8 = makeIo();
    assert.equal(await runCli(['refresh', '--json=false', '--since', '2026-01-01'], cap8.io), 0);
    assert.match(cap8.stdout, /^Database updated with 1 transactions since 2026-01-01\n$/);
    assert.deepEqual(calls[7].body.variables.filters, { startDate: '2026-01-01' });
    assert.equal(calls.length, 8);
  });

  it('get-tags, get-categories, get-transaction (and aliases), and preview-rule work end-to-end', async () => {
    const calls = mockFetchStrict(
      { householdTransactionTags: [{ id: 'tag-1', name: 'Travel', color: '#00aa88', order: 0 }] },
      { householdTransactionTags: [{ id: 'tag-1', name: 'Travel', color: '#00aa88', order: 0 }] },
      { categories: [{ id: 'cat-1', name: 'Groceries', group: { id: 'grp-1', name: 'Food', type: 'expense' } }] },
      { categories: [{ id: 'cat-1', name: 'Groceries', group: { id: 'grp-1', name: 'Food', type: 'expense' } }] },
      { getTransaction: makeTxn({ id: 'txn-002' }) },
      { getTransaction: makeTxn({ id: 'txn-002' }) },
      { getTransaction: makeTxn({ id: 'txn-002' }) },
      { getTransaction: null },
      { transactionRulePreview: { totalCount: 2, results: [] } },
      { transactionRulePreview: { totalCount: 2, results: [] } },
    );

    const gt1 = makeIo();
    assert.equal(await runCli(['get-tags'], gt1.io), 0);
    assert.equal(JSON.parse(gt1.stdout)[0].id, 'tag-1');

    const gt2 = makeIo();
    assert.equal(await runCli(['get_tags', '--json', '{}'], gt2.io), 0);
    assert.equal(JSON.parse(gt2.stdout)[0].name, 'Travel');

    const gc1 = makeIo();
    assert.equal(await runCli(['get-categories'], gc1.io), 0);
    assert.equal(JSON.parse(gc1.stdout)[0].id, 'cat-1');

    const gc2 = makeIo();
    assert.equal(await runCli(['get_categories', '--json', '{}'], gc2.io), 0);
    assert.equal(JSON.parse(gc2.stdout)[0].name, 'Groceries');

    const tx1 = makeIo();
    assert.equal(await runCli(['get-transaction', 'txn-002'], tx1.io), 0);
    assert.equal(JSON.parse(tx1.stdout).id, 'txn-002');

    const tx2 = makeIo();
    assert.equal(await runCli(['transaction', 'txn-002'], tx2.io), 0);
    assert.equal(JSON.parse(tx2.stdout).id, 'txn-002');

    const tx3 = makeIo();
    assert.equal(await runCli(['get_transaction', '--json', '{"id":"txn-002"}'], tx3.io), 0);
    assert.equal(JSON.parse(tx3.stdout).id, 'txn-002');

    const txMissing = makeIo();
    assert.equal(await runCli(['get-transaction', 'txn-missing'], txMissing.io), 1);
    assert.match(txMissing.stderr, /not found/i);

    const pr1 = makeIo();
    assert.equal(await runCli([
      'preview-rule',
      '{"merchantNameCriteria":[{"operator":"contains","value":"Coffee"}]}',
    ], pr1.io), 0);
    assert.equal(JSON.parse(pr1.stdout).totalCount, 2);
    assert.deepEqual(calls[8].body.variables, {
      rule: { merchantNameCriteria: [{ operator: 'contains', value: 'Coffee' }] },
      offset: 0,
      limit: 30,
    });

    const pr2 = makeIo();
    assert.equal(await runCli([
      'preview_rule',
      '--json',
      '{"merchantNameCriteria":[{"operator":"eq","value":"Acme"}],"setCategoryAction":"cat-1","offset":5,"limit":10}',
    ], pr2.io), 0);
    assert.equal(JSON.parse(pr2.stdout).totalCount, 2);
    assert.deepEqual(calls[9].body.variables, {
      rule: { merchantNameCriteria: [{ operator: 'eq', value: 'Acme' }], setCategoryAction: 'cat-1' },
      offset: 5,
      limit: 10,
    });
    assert.equal(calls.length, 10);
  });

  it('graphql supports positional query/vars, flags, --file, --json, and surfaces GraphQL errors', async () => {
    const queryFile = path.join(tmpDir, 'probe.gql');
    fs.writeFileSync(queryFile, 'query FromFile($x: Int) { categories { id } }\n');

    const calls = mockFetchStrict(
      { categories: [{ id: 'c1' }] },
      { getTransaction: { id: 't1' } },
      { categories: [{ id: 'c2' }] },
      { categories: [{ id: 'c3' }] },
      { categories: [{ id: 'c4' }] },
      { categories: [{ id: 'c5' }] },
      { categories: [{ id: 'c6' }] },
    );

    const g1 = makeIo();
    assert.equal(await runCli(['graphql', '{ categories { id } }'], g1.io), 0);
    assert.deepEqual(JSON.parse(g1.stdout), { categories: [{ id: 'c1' }] });
    assert.deepEqual(calls[0].body, { query: '{ categories { id } }', variables: {} });
    assert.equal('operationName' in calls[0].body, false);

    const g2 = makeIo();
    assert.equal(await runCli(['graphql', 'query($id: UUID!) { getTransaction(id: $id) { id } }', '{"id":"t1"}'], g2.io), 0);
    assert.deepEqual(JSON.parse(g2.stdout), { getTransaction: { id: 't1' } });
    assert.deepEqual(calls[1].body.variables, { id: 't1' });

    const g3 = makeIo();
    assert.equal(await runCli(['graphql', 'query Q { categories { id } }', '--variables', '{"a":1}', '--operation-name', 'Q'], g3.io), 0);
    assert.deepEqual(calls[2].body, { query: 'query Q { categories { id } }', variables: { a: 1 }, operationName: 'Q' });

    const g4 = makeIo();
    assert.equal(await runCli(['graphql', 'query Q { categories { id } }', '--vars={"a":2}', '--operation-name=Q'], g4.io), 0);
    assert.deepEqual(calls[3].body, { query: 'query Q { categories { id } }', variables: { a: 2 }, operationName: 'Q' });

    const g5 = makeIo();
    assert.equal(await runCli(['graphql', '--file', queryFile, '--variables', '{"x":3}', '--operation-name', 'FromFile'], g5.io), 0);
    assert.match(calls[4].body.query, /query FromFile/);
    assert.deepEqual(calls[4].body.variables, { x: 3 });
    assert.equal(calls[4].body.operationName, 'FromFile');

    const g6 = makeIo();
    assert.equal(await runCli(['graphql', `--file=${queryFile}`, '--vars', '{"x":4}'], g6.io), 0);
    assert.deepEqual(calls[5].body.variables, { x: 4 });

    const g7 = makeIo();
    assert.equal(await runCli(['graphql', '--json', '{"query":"{ categories { id } }","variables":{"a":5},"operationName":"Op"}'], g7.io), 0);
    assert.deepEqual(calls[6].body, { query: '{ categories { id } }', variables: { a: 5 }, operationName: 'Op' });
    assert.equal(calls.length, 7);

    // Server GraphQL error exits 1
    globalThis.fetch = () => Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ errors: [{ message: 'Invalid field' }] }),
    });
    const gErr = makeIo();
    assert.equal(await runCli(['graphql', '{ bogus }'], gErr.io), 1);
    assert.match(gErr.stderr, /Invalid field/);
  });

  it('refresh and graphql pre-validate bad arguments before loading auth or printing progress banners', async () => {
    delete process.env.MONARCH_TOKEN;
    delete process.env.MONARCH_COOKIE;
    delete process.env.MONARCH_CSRF_TOKEN;
    process.env.HOME = '/tmp/nonexistent-home';
    const calls = mockFetchStrict();

    const badRefreshCases = [
      [['refresh', '--since', '2026-02-30'], /YYYY-MM-DD/],
      [['refresh', '--months', '9999'], /1200|between 1 and 1200/i],
      [['refresh', '--json', '{"since":"2026-02-30"}'], /YYYY-MM-DD/],
      [['refresh', '--json', '{"months":1201}'], /1200|between 1 and 1200/i],
    ];
    for (const [argv, pattern] of badRefreshCases) {
      const cap = makeIo();
      assert.equal(await runCli(argv, cap.io), 1, `expected exit 1 for ${argv.join(' ')}`);
      assert.match(cap.stderr, pattern);
      assert.ok(!cap.stderr.includes('Fetching'), `must not print Fetching banner for ${argv.join(' ')}`);
    }

    const badGqlCases = [
      [['graphql', '   '], /query must be a non-empty string/i],
      [['graphql', '{ x }', '--operation-name', ''], /operationName must be a non-empty string/i],
      [['graphql', '--json', '{"query":""}'], /query must be a non-empty string/i],
      [['graphql', '--json', '{"query":"{ x }","operationName":"   "}'], /operationName must be a non-empty string/i],
      [['graphql', '--file', tmpDir], /Failed to read GraphQL query file/i],
      [['graphql', '--json', '{"query":"{ x }","variables":null}'], /variables must be a JSON object/i],
    ];
    for (const [argv, pattern] of badGqlCases) {
      const cap = makeIo();
      assert.equal(await runCli(argv, cap.io), 1, `expected exit 1 for ${argv.join(' ')}`);
      assert.match(cap.stderr, pattern);
    }
    assert.equal(calls.length, 0);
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
      // stats, get-tags, get-categories, get-transaction, preview-rule rejections
      [['stats', 'extra'], /Unexpected argument/],
      [['stats', '--bogus'], /Unknown flag/],
      [['stats', '--json', '{}'], /Unknown flag/],
      [['get-tags', 'extra'], /Unexpected argument/],
      [['get-tags', '--bogus'], /Unknown flag/],
      [['get-tags', '--json', '{"x":1}'], /Unexpected field/],
      [['get-categories', 'extra'], /Unexpected argument/],
      [['get-categories', '--bogus'], /Unknown flag/],
      [['get-categories', '--json', '{"x":1}'], /Unexpected field/],
      [['get-transaction'], /Usage:/],
      [['get-transaction', 'a', 'b'], /Usage:/],
      [['transaction', '--json', '{"id":"t1"}', 't2'], /Cannot combine --json/],
      [['get-transaction', '-x'], /Unknown flag: -x/],
      [['get-transaction', ''], /id must be a non-empty string/],
      [['get-transaction', '--json', '{"id":"t1","extra":1}'], /Unknown get_transaction field/],
      [['preview-rule'], /Usage:/],
      [['preview-rule', '{}', '{}'], /Usage:/],
      [['preview-rule', 'not-json'], /Invalid JSON/],
      [['preview-rule', '[]'], /must be a JSON object/],
      [['preview-rule', '--json', '{}', '{}'], /Cannot combine --json/],
      [['preview-rule', '{}'], /criteria field/],
      [['preview-rule', '{"merchantNameCriteria":[{"operator":"eq","value":"X"}],"applyToExistingTransactions":true}'], /Unknown preview_rule field/],
      [['preview-rule', '{"merchantNameCriteria":[{"operator":"eq","value":"X"}],"offset":-1}'], /offset/],
      [['preview-rule', '{"merchantNameCriteria":[{"operator":"eq","value":"X"}],"limit":101}'], /limit/],
      // refresh --since / --months / --json conflicts and bad values
      [['refresh', '--full', '--since', '2026-01-01'], /Cannot combine/],
      [['refresh', '--full', '--months', '6'], /Cannot combine/],
      [['refresh', '--mode', 'full', '--since', '2026-01-01'], /Cannot combine/],
      [['refresh', '--mode', 'full', '--months', '6'], /Cannot combine/],
      [['refresh', '--since', '2026-01-01', '--months', '6'], /Cannot combine/],
      [['refresh', '--json', '{"mode":"recent"}', '--since', '2026-01-01'], /Cannot combine --json/],
      [['refresh', '--json', '{"mode":"recent"}', '--months', '6'], /Cannot combine --json/],
      [['refresh', '--json', '{"since":"2026-01-01"}', '--json', '{"months":6}'], /more than once/],
      [['refresh', '--json', '{"mode":"full","since":"2026-01-01"}'], /Cannot combine/],
      [['refresh', '--json', '{"since":"2026-01-01","months":6}'], /Cannot combine/],
      [['refresh', '--since'], /Missing value for --since/],
      [['refresh', '--since', '--json'], /Missing value for --since/],
      [['refresh', '--months'], /Missing value for --months/],
      [['refresh', '--months', '--json'], /Missing value for --months/],
      [['refresh', '--since', '2026-1-1'], /YYYY-MM-DD/],
      [['refresh', '--since', '2026-02-30'], /YYYY-MM-DD/],
      [['refresh', '--months', '0'], /positive integer/],
      [['refresh', '--months', '-2'], /positive integer/],
      [['refresh', '--months', '1.5'], /positive integer/],
      [['refresh', '--months', 'abc'], /positive integer/],
      [['refresh', '--months='], /positive integer/],
      [['refresh', '--months', '1201'], /between 1 and 1200/],
      [['refresh', '--json', '{"months":"6"}'], /integer/],
      [['refresh', '--json', '{"unknown":1}'], /Unknown refresh field/],
      // graphql conflicts and invalid args
      [['graphql'], /Usage:/],
      [['graphql', '--variables', '{}'], /Usage:/],
      [['graphql', '{ x }', '{}', 'extra'], /Usage:/],
      [['graphql', '--json', '{"query":"{ x }"}', '--variables', '{}'], /Cannot combine --json/],
      [['graphql', '--json', '{"query":"{ x }"}', '{ x }'], /Cannot combine --json/],
      [['graphql', '--file', 'q.gql', '{ x }'], /Cannot combine --file/],
      [['graphql', '--file', ''], /--file path must be a non-empty string/],
      [['graphql', '--file='], /--file path must be a non-empty string/],
      [['graphql', '--file', '/nonexistent/path/query.gql'], /Failed to read GraphQL query file/],
      [['graphql', '{ x }', '--variables', '{}', '--vars', '{}'], /Conflicting flags/],
      [['graphql', '{ x }', '{}', '--variables', '{}'], /not both/],
      [['graphql', '{ x }', '{}', '--vars', '{}'], /not both/],
      [['graphql', '{ x }', 'not-json'], /Invalid JSON for variables/],
      [['graphql', '{ x }', '--vars', '{bad'], /Invalid JSON for --vars/],
      [['graphql', '{ x }', '[1,2]'], /variables must be a JSON object/],
      [['graphql', '{ x }', '--variables', 'null'], /--variables must be a JSON object/],
      [['graphql', '--json', '{"query":"{ x }","variables":[]}'], /variables must be a JSON object/],
      [['graphql', '--json', '{"query":""}'], /query must be a non-empty string/],
      [['graphql', '--json', '{"query":123}'], /query must be a non-empty string/],
      [['graphql', '{ x }', '--operation-name', ''], /operationName must be a non-empty string/],
      [['graphql', '--json', '{"query":"{ x }","operationName":""}'], /operationName must be a non-empty string/],
      [['graphql', '--json', '{"query":"{ x }","extra":1}'], /Unknown graphql field/],
      [['graphql', '--file'], /Missing value for --file/],
      [['graphql', '{ x }', '--variables'], /Missing value for --variables/],
      [['graphql', '{ x }', '--vars'], /Missing value for --vars/],
      [['graphql', '{ x }', '--operation-name'], /Missing value for --operation-name/],
      [['graphql', '--json'], /Missing value for --json/],
      [['graphql', '--file', '--variables', '{}'], /Missing value for --file/],
      [['graphql', '-x'], /Unknown flag: -x/],
      [['graphql', '--bogus'], /Unknown flag: --bogus/],
      // Duplicate flags on refresh
      [['refresh', '--since', '2026-02-30', '--since', '2026-01-01'], /Duplicate flag: --since/],
      [['refresh', '--since=2026-01-01', '--since=2026-02-01'], /Duplicate flag: --since/],
      [['refresh', '--months', '1201', '--months', '6'], /Duplicate flag: --months/],
      [['refresh', '--months=3', '--months', '6'], /Duplicate flag: --months/],
      [['refresh', '--mode', 'full', '--mode', 'recent', '--since', '2026-01-01'], /Duplicate flag: --mode/],
      [['refresh', '--full', '--full'], /Duplicate flag: --full/],
      [['refresh', '--full', '--full=false'], /Duplicate flag: --full/],
      [['refresh', '--json', '{"since":"2026-01-01"}', '--json=false'], /Duplicate flag: --json/],
      [['refresh', '--json=false', '--json', '{"since":"2026-01-01"}'], /Duplicate flag: --json/],
      [['refresh', '--json', '{"since":"2026-01-01"}', '--json=true'], /Duplicate flag: --json/],
      [['refresh', '--json=true', '--json', '{"since":"2026-01-01"}'], /Duplicate flag: --json/],
      [['refresh', '--json', '{"since":"2026-01-01"}', '--json'], /Duplicate flag: --json/],
      [['refresh', '--json', '--json', '{"since":"2026-01-01"}'], /Duplicate flag: --json/],
      [['refresh', '--json', '--json'], /Duplicate flag: --json/],
      [['refresh', '--json', '{"x":"--help"}'], /Unknown refresh field/],
      // Duplicate flags on graphql & parseArgs commands
      [['graphql', '{ x }', '--variables', '{bad', '--variables', '{}'], /Duplicate flag: --variables/],
      [['graphql', '{ x }', '--vars', '{"a":1}', '--vars={"b":2}'], /Duplicate flag: --vars/],
      [['graphql', '{ x }', '--operation-name', 'A', '--operation-name', 'B'], /Duplicate flag: --operation-name/],
      [['graphql', '--json', '{"query":"{ a }"}', '--json', '{"query":"{ b }"}'], /Duplicate flag: --json/],
      [['set-budget-amount', '--amount', '100', '--month', '2026-12', '--flex', '--flex'], /Duplicate flag: --flex/],
    ];

    const emptyGqlFile = path.join(tmpDir, 'empty.gql');
    fs.writeFileSync(emptyGqlFile, '   \n');
    const validGqlFile = path.join(tmpDir, 'valid.gql');
    fs.writeFileSync(validGqlFile, '{ categories { id } }\n');
    errorCases.push([['graphql', '--file', emptyGqlFile], /query must be a non-empty string/]);
    errorCases.push([['graphql', '--file', '/nonexistent.gql', '--file', validGqlFile], /Duplicate flag: --file/]);

    for (const [argv, pattern] of errorCases) {
      const cap = makeIo();
      const code = await runCli(argv, cap.io);
      assert.equal(code, 1, `expected exit 1 for ${argv.join(' ')}`);
      assert.match(cap.stderr, pattern, `unexpected stderr for ${argv.join(' ')}: ${cap.stderr}`);
    }

    // Subcommand -h / --help prints help and exits 0 without touching the API or reading files
    for (const argv of [
      ['delete-rule', '-h'],
      ['stats', '-h'],
      ['get-tags', '-h'],
      ['get-categories', '-h'],
      ['get-transaction', '-h'],
      ['preview-rule', '-h'],
      ['graphql', '-h'],
      ['graphql', '--file', '/nonexistent/path/ignored.gql', '--help'],
      ['refresh', '--months', 'abc', '--help'],
      ['refresh', '--json', '{', '--help'],
      ['refresh', '--since', '2026-02-30', '--help'],
    ]) {
      const helpCap = makeIo();
      assert.equal(await runCli(argv, helpCap.io), 0, `expected exit 0 for ${argv.join(' ')}`);
      assert.ok(helpCap.stdout.includes('monarch-mcp'));
    }
    assert.equal(calls.length, 0);
  });
});
