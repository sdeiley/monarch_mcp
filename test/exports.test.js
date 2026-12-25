import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const FIXTURE_DB = path.join(__dirname, 'fixtures', 'monarch.db');
const SKILL_PATH = path.join(ROOT, '.agents', 'skills', 'monarch-cli', 'SKILL.md');

const EXPECTED_EXPORTS = {
  '.': ['SERVER_NAME', 'SERVER_VERSION', 'createServer'],
  './config': ['defaultDataDir', 'resolveDataDir', 'resolveDbPath'],
  './db': ['getSchema', 'getStats', 'queryDb'],
  './token': [
    'buildAuthHeaders',
    'defaultTokenPath',
    'extractCsrfFromCookie',
    'loadToken',
    'tokenStatus',
  ],
  './api': [
    'API_URL',
    'createRule',
    'createTag',
    'deleteRule',
    'getBudgetData',
    'getBudgetSettings',
    'getCategories',
    'getRecurringItems',
    'getRecurringStreams',
    'getRecurringStreamsOverview',
    'getRules',
    'getTags',
    'getTransaction',
    'graphqlRequest',
    'markStreamAsNotRecurring',
    'previewRule',
    'reviewRecurringStream',
    'setTransactionTags',
    'splitTransaction',
    'updateBudgetItem',
    'updateFlexBudgetItem',
    'updateRule',
    'updateTransaction',
  ],
  './refresh': ['refreshDb'],
  './operations': [
    'RULE_ACTION_KEYS',
    'RULE_CRITERIA_KEYS',
    'confirmTransactionWrite',
    'createRuleOp',
    'createTagOp',
    'deleteRuleOp',
    'executeGraphqlOp',
    'getBudgetOp',
    'getCategoriesOp',
    'getRecurringOp',
    'getSchemaOp',
    'getStatsOp',
    'getTagsOp',
    'getTransactionOp',
    'listAccountsOp',
    'listCategoriesOp',
    'listRulesOp',
    'listTagsOp',
    'markStreamNotRecurringOp',
    'pickRuleInput',
    'previewRuleOp',
    'queryTransactionsOp',
    'refreshTransactionsOp',
    'reviewRecurringStreamOp',
    'ruleToWriteInput',
    'setBudgetAmountOp',
    'setTransactionTagsOp',
    'shapeBudget',
    'shapeRecurringItems',
    'shapeRecurringStreams',
    'splitTransactionOp',
    'toMonthStart',
    'updateRuleOp',
    'updateTransactionOp',
  ],
};

function collectFiles(dir, extFilter) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(full, extFilter));
    } else if (!extFilter || extFilter(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

describe('package metadata and lockfile sync', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));

  it('declares v0.10.0, exact exports map, and published files list', () => {
    assert.equal(pkg.name, 'monarch-mcp');
    assert.equal(pkg.version, '0.10.0');
    assert.deepEqual(
      Object.keys(pkg.exports ?? {}).sort(),
      Object.keys(EXPECTED_EXPORTS).sort()
    );
    assert.deepEqual(pkg.files, ['src/', '.agents/skills/']);
  });

  it('every target in package.json exports exists on disk', () => {
    assert.ok(pkg.exports && typeof pkg.exports === 'object');
    for (const [subpath, target] of Object.entries(pkg.exports)) {
      const resolved = path.join(ROOT, target);
      assert.ok(fs.existsSync(resolved), `export "${subpath}" target missing: ${target}`);
    }
  });

  it('keeps package-lock.json and SERVER_VERSION synced with package.json version', async () => {
    assert.equal(lock.version, pkg.version);
    assert.equal(lock.packages[''].version, pkg.version);

    const rootMod = await import('monarch-mcp');
    assert.equal(rootMod.SERVER_VERSION, pkg.version);
  });
});

