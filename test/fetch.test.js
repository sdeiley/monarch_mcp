import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

describe('fetchTransactions', () => {
  let fetchTransactions, BATCH_SIZE;
  let originalFetch;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    const mod = await import('../src/fetch.js');
    fetchTransactions = mod.fetchTransactions;
    BATCH_SIZE = mod.BATCH_SIZE;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function mockFetchResponse(totalCount, results) {
    return () => Promise.resolve({
      ok: true,
      json: () => Promise.resolve({
        data: { allTransactions: { totalCount, results } },
      }),
    });
  }

  it('calls API with startDate filter in recent mode', async () => {
    let capturedBody;
    globalThis.fetch = (url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          data: { allTransactions: { totalCount: 1, results: [{ id: 'txn-1' }] } },
        }),
      });
    };

    const result = await fetchTransactions({ token: 'test-token', mode: 'recent' });
    assert.ok(capturedBody.variables.filters.startDate, 'should have startDate filter');
    assert.equal(result.transactions.length, 1);
    assert.equal(result.mode, 'partial');
  });

  it('calls API without startDate filter in full mode', async () => {
    let capturedBody;
    globalThis.fetch = (url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          data: { allTransactions: { totalCount: 1, results: [{ id: 'txn-1' }] } },
        }),
      });
    };

    const result = await fetchTransactions({ token: 'test-token', mode: 'full' });
    assert.deepEqual(capturedBody.variables.filters, {}, 'should have empty filters');
    assert.equal(result.mode, 'full');
  });

  it('defaults null mode and null months to 3-month recent lookback', async () => {
    let capturedBody;
    globalThis.fetch = (url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          data: { allTransactions: { totalCount: 0, results: [] } },
        }),
      });
    };

    const before3 = new Date();
    before3.setMonth(before3.getMonth() - 3);
    const before3Str = before3.toISOString().split('T')[0];

    const result = await fetchTransactions({ token: 'test-token', mode: null, months: null });

    const after3 = new Date();
    after3.setMonth(after3.getMonth() - 3);
    const after3Str = after3.toISOString().split('T')[0];

    const todayStr = new Date().toISOString().split('T')[0];
    assert.notEqual(capturedBody.variables.filters.startDate, todayStr);
    assert.ok(
      capturedBody.variables.filters.startDate >= before3Str &&
      capturedBody.variables.filters.startDate <= after3Str
    );
    assert.equal(result.mode, 'partial');
  });

  it('paginates when totalCount exceeds batch size', async () => {
    let callCount = 0;
    globalThis.fetch = () => {
      callCount++;
      const isFirst = callCount === 1;
      const results = isFirst
        ? Array.from({ length: BATCH_SIZE }, (_, i) => ({ id: `txn-${i}` }))
        : [{ id: `txn-${BATCH_SIZE}` }];
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          data: { allTransactions: { totalCount: BATCH_SIZE + 1, results } },
        }),
      });
    };

    const result = await fetchTransactions({ token: 'test-token', mode: 'full' });
    assert.equal(callCount, 2, 'should make 2 API calls');
    assert.equal(result.transactions.length, BATCH_SIZE + 1);
  });

  it('sends Cookie, x-csrftoken, Origin, Referer, and client headers for cookie auth', async () => {
    let capturedHeaders;
    globalThis.fetch = (url, opts) => {
      capturedHeaders = opts.headers;
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          data: { allTransactions: { totalCount: 1, results: [{ id: 'txn-1' }] } },
        }),
      });
    };

    const cookieAuth = {
      authType: 'cookie',
      cookie: 'sessionid=secret; csrftoken=csrf-1',
      csrfToken: 'csrf-1',
      deviceUuid: 'dev-1',
      clientVersion: '2.0.0',
    };
    const result = await fetchTransactions({ token: cookieAuth, mode: 'recent' });
    assert.equal(result.transactions.length, 1);
    assert.equal(capturedHeaders['Cookie'], cookieAuth.cookie);
    assert.equal(capturedHeaders['x-csrftoken'], 'csrf-1');
    assert.equal(capturedHeaders['Origin'], 'https://app.monarch.com');
    assert.equal(capturedHeaders['Referer'], 'https://app.monarch.com/');
    assert.equal(capturedHeaders['device-uuid'], 'dev-1');
    assert.equal(capturedHeaders['monarch-client-version'], '2.0.0');
    assert.equal(capturedHeaders['Authorization'], undefined);
  });

  it('throws on HTTP error', async () => {
    globalThis.fetch = () => Promise.resolve({
      ok: false,
      status: 401,
      text: () => Promise.resolve('Unauthorized'),
    });

    await assert.rejects(
      () => fetchTransactions({ token: 'bad-token', mode: 'recent' }),
      /HTTP 401/
    );
  });

  it('uses MONARCH_API_URL override and Bearer header for proxy auth', async () => {
    const prevUrl = process.env.MONARCH_API_URL;
    process.env.MONARCH_API_URL = 'https://proxy.example.run.app/graphql';
    let capturedUrl;
    let capturedHeaders;
    globalThis.fetch = (url, opts) => {
      capturedUrl = url;
      capturedHeaders = opts.headers;
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          data: { allTransactions: { totalCount: 1, results: [{ id: 'txn-proxy' }] } },
        }),
      });
    };

    try {
      const result = await fetchTransactions({
        token: { authType: 'proxy', proxyToken: 'proxy-secret-123' },
        mode: 'recent',
      });
      assert.equal(capturedUrl, 'https://proxy.example.run.app/graphql');
      assert.equal(capturedHeaders['Authorization'], 'Bearer proxy-secret-123');
      assert.equal(capturedHeaders['Cookie'], undefined);
      assert.equal(result.transactions[0].id, 'txn-proxy');
    } finally {
      if (prevUrl === undefined) delete process.env.MONARCH_API_URL;
      else process.env.MONARCH_API_URL = prevUrl;
    }
  });
});
