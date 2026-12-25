import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const FAKE_TOKEN = 'fake-test-token';

describe('Monarch API write client', () => {
  let api;
  let originalFetch;
  let calls;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    calls = [];
    api = await import('../src/api.js');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /**
   * Install a mock fetch that records calls and replies with the queued
   * GraphQL data payloads (one per call, in order).
   */
  function mockFetch(...dataPayloads) {
    let i = 0;
    globalThis.fetch = (url, opts) => {
      calls.push({ url, opts, body: JSON.parse(opts.body) });
      const data = dataPayloads[Math.min(i, dataPayloads.length - 1)];
      i++;
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ data }),
      });
    };
  }

  function lastCall() {
    return calls[calls.length - 1];
  }

  describe('request plumbing', () => {
    it('sends auth token, content type, and client platform headers', async () => {
      mockFetch({
        updateTransaction: { transaction: { id: 't1' }, errors: null },
      });

      await api.updateTransaction(FAKE_TOKEN, { id: 't1', notes: 'x' });

      const { url, opts } = lastCall();
      assert.equal(url, api.API_URL);
      assert.equal(opts.method, 'POST');
      assert.equal(opts.headers['Authorization'], `Token ${FAKE_TOKEN}`);
      assert.equal(opts.headers['Content-Type'], 'application/json');
      assert.equal(opts.headers['Client-Platform'], 'web');
    });

    it('throws on HTTP error without echoing the token', async () => {
      globalThis.fetch = () => Promise.resolve({
        ok: false,
        status: 401,
        text: () => Promise.resolve('Unauthorized'),
      });

      await assert.rejects(
        () => api.updateTransaction(FAKE_TOKEN, { id: 't1', notes: 'x' }),
        (err) => {
          assert.match(err.message, /HTTP 401/);
          assert.ok(!err.message.includes(FAKE_TOKEN), 'must not echo token');
          return true;
        }
      );
    });

    it('sends Cookie, x-csrftoken, Origin, Referer, and client headers for cookie auth', async () => {
      mockFetch({
        updateTransaction: { transaction: { id: 't1' }, errors: null },
      });

      const cookieAuth = {
        authType: 'cookie',
        cookie: 'sessionid=secret-sess; csrftoken=csrf-tok',
        csrfToken: 'csrf-tok',
        deviceUuid: 'dev-99',
        clientVersion: '2.0.0',
      };
      await api.updateTransaction(cookieAuth, { id: 't1', notes: 'x' });

      const { opts } = lastCall();
      assert.equal(opts.headers['Cookie'], cookieAuth.cookie);
      assert.equal(opts.headers['x-csrftoken'], 'csrf-tok');
      assert.equal(opts.headers['Origin'], 'https://app.monarch.com');
      assert.equal(opts.headers['Referer'], 'https://app.monarch.com/');
      assert.equal(opts.headers['device-uuid'], 'dev-99');
      assert.equal(opts.headers['monarch-client-version'], '2.0.0');
      assert.equal(opts.headers['Authorization'], undefined);
    });

    it('throws on HTTP error without echoing cookie/CSRF secrets', async () => {
      globalThis.fetch = () => Promise.resolve({
        ok: false,
        status: 401,
        text: () => Promise.resolve('Unauthorized'),
      });

      const cookieAuth = {
        authType: 'cookie',
        cookie: 'sessionid=secret-sess; csrftoken=csrf-tok',
        csrfToken: 'csrf-tok',
      };
      await assert.rejects(
        () => api.updateTransaction(cookieAuth, { id: 't1', notes: 'x' }),
        (err) => {
          assert.match(err.message, /HTTP 401/);
          assert.ok(!err.message.includes('secret-sess'), 'must not echo sessionid');
          assert.ok(!err.message.includes('csrf-tok'), 'must not echo csrfToken');
          return true;
        }
      );
    });

    it('throws on top-level GraphQL errors array', async () => {
      globalThis.fetch = () => Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          errors: [{ message: 'Variable $input got invalid value' }],
        }),
      });

      await assert.rejects(
        () => api.updateTransaction(FAKE_TOKEN, { id: 't1', notes: 'x' }),
        /Variable \$input got invalid value/
      );
    });

    it('omits operationName when omitted, undefined, null, empty, whitespace, or non-string', async () => {
      mockFetch({ ok: true });

      await api.graphqlRequest(FAKE_TOKEN, '{ a }');
      assert.equal('operationName' in lastCall().body, false);
      assert.deepEqual(lastCall().body.variables, {});

      await api.graphqlRequest(FAKE_TOKEN, '{ a }', { x: 1 }, undefined);
      assert.equal('operationName' in lastCall().body, false);

      await api.graphqlRequest(FAKE_TOKEN, '{ a }', {}, null);
      assert.equal('operationName' in lastCall().body, false);

      await api.graphqlRequest(FAKE_TOKEN, '{ a }', {}, '');
      assert.equal('operationName' in lastCall().body, false);

      await api.graphqlRequest(FAKE_TOKEN, '{ a }', {}, '   ');
      assert.equal('operationName' in lastCall().body, false);

      await api.graphqlRequest(FAKE_TOKEN, '{ a }', {}, 123);
      assert.equal('operationName' in lastCall().body, false);
    });

    it('includes trimmed operationName when non-empty and defaults undefined or null variables to {}', async () => {
      mockFetch({ categories: [] });

      await api.graphqlRequest(FAKE_TOKEN, 'query MyQuery { categories { id } }', undefined, '  MyQuery  ');

      const { body } = lastCall();
      assert.equal(body.operationName, 'MyQuery');
      assert.deepEqual(body.variables, {});

      await api.graphqlRequest(FAKE_TOKEN, '{ categories { id } }', null);
      assert.deepEqual(lastCall().body.variables, {});
    });

    it('throws when GraphQL response omits the data field or returns JSON null', async () => {
      globalThis.fetch = () => Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ data: null }),
      });

      await assert.rejects(
        () => api.graphqlRequest(FAKE_TOKEN, '{ a }'),
        /Monarch GraphQL response missing data field/
      );

      globalThis.fetch = () => Promise.resolve({
        ok: true,
        json: () => Promise.resolve(null),
      });

      await assert.rejects(
        () => api.graphqlRequest(FAKE_TOKEN, '{ a }'),
        /Monarch GraphQL response missing data field/
      );
    });
  });

  describe('updateTransaction', () => {
    it('sends the Web_TransactionDrawerUpdateTransaction operation with input variables', async () => {
      mockFetch({
        updateTransaction: {
          transaction: { id: 't1', notes: 'hello', category: { id: 'c1', name: 'Software' } },
          errors: null,
        },
      });

      const input = { id: 't1', category: 'c1', name: 'New Name', notes: 'hello' };
      const txn = await api.updateTransaction(FAKE_TOKEN, input);

      const { body } = lastCall();
      assert.match(body.query, /mutation Web_TransactionDrawerUpdateTransaction\(\$input: UpdateTransactionMutationInput!\)/);
      assert.match(body.query, /updateTransaction\(input: \$input\)/);
      assert.deepEqual(body.variables, { input });
      assert.equal(txn.id, 't1');
      assert.equal(txn.notes, 'hello');
    });

    it('carries date through to the GraphQL input', async () => {
      mockFetch({
        updateTransaction: {
          transaction: { id: 't1', date: '2026-03-14' },
          errors: null,
        },
      });

      const input = { id: 't1', date: '2026-03-14' };
      const txn = await api.updateTransaction(FAKE_TOKEN, input);

      const { body } = lastCall();
      assert.deepEqual(body.variables, { input: { id: 't1', date: '2026-03-14' } });
      assert.equal(txn.date, '2026-03-14');
    });

    it('throws when the payload contains API-level errors', async () => {
      mockFetch({
        updateTransaction: {
          transaction: null,
          errors: [{ message: 'Category not found', code: 'not_found', fieldErrors: null }],
        },
      });

      await assert.rejects(
        () => api.updateTransaction(FAKE_TOKEN, { id: 't1', category: 'bogus' }),
        /updateTransaction failed: Category not found/
      );
    });

    it('surfaces fieldErrors when no message is present', async () => {
      mockFetch({
        updateTransaction: {
          transaction: null,
          errors: [{ message: null, code: null, fieldErrors: [{ field: 'category', messages: ['Invalid ID'] }] }],
        },
      });

      await assert.rejects(
        () => api.updateTransaction(FAKE_TOKEN, { id: 't1', category: 'bogus' }),
        /category/
      );
    });
  });

  describe('splitTransaction', () => {
    it('sends the Common_SplitTransactionMutation operation with transactionId and splitData', async () => {
      mockFetch({
        updateTransactionSplit: {
          transaction: {
            id: 't1',
            hasSplitTransactions: true,
            splitTransactions: [
              { id: 's1', amount: -10.00, notes: 'a', merchant: { id: 'm1', name: 'Item A' }, category: { id: 'c1', name: 'Software' } },
              { id: 's2', amount: -5.50, notes: 'b', merchant: { id: 'm2', name: 'Item B' }, category: { id: 'c2', name: 'Games' } },
            ],
          },
          errors: null,
        },
      });

      const splitData = [
        { merchantName: 'Item A', amount: -10.00, categoryId: 'c1', notes: 'a' },
        { merchantName: 'Item B', amount: -5.50, categoryId: 'c2', notes: 'b' },
      ];
      const txn = await api.splitTransaction(FAKE_TOKEN, 't1', splitData);

      const { body } = lastCall();
      assert.match(body.query, /mutation Common_SplitTransactionMutation\(\$input: UpdateTransactionSplitMutationInput!\)/);
      assert.match(body.query, /updateTransactionSplit\(input: \$input\)/);
      assert.deepEqual(body.variables, { input: { transactionId: 't1', splitData } });
      assert.equal(txn.hasSplitTransactions, true);
      assert.equal(txn.splitTransactions.length, 2);
    });

    it('sends an empty splitData array to clear splits', async () => {
      mockFetch({
        updateTransactionSplit: {
          transaction: { id: 't1', hasSplitTransactions: false, splitTransactions: [] },
          errors: null,
        },
      });

      const txn = await api.splitTransaction(FAKE_TOKEN, 't1', []);

      assert.deepEqual(lastCall().body.variables, { input: { transactionId: 't1', splitData: [] } });
      assert.equal(txn.hasSplitTransactions, false);
    });

    it('throws when the payload contains API-level errors', async () => {
      mockFetch({
        updateTransactionSplit: {
          transaction: null,
          errors: [{ message: 'Split amounts must sum to transaction amount', code: 'invalid', fieldErrors: null }],
        },
      });

      await assert.rejects(
        () => api.splitTransaction(FAKE_TOKEN, 't1', [{ merchantName: 'X', amount: -1, categoryId: 'c1' }]),
        /splitTransaction failed: Split amounts must sum/
      );
    });
  });

  describe('setTransactionTags', () => {
    it('sends the Web_SetTransactionTags operation with transactionId and tagIds', async () => {
      mockFetch({
        setTransactionTags: {
          transaction: { id: 't1', tags: [{ id: 'tag1', name: 'Apple', color: '#f00', order: 1 }] },
          errors: null,
        },
      });

      const txn = await api.setTransactionTags(FAKE_TOKEN, 't1', ['tag1']);

      const { body } = lastCall();
      assert.match(body.query, /mutation Web_SetTransactionTags\(\$input: SetTransactionTagsInput!\)/);
      assert.match(body.query, /setTransactionTags\(input: \$input\)/);
      assert.deepEqual(body.variables, { input: { transactionId: 't1', tagIds: ['tag1'] } });
      assert.equal(txn.tags[0].name, 'Apple');
    });

    it('throws when the payload contains API-level errors', async () => {
      mockFetch({
        setTransactionTags: {
          transaction: null,
          errors: [{ message: 'Tag not found', code: 'not_found', fieldErrors: null }],
        },
      });

      await assert.rejects(
        () => api.setTransactionTags(FAKE_TOKEN, 't1', ['bogus']),
        /setTransactionTags failed: Tag not found/
      );
    });
  });

  describe('createTag', () => {
    it('creates the tag then re-fetches tags to return the created one', async () => {
      mockFetch(
        { createTransactionTag: { __typename: 'CreateTransactionTagPayload' } },
        { householdTransactionTags: [
          { id: 'tag1', name: 'Existing', color: '#0f0', order: 1 },
          { id: 'tag2', name: 'NewTag', color: '#e07a5f', order: 2 },
        ] }
      );

      const tag = await api.createTag(FAKE_TOKEN, 'NewTag', '#e07a5f');

      assert.equal(calls.length, 2, 'create then fetch');
      assert.match(calls[0].body.query, /mutation Common_CreateTransactionTag\(\$input: CreateTransactionTagInput!\)/);
      assert.deepEqual(calls[0].body.variables, { input: { name: 'NewTag', color: '#e07a5f' } });
      assert.match(calls[1].body.query, /householdTransactionTags/);
      assert.deepEqual(tag, { id: 'tag2', name: 'NewTag', color: '#e07a5f', order: 2 });
    });
  });

  describe('getTransaction', () => {
    it('queries getTransaction by UUID id', async () => {
      mockFetch({
        getTransaction: { id: 't1', amount: -15.50, hasSplitTransactions: false },
      });

      const txn = await api.getTransaction(FAKE_TOKEN, 't1');

      const { body } = lastCall();
      assert.match(body.query, /query GetTransactionDrawer\(\$id: UUID!\)/);
      assert.match(body.query, /getTransaction\(id: \$id\)/);
      assert.deepEqual(body.variables, { id: 't1' });
      assert.equal(txn.amount, -15.50);
    });

    it('returns null when API returns null or missing getTransaction', async () => {
      mockFetch({ getTransaction: null });
      assert.equal(await api.getTransaction(FAKE_TOKEN, 't-missing'), null);

      mockFetch({});
      assert.equal(await api.getTransaction(FAKE_TOKEN, 't-missing'), null);
    });
  });

  describe('getTags', () => {
    it('queries householdTransactionTags and returns array', async () => {
      mockFetch({
        householdTransactionTags: [
          { id: 'tag-1', name: 'Travel', color: '#00aa88', order: 0 },
        ],
      });

      const tags = await api.getTags(FAKE_TOKEN);

      const { body } = lastCall();
      assert.match(body.query, /householdTransactionTags\s*\{\s*id name color order\s*\}/);
      assert.deepEqual(tags, [{ id: 'tag-1', name: 'Travel', color: '#00aa88', order: 0 }]);
    });

    it('returns empty array when householdTransactionTags is null or missing', async () => {
      mockFetch({ householdTransactionTags: null });
      assert.deepEqual(await api.getTags(FAKE_TOKEN), []);

      mockFetch({});
      assert.deepEqual(await api.getTags(FAKE_TOKEN), []);
    });
  });

  describe('getCategories', () => {
    it('queries categories with group metadata and returns array', async () => {
      mockFetch({
        categories: [
          { id: 'cat-1', name: 'Groceries', group: { id: 'grp-1', name: 'Food & Dining', type: 'expense' } },
        ],
      });

      const categories = await api.getCategories(FAKE_TOKEN);

      const { body } = lastCall();
      assert.match(body.query, /categories\s*\{[\s\S]*id name[\s\S]*group\s*\{\s*id name type\s*\}/);
      assert.deepEqual(categories, [
        { id: 'cat-1', name: 'Groceries', group: { id: 'grp-1', name: 'Food & Dining', type: 'expense' } },
      ]);
    });

    it('returns empty array when categories is null or missing', async () => {
      mockFetch({ categories: null });
      assert.deepEqual(await api.getCategories(FAKE_TOKEN), []);

      mockFetch({});
      assert.deepEqual(await api.getCategories(FAKE_TOKEN), []);
    });
  });

  describe('rules', () => {
    it('getRules queries transactionRules including accounts and extended action fields', async () => {
      mockFetch({
        transactionRules: [{ id: 'r1', order: 0, merchantNameCriteria: [{ operator: 'contains', value: 'Apple' }] }],
      });

      const rules = await api.getRules(FAKE_TOKEN);

      const query = lastCall().body.query;
      assert.match(query, /transactionRules/);
      assert.match(query, /accounts\s*\{\s*id displayName\s*\}/);
      for (const field of [
        'sendNotificationAction',
        'needsReviewByUserAction',
        'unassignNeedsReviewByUserAction',
        'linkGoalAction',
        'linkSavingsGoalAction',
        'actionSetOwnerIsJoint',
        'actionSetOwner',
        'actionSetBusinessEntity',
      ]) {
        assert.ok(query.includes(field), `getRules query should select ${field}`);
      }
      assert.equal(rules.length, 1);
      assert.equal(rules[0].id, 'r1');
    });

    it('getRules returns empty array when transactionRules is null or missing', async () => {
      mockFetch({ transactionRules: null });
      assert.deepEqual(await api.getRules(FAKE_TOKEN), []);

      mockFetch({});
      assert.deepEqual(await api.getRules(FAKE_TOKEN), []);
    });

    it('previewRule sends Common_PreviewTransactionRule with default offset 0 and limit 30', async () => {
      const previewPayload = {
        totalCount: 2,
        results: [
          {
            newName: null,
            newSplitTransactions: null,
            newHideFromReports: null,
            newCategory: null,
            newTags: null,
            transaction: {
              id: 't1',
              date: '2026-01-15',
              amount: -12.5,
              merchant: { id: 'm1', name: 'Coffee Shop' },
              category: { id: 'c1', name: 'Coffee Shops', icon: '☕' },
            },
          },
        ],
      };
      mockFetch({ transactionRulePreview: previewPayload });

      const rule = { merchantNameCriteria: [{ operator: 'contains', value: 'Coffee' }] };
      const res = await api.previewRule(FAKE_TOKEN, rule);

      const { body } = lastCall();
      assert.match(
        body.query,
        /query Common_PreviewTransactionRule\(\$rule: TransactionRulePreviewInput!, \$offset: Int, \$limit: Int\)/
      );
      assert.match(body.query, /transactionRulePreview\(input: \$rule\)/);
      assert.match(body.query, /results\(offset: \$offset, limit: \$limit\)/);
      assert.deepEqual(body.variables, { rule, offset: 0, limit: 30 });
      assert.deepEqual(res, previewPayload);
    });

    it('previewRule handles null options, null offset/limit, and forwards custom offset and limit', async () => {
      mockFetch({ transactionRulePreview: { totalCount: 0, results: [] } });

      const rule = { merchantNameCriteria: [{ operator: 'eq', value: 'Acme' }] };
      await api.previewRule(FAKE_TOKEN, rule, null);
      assert.deepEqual(lastCall().body.variables, { rule, offset: 0, limit: 30 });

      await api.previewRule(FAKE_TOKEN, rule, { offset: null, limit: null });
      assert.deepEqual(lastCall().body.variables, { rule, offset: 0, limit: 30 });

      await api.previewRule(FAKE_TOKEN, rule, { offset: 30, limit: 10 });
      assert.deepEqual(lastCall().body.variables, { rule, offset: 30, limit: 10 });
    });

    it('previewRule falls back to empty result when transactionRulePreview is null or missing', async () => {
      mockFetch({ transactionRulePreview: null });
      assert.deepEqual(
        await api.previewRule(FAKE_TOKEN, { merchantNameCriteria: [{ operator: 'eq', value: 'X' }] }),
        { totalCount: 0, results: [] }
      );

      mockFetch({});
      assert.deepEqual(
        await api.previewRule(FAKE_TOKEN, { merchantNameCriteria: [{ operator: 'eq', value: 'X' }] }),
        { totalCount: 0, results: [] }
      );
    });

    it('createRule sends Common_CreateTransactionRuleMutationV2 with input', async () => {
      mockFetch({ createTransactionRuleV2: { errors: null } });

      const input = {
        merchantNameCriteria: [{ operator: 'contains', value: 'Apple' }],
        setCategoryAction: 'cat-1',
        applyToExistingTransactions: false,
      };
      const result = await api.createRule(FAKE_TOKEN, input);

      const { body } = lastCall();
      assert.match(body.query, /mutation Common_CreateTransactionRuleMutationV2\(\$input: CreateTransactionRuleInput!\)/);
      assert.match(body.query, /createTransactionRuleV2\(input: \$input\)/);
      assert.deepEqual(body.variables, { input });
      assert.deepEqual(result, { created: true });
    });

    it('createRule throws on payload errors', async () => {
      mockFetch({
        createTransactionRuleV2: {
          errors: [{ message: 'Invalid criteria', code: 'invalid', fieldErrors: null }],
        },
      });

      await assert.rejects(
        () => api.createRule(FAKE_TOKEN, {}),
        /createRule failed: Invalid criteria/
      );
    });

    it('updateRule sends Common_UpdateTransactionRuleMutationV2 with id in input', async () => {
      mockFetch({ updateTransactionRuleV2: { errors: null } });

      const input = { id: 'r1', setCategoryAction: 'cat-2' };
      const result = await api.updateRule(FAKE_TOKEN, input);

      const { body } = lastCall();
      assert.match(body.query, /mutation Common_UpdateTransactionRuleMutationV2\(\$input: UpdateTransactionRuleInput!\)/);
      assert.deepEqual(body.variables, { input });
      assert.deepEqual(result, { updated: true });
    });

    it('deleteRule sends Common_DeleteTransactionRule with the rule id', async () => {
      mockFetch({ deleteTransactionRule: { deleted: true, errors: null } });

      const result = await api.deleteRule(FAKE_TOKEN, 'r1');

      const { body } = lastCall();
      assert.match(body.query, /mutation Common_DeleteTransactionRule\(\$id: ID!\)/);
      assert.match(body.query, /deleteTransactionRule\(id: \$id\)/);
      assert.deepEqual(body.variables, { id: 'r1' });
      assert.deepEqual(result, { deleted: true, apiDeletedField: true });
    });

    // Regression: the live API returns deleted:false (or null) even for
    // SUCCESSFUL deletes (verified 2026-07-15, 50/50 deletions). Success is
    // the absence of payload errors, never the `deleted` field.
    it('deleteRule reports success despite the API\'s unreliable deleted:false', async () => {
      mockFetch({ deleteTransactionRule: { deleted: false, errors: null } });

      const result = await api.deleteRule(FAKE_TOKEN, 'r1');

      assert.deepEqual(result, { deleted: true, apiDeletedField: false });
    });

    it('deleteRule reports success when the deleted field is null', async () => {
      mockFetch({ deleteTransactionRule: { deleted: null, errors: null } });

      const result = await api.deleteRule(FAKE_TOKEN, 'r1');

      assert.deepEqual(result, { deleted: true, apiDeletedField: null });
    });

    it('deleteRule throws on payload errors and never reports deleted:true', async () => {
      mockFetch({
        deleteTransactionRule: {
          deleted: false,
          errors: [{ message: 'Rule not found', code: 'not_found', fieldErrors: null }],
        },
      });

      await assert.rejects(
        () => api.deleteRule(FAKE_TOKEN, 'r-bogus'),
        /deleteRule failed: Rule not found/
      );
    });
  });
});