describe('ESM package self-reference exports', () => {
  it('resolves all 7 exported subpaths with exact named exports and functional smoke checks', async () => {
    const rootMod = await import('monarch-mcp');
    assert.deepEqual(Object.keys(rootMod).sort(), EXPECTED_EXPORTS['.']);
    assert.equal(typeof rootMod.createServer, 'function');

    const configMod = await import('monarch-mcp/config');
    assert.deepEqual(Object.keys(configMod).sort(), EXPECTED_EXPORTS['./config']);
    assert.ok(configMod.resolveDbPath('/tmp/monarch-test').endsWith('/tmp/monarch-test/monarch.db'));

    const dbMod = await import('monarch-mcp/db');
    assert.deepEqual(Object.keys(dbMod).sort(), EXPECTED_EXPORTS['./db']);
    const countRows = dbMod.queryDb('SELECT COUNT(*) AS n FROM transactions', FIXTURE_DB);
    assert.equal(countRows[0].n, 5);
    const stats = dbMod.getStats(FIXTURE_DB);
    assert.deepEqual(Object.keys(stats).sort(), [
      'accounts',
      'byCategoryType',
      'byYear',
      'dateRange',
      'topCategories',
      'topMerchants',
      'total',
    ]);

    const tokenMod = await import('monarch-mcp/token');
    assert.deepEqual(Object.keys(tokenMod).sort(), EXPECTED_EXPORTS['./token']);
    assert.equal(tokenMod.extractCsrfFromCookie('sid=1; csrftoken=abc123'), 'abc123');

    const apiMod = await import('monarch-mcp/api');
    assert.deepEqual(Object.keys(apiMod).sort(), EXPECTED_EXPORTS['./api']);
    assert.equal(typeof apiMod.API_URL, 'string');
    for (const key of EXPECTED_EXPORTS['./api']) {
      if (key !== 'API_URL') {
        assert.equal(typeof apiMod[key], 'function', `api.${key} should be a function`);
      }
    }

    const refreshMod = await import('monarch-mcp/refresh');
    assert.deepEqual(Object.keys(refreshMod).sort(), EXPECTED_EXPORTS['./refresh']);
    assert.equal(typeof refreshMod.refreshDb, 'function');

    const opsMod = await import('monarch-mcp/operations');
    assert.deepEqual(Object.keys(opsMod).sort(), EXPECTED_EXPORTS['./operations']);
    assert.ok(Array.isArray(opsMod.RULE_CRITERIA_KEYS));
    assert.ok(Array.isArray(opsMod.RULE_ACTION_KEYS));
    for (const key of EXPECTED_EXPORTS['./operations']) {
      if (key !== 'RULE_CRITERIA_KEYS' && key !== 'RULE_ACTION_KEYS') {
        assert.equal(typeof opsMod[key], 'function', `operations.${key} should be a function`);
      }
    }
  });
});

describe('CJS require(esm) package self-reference exports (Node 22)', () => {
  it('loads all 7 subpaths synchronously with exact ESM key parity and functional smoke check', () => {
    const req = createRequire(import.meta.url);

    for (const [subpath, expectedKeys] of Object.entries(EXPECTED_EXPORTS)) {
      const specifier = subpath === '.' ? 'monarch-mcp' : `monarch-mcp/${subpath.slice(2)}`;
      const mod = req(specifier);
      assert.deepEqual(
        Object.keys(mod).sort(),
        expectedKeys,
        `CJS keys mismatch for ${specifier}`
      );
    }

    const dbMod = req('monarch-mcp/db');
    const rows = dbMod.queryDb('SELECT COUNT(*) AS n FROM transactions', FIXTURE_DB);
    assert.equal(rows[0].n, 5);
  });
});

