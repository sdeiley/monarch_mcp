import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEST_DATA_DIR = path.join(__dirname, 'fixtures', 'refresh-test');

describe('refreshDb', () => {
  beforeEach(() => {
    fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  });

  it('calls fetchTransactions then importTransactions and returns success', async () => {
    // We test the full pipeline by mocking fetch at the network level
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => Promise.resolve({
      ok: true,
      json: () => Promise.resolve({
        data: {
          allTransactions: {
            totalCount: 1,
            results: [{
              id: 'txn-refresh-1', amount: -10, date: '2026-01-15',
              originalDate: null, plaidName: 'TEST', notes: null,
              pending: false, hideFromReports: false, needsReview: false,
              isRecurring: false, isSplitTransaction: false, hasSplitTransactions: false,
              originalTransaction: null,
              merchant: { id: 'm1', name: 'Test' },
              category: { id: 'c1', name: 'Shopping', group: { id: 'g1', name: 'Shopping', type: 'expense' } },
              account: { id: 'a1', displayName: 'Checking' },
              tags: [],
            }],
          },
        },
      }),
    });

    try {
      const { refreshDb } = await import('../src/refresh.js');
      const result = await refreshDb('test-token', { dataDir: TEST_DATA_DIR, mode: 'recent' });
      assert.equal(result.success, true);
      assert.ok(result.message);
      assert.ok(fs.existsSync(path.join(TEST_DATA_DIR, 'monarch.db')));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('returns structured result with imported count', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => Promise.resolve({
      ok: true,
      json: () => Promise.resolve({
        data: {
          allTransactions: {
            totalCount: 2,
            results: [
              {
                id: 'txn-1', amount: -10, date: '2026-01-15',
                originalDate: null, plaidName: 'A', notes: null,
                pending: false, hideFromReports: false, needsReview: false,
                isRecurring: false, isSplitTransaction: false, hasSplitTransactions: false,
                originalTransaction: null,
                merchant: { id: 'm1', name: 'A' },
                category: { id: 'c1', name: 'X', group: { id: 'g1', name: 'X', type: 'expense' } },
                account: { id: 'a1', displayName: 'Chk' },
                tags: [],
              },
              {
                id: 'txn-2', amount: -20, date: '2026-01-16',
                originalDate: null, plaidName: 'B', notes: null,
                pending: false, hideFromReports: false, needsReview: false,
                isRecurring: false, isSplitTransaction: false, hasSplitTransactions: false,
                originalTransaction: null,
                merchant: { id: 'm2', name: 'B' },
                category: { id: 'c2', name: 'Y', group: { id: 'g1', name: 'Y', type: 'expense' } },
                account: { id: 'a1', displayName: 'Chk' },
                tags: [],
              },
            ],
          },
        },
      }),
    });

    try {
      const { refreshDb } = await import('../src/refresh.js');
      const result = await refreshDb('test-token', { dataDir: TEST_DATA_DIR, mode: 'full' });
      assert.equal(result.imported, 2);
      assert.equal(result.message, 'Full database rebuilt with 2 transactions');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('passes mode through correctly', async () => {
    let capturedBody;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          data: { allTransactions: { totalCount: 0, results: [] } },
        }),
      });
    };

    try {
      const { refreshDb } = await import('../src/refresh.js');
      const result = await refreshDb('test-token', { dataDir: TEST_DATA_DIR, mode: 'full' });
      assert.deepEqual(capturedBody.variables.filters, {});
      assert.equal(result.message, 'Full database rebuilt with 0 transactions');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('preserves default recent message when neither since nor months is set', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => Promise.resolve({
      ok: true,
      json: () => Promise.resolve({
        data: {
          allTransactions: {
            totalCount: 1,
            results: [{
              id: 'txn-recent-1', amount: -12, date: '2026-02-01',
              originalDate: null, plaidName: 'RECENT', notes: null,
              pending: false, hideFromReports: false, needsReview: false,
              isRecurring: false, isSplitTransaction: false, hasSplitTransactions: false,
              originalTransaction: null,
              merchant: { id: 'm1', name: 'Shop' },
              category: { id: 'c1', name: 'Shopping', group: { id: 'g1', name: 'Shopping', type: 'expense' } },
              account: { id: 'a1', displayName: 'Checking' },
              tags: [],
            }],
          },
        },
      }),
    });

    try {
      const { refreshDb } = await import('../src/refresh.js');
      const result = await refreshDb('test-token', { dataDir: TEST_DATA_DIR, mode: 'recent' });
      assert.equal(result.message, 'Database updated with 1 recent transactions');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('supports since with partial upsert preserving existing fixture rows', async () => {
    const fixtureDb = path.join(__dirname, 'fixtures', 'monarch.db');
    const tempDb = path.join(TEST_DATA_DIR, 'monarch.db');
    fs.copyFileSync(fixtureDb, tempDb);

    let capturedBody;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          data: {
            allTransactions: {
              totalCount: 1,
              results: [{
                id: 'txn-since-1', amount: -25, date: '2026-02-05',
                originalDate: null, plaidName: 'NEW', notes: null,
                pending: false, hideFromReports: false, needsReview: false,
                isRecurring: false, isSplitTransaction: false, hasSplitTransactions: false,
                originalTransaction: null,
                merchant: { id: 'm9', name: 'Bakery' },
                category: { id: 'c9', name: 'Dining', group: { id: 'g9', name: 'Food', type: 'expense' } },
                account: { id: 'a9', displayName: 'Checking' },
                tags: [],
              }],
            },
          },
        }),
      });
    };

    try {
      const { refreshDb } = await import('../src/refresh.js');
      const { queryDb, getSchema } = await import('../src/db.js');
      const result = await refreshDb('test-token', { dataDir: TEST_DATA_DIR, since: '2026-02-01' });

      assert.deepEqual(capturedBody.variables.filters, { startDate: '2026-02-01' });
      assert.equal(result.imported, 1);
      assert.equal(result.message, 'Database updated with 1 transactions since 2026-02-01');

      const countRows = queryDb('SELECT COUNT(*) AS n FROM transactions', tempDb);
      assert.equal(countRows[0].n, 6, '5 fixture rows preserved + 1 new row upserted');

      const meta = Object.fromEntries(getSchema(tempDb).metadata.map(m => [m.key, m.value]));
      assert.equal(meta.last_refresh_mode, 'partial');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('supports months with plural and singular units and computed startDate filter', async () => {
    const capturedBodies = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, opts) => {
      capturedBodies.push(JSON.parse(opts.body));
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          data: {
            allTransactions: {
              totalCount: 1,
              results: [{
                id: 'txn-months-1', amount: -10, date: '2026-01-20',
                originalDate: null, plaidName: 'M', notes: null,
                pending: false, hideFromReports: false, needsReview: false,
                isRecurring: false, isSplitTransaction: false, hasSplitTransactions: false,
                originalTransaction: null,
                merchant: { id: 'm1', name: 'Shop' },
                category: { id: 'c1', name: 'Shopping', group: { id: 'g1', name: 'Shopping', type: 'expense' } },
                account: { id: 'a1', displayName: 'Checking' },
                tags: [],
              }],
            },
          },
        }),
      });
    };

    try {
      const { refreshDb } = await import('../src/refresh.js');

      const before6 = new Date();
      before6.setMonth(before6.getMonth() - 6);
      const before6Str = before6.toISOString().split('T')[0];

      const res6 = await refreshDb('test-token', { dataDir: TEST_DATA_DIR, months: 6 });

      const after6 = new Date();
      after6.setMonth(after6.getMonth() - 6);
      const after6Str = after6.toISOString().split('T')[0];

      const startDate6 = capturedBodies[0].variables.filters.startDate;
      assert.match(startDate6, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(startDate6 >= before6Str && startDate6 <= after6Str);
      assert.equal(res6.message, 'Database updated with 1 transactions from the last 6 months');

      const res1 = await refreshDb('test-token', { dataDir: TEST_DATA_DIR, months: 1 });
      assert.equal(res1.message, 'Database updated with 1 transactions from the last 1 month');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
