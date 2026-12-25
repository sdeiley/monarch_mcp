import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DB = path.join(__dirname, 'fixtures', 'monarch.db');

describe('db module', () => {
  let db;

  before(async () => {
    db = await import('../src/db.js');
  });

  describe('queryDb', () => {
    it('returns array of row objects for a SELECT', () => {
      const rows = db.queryDb('SELECT * FROM transactions', FIXTURE_DB);
      assert.ok(Array.isArray(rows));
      assert.equal(rows.length, 5);
    });

    it('filters correctly with WHERE clause', () => {
      const rows = db.queryDb(
        "SELECT * FROM transactions WHERE category_type = 'expense'",
        FIXTURE_DB
      );
      assert.equal(rows.length, 3);
      for (const row of rows) {
        assert.equal(row.category_type, 'expense');
      }
    });

    it('supports WITH (CTE) queries', () => {
      const rows = db.queryDb(
        `WITH summary AS (
           SELECT category_type, COUNT(*) AS n FROM transactions GROUP BY category_type
         )
         SELECT * FROM summary ORDER BY n DESC`,
        FIXTURE_DB
      );
      assert.ok(rows.length > 0);
      assert.ok('category_type' in rows[0]);
      assert.ok('n' in rows[0]);
    });

    it('rejects INSERT statements', () => {
      assert.throws(
        () => db.queryDb("INSERT INTO transactions (id) VALUES ('evil')", FIXTURE_DB),
        /Only SELECT/
      );
    });

    it('rejects DELETE statements', () => {
      assert.throws(
        () => db.queryDb('DELETE FROM transactions', FIXTURE_DB),
        /Only SELECT/
      );
    });

    it('throws when DB file not found', () => {
      assert.throws(
        () => db.queryDb('SELECT 1', '/nonexistent/path/monarch.db'),
        /Database not found/
      );
    });

    it('blocks mutating PRAGMA statements at the SQLite read-only layer', () => {
      assert.throws(
        () => db.queryDb('PRAGMA user_version = 99', FIXTURE_DB),
        /readonly/i
      );
    });
  });

  describe('getSchema', () => {
    it('returns schema string containing TABLE: transactions', () => {
      const result = db.getSchema(FIXTURE_DB);
      assert.ok(result.schema.includes('TABLE: transactions'));
      assert.ok(result.schema.includes('amount'));
      assert.ok(result.schema.includes('category_name'));
    });

    it('returns metadata array with expected keys', () => {
      const result = db.getSchema(FIXTURE_DB);
      assert.ok(Array.isArray(result.metadata));
      const keys = result.metadata.map(m => m.key);
      assert.ok(keys.includes('fetchedAt'));
      assert.ok(keys.includes('total_count'));
      assert.ok(keys.includes('imported_at'));
    });
  });

  describe('getStats', () => {
    it('returns all 7 summary sections with deterministic fixture values', () => {
      const stats = db.getStats(FIXTURE_DB);

      assert.deepEqual(Object.keys(stats).sort(), [
        'accounts',
        'byCategoryType',
        'byYear',
        'dateRange',
        'topCategories',
        'topMerchants',
        'total',
      ]);

      assert.equal(stats.total.length, 1);
      assert.equal(stats.total[0].n, 5);

      assert.equal(stats.dateRange.length, 1);
      assert.equal(stats.dateRange[0].range, '2026-01-15 to 2026-01-18');

      assert.equal(stats.byCategoryType.length, 3);
      const byType = Object.fromEntries(
        stats.byCategoryType.map(r => [r.category_type, { ...r }])
      );
      assert.equal(byType.expense.n, 3);
      assert.equal(byType.expense.total, -80.99);
      assert.equal(byType.income.n, 1);
      assert.equal(byType.income.total, 2500);
      assert.equal(byType.transfer.n, 1);
      assert.equal(byType.transfer.total, -500);

      assert.equal(stats.topCategories.length, 5);
      assert.ok(stats.topCategories.some(r => r.category_name === 'Groceries'));

      assert.equal(stats.topMerchants.length, 4);
      assert.equal(stats.topMerchants[0].merchant_name, 'Whole Foods');
      assert.equal(stats.topMerchants[0].n, 2);
      assert.equal(stats.topMerchants[0].total, -65);

      assert.equal(stats.byYear.length, 1);
      assert.equal(stats.byYear[0].year, '2026');
      assert.equal(stats.byYear[0].n, 5);
      assert.equal(stats.byYear[0].spending, -580.99);

      assert.equal(stats.accounts.length, 3);
      assert.equal(stats.accounts[0].account_name, 'Checking (...1234)');
      assert.equal(stats.accounts[0].n, 3);
    });

    it('throws when DB file not found', () => {
      assert.throws(
        () => db.getStats('/nonexistent/path/monarch.db'),
        /Database not found/
      );
    });
  });
});