describe('unexported internal paths are blocked', () => {
  it('rejects internal subpaths in ESM with ERR_PACKAGE_PATH_NOT_EXPORTED', async () => {
    for (const specifier of [
      'monarch-mcp/src/mirror.js',
      'monarch-mcp/src/import.js',
      'monarch-mcp/src/fetch.js',
      'monarch-mcp/src/bin/cli.js',
      'monarch-mcp/mirror',
    ]) {
      await assert.rejects(
        () => import(specifier),
        { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' },
        `ESM import should reject ${specifier}`
      );
    }
  });

  it('rejects internal subpaths in CJS with ERR_PACKAGE_PATH_NOT_EXPORTED', () => {
    const req = createRequire(import.meta.url);
    for (const specifier of [
      'monarch-mcp/src/mirror.js',
      'monarch-mcp/src/import.js',
      'monarch-mcp/src/fetch.js',
    ]) {
      assert.throws(
        () => req(specifier),
        { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' },
        `CJS require should reject ${specifier}`
      );
    }
  });
});

describe('.agents/skills/monarch-cli/SKILL.md and public-repo hygiene', () => {
  it('exists with strict open Agent Skills frontmatter and stays concise', () => {
    assert.ok(fs.existsSync(SKILL_PATH), 'SKILL.md must exist');
    const content = fs.readFileSync(SKILL_PATH, 'utf8');

    const fmMatch = /^---\n([\s\S]*?)\n---\n/.exec(content);
    assert.ok(fmMatch, 'SKILL.md must begin with YAML frontmatter');

    const frontmatter = {};
    for (const line of fmMatch[1].split('\n')) {
      if (!line.trim()) continue;
      const idx = line.indexOf(':');
      assert.ok(idx > 0, `invalid frontmatter line: ${line}`);
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      frontmatter[key] = val;
    }

    assert.deepEqual(Object.keys(frontmatter).sort(), ['description', 'name']);
    assert.equal(frontmatter.name, 'monarch-cli');
    assert.ok(frontmatter.description.length > 10, 'description must be non-empty');

    const lines = content.trimEnd().split('\n');
    assert.ok(
      lines.length >= 80 && lines.length <= 120,
      `SKILL.md should stay concise (80..120 lines, got ${lines.length})`
    );
  });

  it('keeps the Raw GraphQL section terse and covers core CLI commands and env vars', () => {
    const content = fs.readFileSync(SKILL_PATH, 'utf8');

    const gqlMatch = /(?:^|\n)## Raw GraphQL[^\n]*\n([\s\S]*?)(?=\n## |$)/.exec(content);
    assert.ok(gqlMatch, 'SKILL.md should have a ## Raw GraphQL section');
    const bodyLines = gqlMatch[1].split('\n').filter(l => l.trim() !== '');
    assert.ok(
      bodyLines.length <= 2,
      `Raw GraphQL section should have <= 2 non-blank body lines (got ${bodyLines.length})`
    );

    for (const token of [
      'token-status',
      'schema',
      'stats',
      'accounts',
      'categories',
      'tags',
      'query',
      'refresh',
      '--months',
      '--since',
      '--full',
      'get-categories',
      'get-tags',
      'get-transaction',
      'list-rules',
      'preview-rule',
      'get-budget',
      'get-recurring',
      'update-transaction',
      'split-transaction',
      'set-transaction-tags',
      'update-rule',
      'graphql',
      'MONARCH_COOKIE',
      'MONARCH_CSRF_TOKEN',
      'MONARCH_DATA_DIR',
      'merchant_id',
      'has_splits = 0',
      'hide_from_reports = 0',
    ]) {
      assert.ok(content.includes(token), `SKILL.md should document ${token}`);
    }
    assert.doesNotMatch(
      content,
      /metadata\.fetchedAt/,
      'SKILL.md must not treat metadata array as an object keyed by fetchedAt'
    );
  });

  it('contains zero long numeric IDs, legacy wrapper scripts, harness-coupled variables, or absolute home paths', () => {
    const skillContent = fs.readFileSync(SKILL_PATH, 'utf8');
    assert.doesNotMatch(skillContent, /\b\d{15,}\b/, 'SKILL.md must not embed long numeric IDs');
    assert.doesNotMatch(
      skillContent,
      /query-monarch\.js|monarch-cli\.js|chrome extension|--toon/i,
      'SKILL.md must not reference retired wrapper scripts or browser extensions'
    );
    assert.doesNotMatch(
      skillContent,
      /\$[A-Z_]{3,}|\b[a-z0-9]+__[a-z0-9_]+/,
      'SKILL.md must not contain harness-specific template variables or double-underscore tool prefixes'
    );

    const shippedFiles = [
      ...collectFiles(path.join(ROOT, 'src'), n => n.endsWith('.js')),
      ...collectFiles(path.join(ROOT, '.agents', 'skills'), n => n.endsWith('.md')),
      path.join(ROOT, 'AGENTS.md'),
      path.join(ROOT, 'README.md'),
      path.join(ROOT, '.mcp.json'),
    ];

    for (const file of shippedFiles) {
      const text = fs.readFileSync(file, 'utf8');
      const rel = path.relative(ROOT, file);
      assert.doesNotMatch(
        text,
        /(?:^|[\s`'"(=])\/[A-Z][a-z]{3,}\/[A-Za-z0-9_.-]+/,
        `${rel} must not contain absolute user home paths`
      );
      assert.doesNotMatch(
        text,
        /\b\d{15,}\b/,
        `${rel} must not contain 15+ digit personal account/tag IDs`
      );
    }
  });
});
