import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

// Point to fixture DB
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DB = path.join(__dirname, 'fixtures', 'monarch.db');
process.env.MONARCH_DATA_DIR = path.join(__dirname, 'fixtures');

async function createTestPair() {
  const { createServer } = await import('../src/server.js');
  const server = createServer();
  const client = new Client({ name: 'test-client', version: '0.1.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return { server, client, close: () => Promise.all([server.close(), client.close()]) };
}

describe('MCP Tools registration', () => {
  let client, close;

  before(async () => { ({ client, close } = await createTestPair()); });
  after(async () => { await close(); });

  it('lists all 19 tools including new live read tools and excludes CLI-only commands', async () => {
    const result = await client.listTools();
    const names = result.tools.map(t => t.name);

    assert.equal(names.length, 19, 'should register exactly 19 MCP tools');
    for (const expected of [
      'query_transactions',
      'refresh_transactions',
      'get_tags',
      'get_categories',
      'get_transaction',
      'preview_rule',
      'list_rules',
    ]) {
      assert.ok(names.includes(expected), `should have ${expected}`);
    }
    assert.ok(!names.includes('graphql'), 'graphql must stay CLI-only');
    assert.ok(!names.includes('stats'), 'stats must stay CLI-only');
  });

  it('each tool has a description and inputSchema', async () => {
    const result = await client.listTools();
    for (const tool of result.tools) {
      assert.ok(tool.description, `${tool.name} should have a description`);
      assert.ok(tool.inputSchema, `${tool.name} should have an inputSchema`);
    }
  });

  it('does not register deprecated queue tools', async () => {
    const result = await client.listTools();
    const names = result.tools.map(t => t.name);
    for (const name of names) {
      assert.ok(!name.startsWith('queue_'), `${name} must not be registered here`);
    }
  });

  it('instructions and write tool schemas point callers to live reference read tools', async () => {
    const instructions = client.getInstructions();
    for (const name of ['get_tags', 'get_categories', 'get_transaction', 'preview_rule']) {
      assert.ok(instructions.includes(name), `instructions should mention ${name}`);
    }

    const result = await client.listTools();
    const setTags = result.tools.find(t => t.name === 'set_transaction_tags');
    assert.match(setTags.inputSchema.properties.tagIds.description, /get_tags/);

    const updateTxn = result.tools.find(t => t.name === 'update_transaction');
    assert.match(updateTxn.inputSchema.properties.categoryId.description, /get_categories/);

    const setBudget = result.tools.find(t => t.name === 'set_budget_amount');
    assert.match(setBudget.inputSchema.properties.categoryId.description, /get_categories/);
  });
});

describe('query_transactions tool', () => {
  let client, close;

  before(async () => { ({ client, close } = await createTestPair()); });
  after(async () => { await close(); });

  it('executes a simple SELECT and returns JSON results', async () => {
    const result = await client.callTool({
      name: 'query_transactions',
      arguments: { sql: 'SELECT COUNT(*) AS n FROM transactions' },
    });

    assert.ok(!result.isError, 'should not be an error');
    const text = result.content[0].text;
    const data = JSON.parse(text);
    assert.ok(Array.isArray(data), 'should return an array');
    assert.equal(data.length, 1, 'COUNT should return one row');
    assert.ok(data[0].n > 0, 'should have transactions');
  });

  it('supports complex queries with WHERE, GROUP BY, ORDER BY', async () => {
    const result = await client.callTool({
      name: 'query_transactions',
      arguments: {
        sql: `SELECT category_name, COUNT(*) AS n
              FROM transactions
              WHERE category_type = 'expense'
              GROUP BY category_name
              ORDER BY n DESC
              LIMIT 3`,
      },
    });

    const data = JSON.parse(result.content[0].text);
    assert.ok(data.length > 0, 'should return rows');
    assert.ok('category_name' in data[0], 'should have category_name');
    assert.ok('n' in data[0], 'should have count');
  });

  it('supports WITH (CTE) queries', async () => {
    const result = await client.callTool({
      name: 'query_transactions',
      arguments: {
        sql: `WITH monthly AS (
                SELECT SUBSTR(date, 1, 7) AS month, SUM(amount) AS total
                FROM transactions
                WHERE category_type = 'expense'
                GROUP BY month
              )
              SELECT month, total FROM monthly ORDER BY month DESC LIMIT 1`,
      },
    });

    const data = JSON.parse(result.content[0].text);
    assert.equal(data.length, 1);
    assert.ok('month' in data[0]);
    assert.ok('total' in data[0]);
  });

  it('rejects INSERT statements', async () => {
    const result = await client.callTool({
      name: 'query_transactions',
      arguments: { sql: "INSERT INTO transactions (id) VALUES ('evil')" },
    });

    assert.ok(result.isError, 'should be an error');
    const text = result.content[0].text;
    assert.ok(text.includes('SELECT') || text.includes('Only'), 'should mention SELECT restriction');
  });

  it('rejects DELETE statements', async () => {
    const result = await client.callTool({
      name: 'query_transactions',
      arguments: { sql: 'DELETE FROM transactions' },
    });

    assert.ok(result.isError, 'should be an error');
  });

  it('rejects DROP statements', async () => {
    const result = await client.callTool({
      name: 'query_transactions',
      arguments: { sql: 'DROP TABLE transactions' },
    });

    assert.ok(result.isError, 'should be an error');
  });

  it('returns empty array for queries with no results', async () => {
    const result = await client.callTool({
      name: 'query_transactions',
      arguments: {
        sql: "SELECT * FROM transactions WHERE merchant_name = 'XYZNONEXISTENT999' LIMIT 1",
      },
    });

    const data = JSON.parse(result.content[0].text);
    assert.ok(Array.isArray(data));
    assert.equal(data.length, 0);
  });

  it('returns a helpful error for malformed SQL', async () => {
    const result = await client.callTool({
      name: 'query_transactions',
      arguments: { sql: 'SELECT FROM WHERE BROKEN' },
    });

    assert.ok(result.isError, 'should be an error');
  });
});

function setupLiveTestEnv({ withTempDb = false } = {}) {
  const saved = {
    fetch: globalThis.fetch,
    MONARCH_TOKEN: process.env.MONARCH_TOKEN,
    MONARCH_COOKIE: process.env.MONARCH_COOKIE,
    MONARCH_CSRF_TOKEN: process.env.MONARCH_CSRF_TOKEN,
    MONARCH_DATA_DIR: process.env.MONARCH_DATA_DIR,
  };
  let tmpDir = null;
  if (withTempDb) {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monarch-tools-test-'));
    fs.copyFileSync(FIXTURE_DB, path.join(tmpDir, 'monarch.db'));
    process.env.MONARCH_DATA_DIR = tmpDir;
  }
  process.env.MONARCH_TOKEN = 'fake-tools-test-token';
  delete process.env.MONARCH_COOKIE;
  delete process.env.MONARCH_CSRF_TOKEN;

  const calls = [];
  function mockFetchStrict(...responses) {
    let idx = 0;
    calls.length = 0;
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

  function restore() {
    globalThis.fetch = saved.fetch;
    for (const key of ['MONARCH_TOKEN', 'MONARCH_COOKIE', 'MONARCH_CSRF_TOKEN', 'MONARCH_DATA_DIR']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return { calls, mockFetchStrict, restore };
}

describe('refresh_transactions tool', () => {
  let client, close, env;

  before(async () => { ({ client, close } = await createTestPair()); });
  after(async () => { await close(); });
  beforeEach(() => { env = setupLiveTestEnv({ withTempDb: true }); });
  afterEach(() => { env.restore(); });

  it('exposes mode, since, and months parameters with bounds in inputSchema', async () => {
    const result = await client.listTools();
    const tool = result.tools.find(t => t.name === 'refresh_transactions');
    const props = tool.inputSchema.properties;

    assert.ok('mode' in props, 'should have mode parameter');
    assert.ok('since' in props, 'should have since parameter');
    assert.ok('months' in props, 'should have months parameter');
    assert.equal(props.months.type, 'integer');
    assert.equal(props.months.minimum, 1);
    assert.equal(props.months.maximum, 1200);
    assert.ok(new RegExp(props.since.pattern).test('2026-01-01'));
    assert.ok(!new RegExp(props.since.pattern).test('2026-1-1'));
    assert.equal(tool.inputSchema.additionalProperties, false);
  });

  it('forwards since and months filters to the API and updates temp mirror', async () => {
    const sampleTxn = {
      id: 'txn-ref-1', amount: -14.5, date: '2026-02-05',
      originalDate: null, plaidName: 'SHOP', notes: null,
      pending: false, hideFromReports: false, needsReview: false,
      isRecurring: false, isSplitTransaction: false, hasSplitTransactions: false,
      originalTransaction: null,
      merchant: { id: 'm1', name: 'Shop' },
      category: { id: 'c1', name: 'Shopping', group: { id: 'g1', name: 'Shopping', type: 'expense' } },
      account: { id: 'a1', displayName: 'Checking' },
      tags: [],
    };
    env.mockFetchStrict(
      { allTransactions: { totalCount: 1, results: [sampleTxn] } },
      { allTransactions: { totalCount: 1, results: [sampleTxn] } },
    );

    const sinceRes = await client.callTool({
      name: 'refresh_transactions',
      arguments: { since: '2026-01-01' },
    });
    assert.ok(!sinceRes.isError);
    const sincePayload = JSON.parse(sinceRes.content[0].text);
    assert.equal(sincePayload.success, true);
    assert.equal(sincePayload.imported, 1);
    assert.deepEqual(env.calls[0].body.variables.filters, { startDate: '2026-01-01' });

    const monthsRes = await client.callTool({
      name: 'refresh_transactions',
      arguments: { months: 6 },
    });
    assert.ok(!monthsRes.isError);
    const monthsPayload = JSON.parse(monthsRes.content[0].text);
    assert.equal(monthsPayload.success, true);
    assert.equal(monthsPayload.imported, 1);
    assert.match(env.calls[1].body.variables.filters.startDate, /^\d{4}-\d{2}-\d{2}$/);
  });

  it('rejects conflicting or invalid refresh arguments with 0 fetch calls', async () => {
    env.mockFetchStrict();
    const cases = [
      [{ mode: 'full', since: '2026-01-01' }, /Cannot combine/i],
      [{ mode: 'full', months: 6 }, /Cannot combine/i],
      [{ since: '2026-01-01', months: 6 }, /Cannot combine/i],
      [{ since: '2026-1-1' }, /YYYY-MM-DD/],
      [{ since: '2026-02-30' }, /YYYY-MM-DD/],
      [{ months: 0 }, /months|>=1|small/i],
      [{ months: 1.5 }, /months|int/i],
      [{ months: 1201 }, /months|<=1200|1200|big/i],
      [{ startDate: '2026-01-01' }, /Unrecognized key/i],
    ];
    for (const [badArgs, pattern] of cases) {
      const res = await client.callTool({ name: 'refresh_transactions', arguments: badArgs });
      assert.equal(res.isError, true, `expected error for ${JSON.stringify(badArgs)}`);
      assert.match(res.content[0].text, pattern, `unexpected error for ${JSON.stringify(badArgs)}: ${res.content[0].text}`);
    }
    assert.equal(env.calls.length, 0);
  });
});

describe('get_tags tool', () => {
  let client, close, env;

  before(async () => { ({ client, close } = await createTestPair()); });
  after(async () => { await close(); });
  beforeEach(() => { env = setupLiveTestEnv(); });
  afterEach(() => { env.restore(); });

  it('returns live household tags with IDs', async () => {
    env.mockFetchStrict({
      householdTransactionTags: [
        { id: 'tag-1', name: 'Travel', color: '#00aa88', order: 0 },
      ],
    });
    const res = await client.callTool({ name: 'get_tags', arguments: {} });
    assert.ok(!res.isError);
    assert.deepEqual(JSON.parse(res.content[0].text), [
      { id: 'tag-1', name: 'Travel', color: '#00aa88', order: 0 },
    ]);
    assert.match(env.calls[0].body.query, /householdTransactionTags/);
  });

  it('surfaces HTTP errors as tool errors without leaking token', async () => {
    env.mockFetchStrict({ ok: false, status: 401, text: 'Unauthorized' });
    const res = await client.callTool({ name: 'get_tags', arguments: {} });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /HTTP 401/);
    assert.ok(!res.content[0].text.includes('fake-tools-test-token'));
  });
});

describe('get_categories tool', () => {
  let client, close, env;

  before(async () => { ({ client, close } = await createTestPair()); });
  after(async () => { await close(); });
  beforeEach(() => { env = setupLiveTestEnv(); });
  afterEach(() => { env.restore(); });

  it('returns live categories with group metadata', async () => {
    env.mockFetchStrict({
      categories: [
        { id: 'cat-1', name: 'Groceries', group: { id: 'grp-1', name: 'Food', type: 'expense' } },
      ],
    });
    const res = await client.callTool({ name: 'get_categories', arguments: {} });
    assert.ok(!res.isError);
    assert.deepEqual(JSON.parse(res.content[0].text), [
      { id: 'cat-1', name: 'Groceries', group: { id: 'grp-1', name: 'Food', type: 'expense' } },
    ]);
    assert.match(env.calls[0].body.query, /categories/);
  });

  it('surfaces GraphQL errors as tool errors', async () => {
    env.mockFetchStrict({ json: { errors: [{ message: 'Backend error' }] } });
    const res = await client.callTool({ name: 'get_categories', arguments: {} });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /Backend error/);
  });
});

describe('get_transaction tool', () => {
  let client, close, env;

  before(async () => { ({ client, close } = await createTestPair()); });
  after(async () => { await close(); });
  beforeEach(() => { env = setupLiveTestEnv(); });
  afterEach(() => { env.restore(); });

  it('fetches a single live transaction by ID', async () => {
    env.mockFetchStrict({
      getTransaction: { id: 'txn-002', amount: -15.99, merchant: { id: 'm1', name: 'Netflix' } },
    });
    const res = await client.callTool({ name: 'get_transaction', arguments: { id: 'txn-002' } });
    assert.ok(!res.isError);
    const data = JSON.parse(res.content[0].text);
    assert.equal(data.id, 'txn-002');
    assert.deepEqual(env.calls[0].body.variables, { id: 'txn-002' });
  });

  it('returns isError when transaction is not found', async () => {
    env.mockFetchStrict({ getTransaction: null });
    const res = await client.callTool({ name: 'get_transaction', arguments: { id: 'txn-missing' } });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /txn-missing not found/);
  });

  it('rejects whitespace-only id with 0 fetch calls', async () => {
    env.mockFetchStrict();
    const res = await client.callTool({ name: 'get_transaction', arguments: { id: '   ' } });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /id must be a non-empty string/i);
    assert.equal(env.calls.length, 0);
  });
});

describe('preview_rule tool', () => {
  let client, close, env;

  before(async () => { ({ client, close } = await createTestPair()); });
  after(async () => { await close(); });
  beforeEach(() => { env = setupLiveTestEnv(); });
  afterEach(() => { env.restore(); });

  it('exposes strict schema with rule fields + offset/limit and omits applyToExistingTransactions', async () => {
    const result = await client.listTools();
    const tool = result.tools.find(t => t.name === 'preview_rule');
    const props = tool.inputSchema.properties;

    assert.ok('merchantNameCriteria' in props);
    assert.ok('setCategoryAction' in props);
    assert.ok('offset' in props);
    assert.ok('limit' in props);
    assert.equal('applyToExistingTransactions' in props, false);
    assert.equal(tool.inputSchema.additionalProperties, false);
  });

  it('runs criteria-only preview with defaults and custom criteria+actions+pagination', async () => {
    env.mockFetchStrict(
      { transactionRulePreview: { totalCount: 4, results: [] } },
      { transactionRulePreview: { totalCount: 4, results: [] } },
    );

    const res1 = await client.callTool({
      name: 'preview_rule',
      arguments: { merchantNameCriteria: [{ operator: 'contains', value: 'Coffee' }] },
    });
    assert.ok(!res1.isError);
    assert.deepEqual(JSON.parse(res1.content[0].text), { totalCount: 4, results: [] });
    assert.match(env.calls[0].body.query, /Common_PreviewTransactionRule/);
    assert.deepEqual(env.calls[0].body.variables, {
      rule: { merchantNameCriteria: [{ operator: 'contains', value: 'Coffee' }] },
      offset: 0,
      limit: 30,
    });

    const res2 = await client.callTool({
      name: 'preview_rule',
      arguments: {
        merchantNameCriteria: [{ operator: 'eq', value: 'Acme' }],
        setCategoryAction: 'cat-1',
        offset: 10,
        limit: 5,
      },
    });
    assert.ok(!res2.isError);
    assert.deepEqual(env.calls[1].body.variables, {
      rule: {
        merchantNameCriteria: [{ operator: 'eq', value: 'Acme' }],
        setCategoryAction: 'cat-1',
      },
      offset: 10,
      limit: 5,
    });
  });

  it('rejects missing criteria, applyToExistingTransactions, unknown keys, and invalid bounds with 0 fetch calls', async () => {
    env.mockFetchStrict();
    const cases = [
      [{}, /criteria field/i],
      [{ setCategoryAction: 'cat-1' }, /criteria field/i],
      [{ merchantNameCriteria: [{ operator: 'eq', value: 'X' }], applyToExistingTransactions: true }, /Unrecognized key|applyToExistingTransactions/i],
      [{ merchantNameCriteria: [{ operator: 'eq', value: 'X' }], bogus: 1 }, /Unrecognized key|bogus/i],
      [{ merchantNameCriteria: [{ operator: 'eq', value: 'X' }], offset: -1 }, /offset|>=0|small/i],
      [{ merchantNameCriteria: [{ operator: 'eq', value: 'X' }], offset: 1.5 }, /offset|int/i],
      [{ merchantNameCriteria: [{ operator: 'eq', value: 'X' }], limit: 0 }, /limit|>=1|small/i],
      [{ merchantNameCriteria: [{ operator: 'eq', value: 'X' }], limit: 101 }, /limit|<=100|big/i],
      [{ merchantNameCriteria: [{ operator: 'eq', value: 'X' }], limit: 2.5 }, /limit|int/i],
      [{ merchantNameCriteria: [{ operator: 'EQUALS', value: 'X' }] }, /contains|eq|operator/i],
      [{ merchantNameCriteria: [{ operator: 'eq', value: 'Coffee', extra: true }] }, /Unrecognized key/i],
      [{ amountCriteria: { operator: 'eq', isExpense: true, val: 50 } }, /Unrecognized key/i],
      [{ amountCriteria: { operator: 'between', isExpense: true, valueRange: { lower: 1, upper: 5, extra: 9 } } }, /Unrecognized key/i],
      [{
        merchantNameCriteria: [{ operator: 'eq', value: 'X' }],
        splitTransactionsAction: {
          amountType: 'PERCENTAGE',
          splitsInfo: [{ merchantName: 'A', categoryId: 'c1', amount: 1 }],
          extra: true,
        },
      }, /Unrecognized key/i],
      [{
        merchantNameCriteria: [{ operator: 'eq', value: 'X' }],
        splitTransactionsAction: {
          amountType: 'PERCENTAGE',
          splitsInfo: [{ merchantName: 'A', categoryId: 'c1', amount: 1, extra: true }],
        },
      }, /Unrecognized key/i],
    ];
    for (const [badArgs, pattern] of cases) {
      const res = await client.callTool({ name: 'preview_rule', arguments: badArgs });
      assert.equal(res.isError, true, `expected error for ${JSON.stringify(badArgs)}`);
      assert.match(res.content[0].text, pattern, `unexpected error for ${JSON.stringify(badArgs)}: ${res.content[0].text}`);
    }
    assert.equal(env.calls.length, 0);
  });

  it('surfaces API errors as tool errors', async () => {
    env.mockFetchStrict({ json: { errors: [{ message: 'Preview unavailable' }] } });
    const res = await client.callTool({
      name: 'preview_rule',
      arguments: { merchantNameCriteria: [{ operator: 'eq', value: 'X' }] },
    });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /Preview unavailable/);
  });
});
