#!/usr/bin/env node

/**
 * Monarch MCP CLI entry point.
 *
 * Exposes all Monarch MCP resources and tools as zero-dependency JSON CLI
 * commands (reusing src/operations.js directly), plus init/refresh/serve.
 * Command names accept both kebab-case and snake_case MCP tool names.
 *
 * Usage: monarch-mcp <command> [args]
 */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveDataDir } from '../config.js';
import { loadToken, tokenStatus } from '../token.js';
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
} from '../operations.js';

const HELP_TEXT = `monarch-mcp — MCP server and CLI for Monarch Money

Usage: monarch-mcp <command> [args]

All read/write commands except init, serve, and plain refresh output JSON to stdout.
Command names accept both kebab-case and snake_case MCP tool names (e.g. get-budget / get_budget).

Setup & Server:
  init                                     Create data directory and show setup instructions
  serve                                    Start the MCP server (stdio transport)
  token-status                             Show redacted auth credential status

Local SQLite Reads (no auth required):
  schema                                   Show database schema and metadata
  stats                                    Show database summary statistics
  accounts                                 List accounts with transaction counts
  categories                               List categories in local DB with group and type
  tags                                     List deduplicated tag names in local DB (for IDs: get-tags)
  query <sql> | --json '{"sql":"..."}'     Run read-only SQL (alias: query-transactions)

Live API Reads (auth required):
  refresh [--full | --mode <recent|full> | --months <N> | --since <YYYY-MM-DD>] [--json ['{...}']]
                                           Refresh local DB (plain text unless --json;
                                           alias refresh-transactions always outputs JSON)
  get-tags [--json '{}']                   List all household tags with IDs (incl. unused)
  get-categories [--json '{}']             List all categories with IDs and groups (incl. unused)
  get-transaction <id>                     Fetch a single transaction by ID (alias: transaction; or --json '<obj>')
  list-rules [--json '{}']                 List all transaction rules (alias: rules)
  preview-rule <json>                      Preview transactions matching rule criteria (or --json '<obj>')
  get-budget [start] [end]                 Get monthly budget (alias: budget)
                                           Flags: --start[-month], --end[-month], --json '<obj>'
  get-recurring [startDate] [endDate]      Get recurring streams (alias: recurring)
                                           Flags: --start[-date], --end[-date], --json '<obj>'

Live API Writes (auth required; mutate the live Monarch account):
  update-transaction <id> <json>           Update a transaction (or --json '<obj>')
  split-transaction <txnId> <splitsJson>   Replace splits (or --json '<obj>')
  create-tag <name> [color]                Create a tag (flags: --color; or --json '<obj>')
  set-transaction-tags <txnId> <idsJson>   Replace tags (alias: set-tags; or --json '<obj>')
  create-rule <json>                       Create a transaction rule (or --json '<obj>')
  update-rule <id> <json> | <jsonWithId>   Update a rule via fetch-merge-write (or --json '<obj>')
  delete-rule <id>                         Delete a transaction rule (or --json '<obj>')
  set-budget-amount <json>                 Set planned monthly budget (or --json '<obj>')
                                           Flags: --amount <n> --month <YYYY-MM>
                                             (--category-id <id> | --category-group-id <id> | --flex)
                                             [--apply-to-future]
  review-recurring-stream <id> <json> | <jsonWithId>
                                           Approve/ignore/correct a stream (or --json '<obj>')
                                           Flags: --stream-id <id> --status <approved|ignored>
                                             [--amount <n>] [--frequency <f>] [--base-date <YYYY-MM-DD>]
                                             [--day-of-month <d>] [--active <true|false>]
  mark-stream-not-recurring <streamId>     Remove a recurring stream (or --json '<obj>')

Raw GraphQL (CLI-only, auth required — can execute queries or mutations):
  graphql <query> [variablesJson]          Execute a raw GraphQL document against api.monarch.com
                                           Flags: --file <path>, --variables|--vars <json>,
                                             --operation-name <name>, --json '<obj>'

Environment:
  MONARCH_COOKIE     Session Cookie header (with csrftoken) for refresh/live commands
  MONARCH_CSRF_TOKEN CSRF token override (required when using proxy-swapped cloud secrets)
  MONARCH_TOKEN      Legacy auth token (alternative to MONARCH_COOKIE / ~/.monarch-token)
  MONARCH_DATA_DIR   Data directory (default: ~/.monarch)
  NODE_USE_ENV_PROXY Set to 1 if routing outbound fetch() via HTTP_PROXY/HTTPS_PROXY`;

const NEGATIVE_NUMBER_RE = /^-(?:\d+(?:\.\d*)?|\.\d+)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_REFRESH_MONTHS = 1200;
const ALLOWED_REFRESH_CLI_KEYS = new Set(['mode', 'since', 'months']);
const ALLOWED_GRAPHQL_KEYS = new Set(['query', 'variables', 'operationName']);
const GRAPHQL_USAGE =
  'graphql <query> [variablesJson] | --file <path> [--variables <json>] [--operation-name <name>] | --json \'<obj>\'';

function writeJson(stdout, value) {
  stdout.write(JSON.stringify(value, null, 2) + '\n');
}

function parseJsonValue(raw, label) {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON for ${label}: ${err.message}`);
  }
}

function parseJsonObject(raw, label) {
  const parsed = parseJsonValue(raw, label);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  return parsed;
}

function parseFiniteNumber(raw, label) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`${label} must be a finite number.`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number (got "${raw}").`);
  }
  return value;
}

function parsePositiveInteger(raw, label) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new Error(`${label} must be a positive integer (got "${raw}").`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer (got "${raw}").`);
  }
  return value;
}

function isValidCalendarDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function parseBooleanFlag(raw, label) {
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new Error(`${label} must be "true" or "false" (got "${raw}").`);
}

function assertNoFlags(flags, context) {
  const keys = Object.keys(flags);
  if (keys.length > 0) {
    throw new Error(`Cannot combine ${context} with flag(s): ${keys.join(', ')}.`);
  }
}

function assertOnlyJsonFlag(flags, positionals) {
  const otherFlags = Object.keys(flags).filter(k => k !== '--json');
  if (otherFlags.length > 0) {
    throw new Error(`Cannot combine --json with flag(s): ${otherFlags.join(', ')}.`);
  }
  if (positionals.length > 0) {
    throw new Error(`Cannot combine --json with positional argument(s): ${positionals.join(' ')}.`);
  }
}

function assertExactPositionals(positionals, expected, usage) {
  if (positionals.length !== expected) {
    throw new Error(`Usage: ${usage}`);
  }
}

function assertNoArgs(tokens, { allowEmptyJson = false } = {}) {
  const valueFlags = allowEmptyJson ? ['--json'] : [];
  const { flags, positionals, help } = parseArgs(tokens, { valueFlags });
  if (help) return { help: true };
  if (flags['--json'] !== undefined) {
    assertOnlyJsonFlag(flags, positionals);
    const obj = parseJsonObject(flags['--json'], '--json');
    if (Object.keys(obj).length > 0) {
      throw new Error(`Unexpected field(s) in --json: ${Object.keys(obj).join(', ')}.`);
    }
    return { help: false };
  }
  if (positionals.length > 0) {
    throw new Error(`Unexpected argument(s): ${positionals.join(' ')}.`);
  }
  return { help: false };
}

function mergeIdWithPayload(positionalId, payload, idField) {
  if (payload[idField] !== undefined && payload[idField] !== positionalId) {
    throw new Error(
      `Conflicting ${idField}: positional "${positionalId}" does not match JSON "${payload[idField]}".`
    );
  }
  return { ...payload, [idField]: positionalId };
}

/**
 * Parse CLI arguments into flags and positionals.
 * - Value-taking flags accept negative numbers (e.g. `--amount -15.99`),
 *   but reject another known flag as a missing value.
 * - Boolean flags support both `--flag` and `--flag=true|false`.
 * - Single-dash tokens other than negative numbers (or `-h`) are rejected
 *   unless preceded by `--`, preventing `-h`/`-x` from becoming live IDs/names.
 */
function isFlagToken(token) {
  return token.startsWith('--') || (token.startsWith('-') && token.length > 1 && !NEGATIVE_NUMBER_RE.test(token));
}

function parseArgs(tokens, { valueFlags = [], booleanFlags = [] } = {}) {
  const valueSet = new Set(valueFlags);
  const boolSet = new Set(booleanFlags);
  const flags = {};
  const positionals = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '--') {
      positionals.push(...tokens.slice(i + 1));
      break;
    }

    if (token === '--help' || token === '-h') {
      return { flags, positionals, help: true };
    }

    const eqIdx = token.indexOf('=');
    if (token.startsWith('--') && eqIdx !== -1) {
      const name = token.slice(0, eqIdx);
      const val = token.slice(eqIdx + 1);
      if (valueSet.has(name)) {
        if (Object.hasOwn(flags, name)) {
          throw new Error(`Duplicate flag: ${name}`);
        }
        flags[name] = val;
        continue;
      }
      if (boolSet.has(name)) {
        if (Object.hasOwn(flags, name)) {
          throw new Error(`Duplicate flag: ${name}`);
        }
        flags[name] = parseBooleanFlag(val, name);
        continue;
      }
      throw new Error(`Unknown flag: ${name}`);
    }

    if (valueSet.has(token)) {
      if (Object.hasOwn(flags, token)) {
        throw new Error(`Duplicate flag: ${token}`);
      }
      if (i + 1 >= tokens.length) {
        throw new Error(`Missing value for ${token}`);
      }
      const next = tokens[i + 1];
      if (isFlagToken(next)) {
        throw new Error(`Missing value for ${token}`);
      }
      flags[token] = tokens[++i];
      continue;
    }

    if (boolSet.has(token)) {
      if (Object.hasOwn(flags, token)) {
        throw new Error(`Duplicate flag: ${token}`);
      }
      flags[token] = true;
      continue;
    }

    if (isFlagToken(token)) {
      throw new Error(`Unknown flag: ${token}`);
    }

    positionals.push(token);
  }

  return { flags, positionals, help: false };
}

function formatInit(stdout) {
  const dataDir = resolveDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  stdout.write(`Data directory ready: ${dataDir}\n`);
  stdout.write(`
Next steps:
  1. Set your Monarch auth credentials:
     export MONARCH_COOKIE="sessionid=...; csrftoken=..."
     Or export MONARCH_TOKEN=<your-legacy-token>
     Or create ~/.monarch-token with:
       {"authType": "cookie", "cookie": "<cookie>", "csrfToken": "<csrf>"}
     (legacy {"token": "<your-token>"} is also supported)

  2. Fetch your transactions:
     monarch-mcp refresh

  3. Add to your MCP config (.mcp.json):
     {"mcpServers": {"monarch": {"type": "stdio", "command": "npx", "args": ["monarch-mcp", "serve"]}}}\n`);
}

function parseRefreshArgs(tokens, forceJsonOutput) {
  let fullSeen = false;
  let fullRaw;
  let modeFlag;
  let sinceFlag;
  let monthsRaw;
  let jsonFlagSeen = false;
  let jsonOutput = forceJsonOutput;
  let jsonPayloadRaw;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '--help' || token === '-h') {
      return { help: true };
    }
    if (token === '--full') {
      if (fullSeen) {
        throw new Error('Duplicate flag: --full');
      }
      fullSeen = true;
      fullRaw = 'true';
      continue;
    }
    if (token.startsWith('--full=')) {
      if (fullSeen) {
        throw new Error('Duplicate flag: --full');
      }
      fullSeen = true;
      fullRaw = token.slice('--full='.length);
      continue;
    }
    if (token === '--mode') {
      if (modeFlag !== undefined) {
        throw new Error('Duplicate flag: --mode');
      }
      if (i + 1 >= tokens.length || tokens[i + 1].startsWith('-')) {
        throw new Error('Missing value for --mode');
      }
      modeFlag = tokens[++i];
      continue;
    }
    if (token.startsWith('--mode=')) {
      if (modeFlag !== undefined) {
        throw new Error('Duplicate flag: --mode');
      }
      modeFlag = token.slice('--mode='.length);
      continue;
    }
    if (token === '--since') {
      if (sinceFlag !== undefined) {
        throw new Error('Duplicate flag: --since');
      }
      if (i + 1 >= tokens.length || isFlagToken(tokens[i + 1])) {
        throw new Error('Missing value for --since');
      }
      sinceFlag = tokens[++i];
      continue;
    }
    if (token.startsWith('--since=')) {
      if (sinceFlag !== undefined) {
        throw new Error('Duplicate flag: --since');
      }
      sinceFlag = token.slice('--since='.length);
      continue;
    }
    if (token === '--months') {
      if (monthsRaw !== undefined) {
        throw new Error('Duplicate flag: --months');
      }
      if (i + 1 >= tokens.length || isFlagToken(tokens[i + 1])) {
        throw new Error('Missing value for --months');
      }
      monthsRaw = tokens[++i];
      continue;
    }
    if (token.startsWith('--months=')) {
      if (monthsRaw !== undefined) {
        throw new Error('Duplicate flag: --months');
      }
      monthsRaw = token.slice('--months='.length);
      continue;
    }
    if (token === '--json') {
      if (jsonFlagSeen) {
        throw new Error('Duplicate flag: --json (cannot specify --json more than once).');
      }
      jsonFlagSeen = true;
      jsonOutput = true;
      const next = tokens[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        jsonPayloadRaw = tokens[++i];
      }
      continue;
    }
    if (token.startsWith('--json=')) {
      if (jsonFlagSeen) {
        throw new Error('Duplicate flag: --json (cannot specify --json more than once).');
      }
      jsonFlagSeen = true;
      const val = token.slice('--json='.length);
      if (val === 'true' || val === 'false' || val === '1' || val === '0') {
        const enabled = parseBooleanFlag(val, '--json');
        jsonOutput = forceJsonOutput || enabled;
      } else {
        jsonOutput = true;
        jsonPayloadRaw = val;
      }
      continue;
    }
    if (token.startsWith('-')) {
      throw new Error(`Unknown flag: ${token}`);
    }
    throw new Error(`Unexpected argument: ${token}`);
  }

  if (jsonPayloadRaw !== undefined) {
    const jsonInput = parseJsonObject(jsonPayloadRaw, '--json');
    if (fullSeen || modeFlag !== undefined || sinceFlag !== undefined || monthsRaw !== undefined) {
      throw new Error('Cannot combine --json payload with --full, --mode, --since, or --months.');
    }
    return { help: false, input: jsonInput, jsonOutput };
  }

  const fullFlag = fullSeen ? parseBooleanFlag(fullRaw, '--full') : undefined;
  const monthsFlag = monthsRaw !== undefined ? parsePositiveInteger(monthsRaw, '--months') : undefined;

  if (fullFlag !== undefined && modeFlag !== undefined) {
    throw new Error('Cannot combine --full with --mode.');
  }
  if (sinceFlag !== undefined && monthsFlag !== undefined) {
    throw new Error('Cannot combine --since with --months.');
  }

  const mode = modeFlag ?? (fullFlag ? 'full' : 'recent');
  if (mode === 'full' && (sinceFlag !== undefined || monthsFlag !== undefined)) {
    throw new Error('Cannot combine --full / --mode full with --since or --months.');
  }

  const input = { mode };
  if (sinceFlag !== undefined) input.since = sinceFlag;
  if (monthsFlag !== undefined) input.months = monthsFlag;
  return { help: false, input, jsonOutput };
}

function parseGraphqlArgs(tokens) {
  const { flags, positionals, help } = parseArgs(tokens, {
    valueFlags: ['--file', '--variables', '--vars', '--operation-name', '--json'],
  });
  if (help) return { help: true };

  let input;
  if (flags['--json'] !== undefined) {
    assertOnlyJsonFlag(flags, positionals);
    input = parseJsonObject(flags['--json'], '--json');
  } else {
    if (flags['--variables'] !== undefined && flags['--vars'] !== undefined) {
      throw new Error('Conflicting flags: --variables, --vars.');
    }
    const varsFlagName = flags['--variables'] !== undefined
      ? '--variables'
      : (flags['--vars'] !== undefined ? '--vars' : null);

    let query;
    let variables;

    if (flags['--file'] !== undefined) {
      if (positionals.length > 0) {
        throw new Error('Cannot combine --file with positional argument(s) (use --variables for variables).');
      }
      const filePath = flags['--file'];
      if (filePath.trim() === '') {
        throw new Error('--file path must be a non-empty string.');
      }
      try {
        query = fs.readFileSync(filePath, 'utf8');
      } catch (err) {
        throw new Error(`Failed to read GraphQL query file "${filePath}": ${err.message}`);
      }
      if (varsFlagName) {
        variables = parseJsonObject(flags[varsFlagName], varsFlagName);
      }
    } else {
      if (positionals.length < 1 || positionals.length > 2) {
        throw new Error(`Usage: ${GRAPHQL_USAGE}`);
      }
      if (positionals.length === 2 && varsFlagName) {
        throw new Error(`Specify variables either as a positional argument or with ${varsFlagName}, not both.`);
      }
      query = positionals[0];
      if (varsFlagName) {
        variables = parseJsonObject(flags[varsFlagName], varsFlagName);
      } else if (positionals.length === 2) {
        variables = parseJsonObject(positionals[1], 'variables');
      }
    }

    input = { query };
    if (variables !== undefined) input.variables = variables;
    if (flags['--operation-name'] !== undefined) input.operationName = flags['--operation-name'];
  }

  // Pre-validate before loading auth credentials (executeGraphqlOp remains authoritative).
  const unknown = Object.keys(input).filter(k => !ALLOWED_GRAPHQL_KEYS.has(k));
  if (unknown.length > 0) {
    throw new Error(`Unknown graphql field(s): ${unknown.join(', ')}.`);
  }
  if (typeof input.query !== 'string' || input.query.trim() === '') {
    throw new Error('query must be a non-empty string.');
  }
  if (
    input.variables !== undefined &&
    (!input.variables || typeof input.variables !== 'object' || Array.isArray(input.variables))
  ) {
    throw new Error('variables must be a JSON object.');
  }
  if (
    input.operationName !== undefined &&
    (typeof input.operationName !== 'string' || input.operationName.trim() === '')
  ) {
    throw new Error('operationName must be a non-empty string.');
  }

  return { help: false, input };
}

function resolveRangeInput(flags, positionals, { startFlags, endFlags, startKey, endKey, usage }) {
  if (flags['--json'] !== undefined) {
    assertOnlyJsonFlag(flags, positionals);
    return parseJsonObject(flags['--json'], '--json');
  }

  const presentStart = startFlags.filter(f => flags[f] !== undefined);
  const presentEnd = endFlags.filter(f => flags[f] !== undefined);
  if (presentStart.length > 1) {
    throw new Error(`Conflicting flags: ${presentStart.join(', ')}.`);
  }
  if (presentEnd.length > 1) {
    throw new Error(`Conflicting flags: ${presentEnd.join(', ')}.`);
  }

  const hasRangeFlags = presentStart.length > 0 || presentEnd.length > 0;
  if (hasRangeFlags && positionals.length > 0) {
    throw new Error(`Cannot combine positional arguments with flags (${usage}).`);
  }
  if (positionals.length > 2) {
    throw new Error(`Usage: ${usage}`);
  }

  const input = {};
  const startVal = presentStart.length === 1 ? flags[presentStart[0]] : positionals[0];
  const endVal = presentEnd.length === 1 ? flags[presentEnd[0]] : positionals[1];
  if (startVal !== undefined) input[startKey] = startVal;
  if (endVal !== undefined) input[endKey] = endVal;
  return input;
}

/**
 * Execute a CLI invocation.
 * @param {string[]} argv - Arguments after the script path
 * @param {{ stdout?: { write: Function }, stderr?: { write: Function } }} [io]
 * @returns {Promise<number>} Process exit code
 */
export async function runCli(argv = [], io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;

  const rawCommand = argv[0];
  const rest = argv.slice(1);

  if (!rawCommand || rawCommand === '--help' || rawCommand === '-h' || rawCommand === 'help') {
    stdout.write(HELP_TEXT + '\n');
    return 0;
  }

  const command = rawCommand.replaceAll('_', '-');

  try {
    switch (command) {
      case 'init': {
        if (assertNoArgs(rest).help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        formatInit(stdout);
        return 0;
      }

      case 'serve': {
        if (assertNoArgs(rest).help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        const { main } = await import('./stdio.js');
        await main();
        return 0;
      }

      case 'token-status': {
        if (assertNoArgs(rest).help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        writeJson(stdout, tokenStatus());
        return 0;
      }

      // ── Local SQLite reads (no auth required) ──

      case 'schema': {
        if (assertNoArgs(rest).help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        writeJson(stdout, getSchemaOp());
        return 0;
      }

      case 'stats': {
        if (assertNoArgs(rest).help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        writeJson(stdout, getStatsOp());
        return 0;
      }

      case 'accounts': {
        if (assertNoArgs(rest).help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        writeJson(stdout, listAccountsOp());
        return 0;
      }

      case 'categories': {
        if (assertNoArgs(rest).help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        writeJson(stdout, listCategoriesOp());
        return 0;
      }

      case 'tags': {
        if (assertNoArgs(rest).help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        writeJson(stdout, listTagsOp());
        return 0;
      }

      case 'query':
      case 'query-transactions': {
        const { flags, positionals, help } = parseArgs(rest, { valueFlags: ['--json'] });
        if (help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        let sql;
        if (flags['--json'] !== undefined) {
          assertOnlyJsonFlag(flags, positionals);
          const payload = parseJsonObject(flags['--json'], '--json');
          const unknown = Object.keys(payload).filter(k => k !== 'sql');
          if (unknown.length > 0) {
            throw new Error(`Unknown query field(s): ${unknown.join(', ')}.`);
          }
          sql = payload.sql;
        } else {
          sql = positionals.join(' ');
        }
        writeJson(stdout, queryTransactionsOp(sql));
        return 0;
      }

      // ── Live API reads (auth required) ──

      case 'refresh':
      case 'refresh-transactions': {
        const forceJson = command === 'refresh-transactions';
        const parsed = parseRefreshArgs(rest, forceJson);
        if (parsed.help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        const { input, jsonOutput } = parsed;
        const unknown = Object.keys(input).filter(k => !ALLOWED_REFRESH_CLI_KEYS.has(k));
        if (unknown.length > 0) {
          throw new Error(`Unknown refresh field(s): ${unknown.join(', ')}.`);
        }
        if (input.mode !== undefined && input.mode !== 'recent' && input.mode !== 'full') {
          throw new Error(`Invalid refresh mode "${input.mode}" — use "recent" or "full".`);
        }
        if (input.since !== undefined) {
          if (typeof input.since !== 'string' || !DATE_RE.test(input.since)) {
            throw new Error('since must be in YYYY-MM-DD format.');
          }
          if (!isValidCalendarDate(input.since)) {
            throw new Error('since must be a valid calendar date (YYYY-MM-DD).');
          }
        }
        if (input.months !== undefined) {
          if (
            typeof input.months !== 'number' ||
            !Number.isSafeInteger(input.months) ||
            input.months < 1 ||
            input.months > MAX_REFRESH_MONTHS
          ) {
            throw new Error(`months must be an integer between 1 and ${MAX_REFRESH_MONTHS}.`);
          }
        }
        const mode = input.mode ?? 'recent';
        if (input.since !== undefined && input.months !== undefined) {
          throw new Error('Cannot combine since with months.');
        }
        if (mode === 'full' && (input.since !== undefined || input.months !== undefined)) {
          throw new Error('Cannot combine mode "full" with since or months.');
        }

        const token = loadToken();
        if (mode === 'full') {
          stderr.write('Fetching ALL transactions...\n');
        } else if (input.since !== undefined) {
          stderr.write(`Fetching transactions since ${input.since}...\n`);
        } else if (input.months !== undefined) {
          stderr.write(`Fetching transactions from the last ${input.months} month${input.months === 1 ? '' : 's'}...\n`);
        } else {
          stderr.write('Fetching recent transactions...\n');
        }
        const result = await refreshTransactionsOp(token, {
          mode,
          ...(input.since !== undefined ? { since: input.since } : {}),
          ...(input.months !== undefined ? { months: input.months } : {}),
          onBatch: (batch, fetched, total) => {
            stderr.write(`  Batch ${batch}: ${fetched}/${total}\n`);
          },
        });
        if (jsonOutput) {
          writeJson(stdout, result);
        } else {
          stdout.write(result.message + '\n');
        }
        return 0;
      }

      case 'get-tags': {
        if (assertNoArgs(rest, { allowEmptyJson: true }).help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        const token = loadToken();
        writeJson(stdout, await getTagsOp(token));
        return 0;
      }

      case 'get-categories': {
        if (assertNoArgs(rest, { allowEmptyJson: true }).help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        const token = loadToken();
        writeJson(stdout, await getCategoriesOp(token));
        return 0;
      }

      case 'get-transaction':
      case 'transaction': {
        const { flags, positionals, help } = parseArgs(rest, { valueFlags: ['--json'] });
        if (help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        let input;
        if (flags['--json'] !== undefined) {
          assertOnlyJsonFlag(flags, positionals);
          input = parseJsonObject(flags['--json'], '--json');
        } else {
          assertExactPositionals(positionals, 1, 'get-transaction <id> | --json \'{"id":"..."}\'');
          input = { id: positionals[0] };
        }
        const token = loadToken();
        writeJson(stdout, await getTransactionOp(token, input));
        return 0;
      }

      case 'list-rules':
      case 'rules': {
        if (assertNoArgs(rest, { allowEmptyJson: true }).help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        const token = loadToken();
        writeJson(stdout, await listRulesOp(token));
        return 0;
      }

      case 'preview-rule': {
        const { flags, positionals, help } = parseArgs(rest, { valueFlags: ['--json'] });
        if (help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        let input;
        if (flags['--json'] !== undefined) {
          assertOnlyJsonFlag(flags, positionals);
          input = parseJsonObject(flags['--json'], '--json');
        } else {
          assertExactPositionals(positionals, 1, 'preview-rule <json> | --json \'<json>\'');
          input = parseJsonObject(positionals[0], 'rule preview payload');
        }
        const token = loadToken();
        writeJson(stdout, await previewRuleOp(token, input));
        return 0;
      }

      case 'get-budget':
      case 'budget': {
        const { flags, positionals, help } = parseArgs(rest, {
          valueFlags: ['--start', '--start-month', '--end', '--end-month', '--json'],
        });
        if (help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        const input = resolveRangeInput(flags, positionals, {
          startFlags: ['--start', '--start-month'],
          endFlags: ['--end', '--end-month'],
          startKey: 'startMonth',
          endKey: 'endMonth',
          usage: 'get-budget [startMonth] [endMonth] | --start <YYYY-MM> [--end <YYYY-MM>] | --json \'<obj>\'',
        });
        const token = loadToken();
        writeJson(stdout, await getBudgetOp(token, input));
        return 0;
      }

      case 'get-recurring':
      case 'recurring': {
        const { flags, positionals, help } = parseArgs(rest, {
          valueFlags: ['--start', '--start-date', '--end', '--end-date', '--json'],
        });
        if (help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        const input = resolveRangeInput(flags, positionals, {
          startFlags: ['--start', '--start-date'],
          endFlags: ['--end', '--end-date'],
          startKey: 'startDate',
          endKey: 'endDate',
          usage: 'get-recurring [startDate] [endDate] | --start <YYYY-MM-DD> --end <YYYY-MM-DD> | --json \'<obj>\'',
        });
        const token = loadToken();
        writeJson(stdout, await getRecurringOp(token, input));
        return 0;
      }

      // ── Live API writes (auth required) ──

      case 'update-transaction': {
        const { flags, positionals, help } = parseArgs(rest, { valueFlags: ['--json'] });
        if (help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        let input;
        if (flags['--json'] !== undefined) {
          assertOnlyJsonFlag(flags, positionals);
          input = parseJsonObject(flags['--json'], '--json');
        } else {
          assertExactPositionals(
            positionals,
            2,
            'update-transaction <id> <json> | --json \'{"id":"...",...}\''
          );
          input = mergeIdWithPayload(positionals[0], parseJsonObject(positionals[1], 'update payload'), 'id');
        }
        const token = loadToken();
        writeJson(stdout, await updateTransactionOp(token, input));
        return 0;
      }

      case 'split-transaction': {
        const { flags, positionals, help } = parseArgs(rest, { valueFlags: ['--json'] });
        if (help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        let input;
        if (flags['--json'] !== undefined) {
          assertOnlyJsonFlag(flags, positionals);
          input = parseJsonObject(flags['--json'], '--json');
        } else {
          assertExactPositionals(
            positionals,
            2,
            'split-transaction <transactionId> <splitsJson> | --json \'{"transactionId":"...","splits":[...]}\''
          );
          input = {
            transactionId: positionals[0],
            splits: parseJsonValue(positionals[1], 'splits'),
          };
        }
        const token = loadToken();
        writeJson(stdout, await splitTransactionOp(token, input));
        return 0;
      }

      case 'create-tag': {
        const { flags, positionals, help } = parseArgs(rest, { valueFlags: ['--color', '--json'] });
        if (help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        let input;
        if (flags['--json'] !== undefined) {
          assertOnlyJsonFlag(flags, positionals);
          input = parseJsonObject(flags['--json'], '--json');
        } else {
          if (positionals.length < 1 || positionals.length > 2) {
            throw new Error('Usage: create-tag <name> [color] | create-tag <name> --color <#hex> | --json \'{"name":"...","color":"..."}\'');
          }
          if (positionals.length === 2 && flags['--color'] !== undefined) {
            throw new Error('Specify color either as a positional argument or with --color, not both.');
          }
          const color = flags['--color'] !== undefined ? flags['--color'] : positionals[1];
          input = {
            name: positionals[0],
            ...(color !== undefined ? { color } : {}),
          };
        }
        const token = loadToken();
        writeJson(stdout, await createTagOp(token, input));
        return 0;
      }

      case 'set-transaction-tags':
      case 'set-tags': {
        const { flags, positionals, help } = parseArgs(rest, { valueFlags: ['--json'] });
        if (help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        let input;
        if (flags['--json'] !== undefined) {
          assertOnlyJsonFlag(flags, positionals);
          input = parseJsonObject(flags['--json'], '--json');
        } else {
          assertExactPositionals(
            positionals,
            2,
            'set-transaction-tags <transactionId> <tagIdsJson> | --json \'{"transactionId":"...","tagIds":[...]}\''
          );
          input = {
            transactionId: positionals[0],
            tagIds: parseJsonValue(positionals[1], 'tagIds'),
          };
        }
        const token = loadToken();
        writeJson(stdout, await setTransactionTagsOp(token, input));
        return 0;
      }

      case 'create-rule': {
        const { flags, positionals, help } = parseArgs(rest, { valueFlags: ['--json'] });
        if (help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        let input;
        if (flags['--json'] !== undefined) {
          assertOnlyJsonFlag(flags, positionals);
          input = parseJsonObject(flags['--json'], '--json');
        } else {
          assertExactPositionals(positionals, 1, 'create-rule <json> | --json \'<json>\'');
          input = parseJsonObject(positionals[0], 'rule payload');
        }
        const token = loadToken();
        writeJson(stdout, await createRuleOp(token, input));
        return 0;
      }

      case 'update-rule': {
        const { flags, positionals, help } = parseArgs(rest, { valueFlags: ['--json'] });
        if (help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        let input;
        if (flags['--json'] !== undefined) {
          assertOnlyJsonFlag(flags, positionals);
          input = parseJsonObject(flags['--json'], '--json');
        } else if (positionals.length === 2) {
          input = mergeIdWithPayload(positionals[0], parseJsonObject(positionals[1], 'rule payload'), 'id');
        } else if (positionals.length === 1) {
          input = parseJsonObject(positionals[0], 'rule payload');
        } else {
          throw new Error('Usage: update-rule <id> <json> | update-rule <jsonWithId> | --json \'<jsonWithId>\'');
        }
        const token = loadToken();
        writeJson(stdout, await updateRuleOp(token, input));
        return 0;
      }

      case 'delete-rule': {
        const { flags, positionals, help } = parseArgs(rest, { valueFlags: ['--json'] });
        if (help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        let input;
        if (flags['--json'] !== undefined) {
          assertOnlyJsonFlag(flags, positionals);
          input = parseJsonObject(flags['--json'], '--json');
        } else {
          assertExactPositionals(positionals, 1, 'delete-rule <id> | --json \'{"id":"..."}\'');
          input = { id: positionals[0] };
        }
        const token = loadToken();
        writeJson(stdout, await deleteRuleOp(token, input));
        return 0;
      }

      case 'set-budget-amount': {
        const { flags, positionals, help } = parseArgs(rest, {
          valueFlags: ['--amount', '--month', '--category-id', '--category-group-id', '--json'],
          booleanFlags: ['--flex', '--apply-to-future'],
        });
        if (help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        let input;
        if (flags['--json'] !== undefined) {
          assertOnlyJsonFlag(flags, positionals);
          input = parseJsonObject(flags['--json'], '--json');
        } else if (positionals.length === 1) {
          assertNoFlags(flags, 'positional JSON');
          input = parseJsonObject(positionals[0], 'budget payload');
        } else if (positionals.length === 0) {
          input = {
            amount: flags['--amount'] !== undefined
              ? parseFiniteNumber(flags['--amount'], '--amount')
              : undefined,
            month: flags['--month'],
            ...(flags['--category-id'] !== undefined ? { categoryId: flags['--category-id'] } : {}),
            ...(flags['--category-group-id'] !== undefined ? { categoryGroupId: flags['--category-group-id'] } : {}),
            ...(flags['--flex'] !== undefined ? { flex: flags['--flex'] } : {}),
            ...(flags['--apply-to-future'] !== undefined ? { applyToFuture: flags['--apply-to-future'] } : {}),
          };
        } else {
          throw new Error(
            'Usage: set-budget-amount <json> | --json \'<json>\' | --amount <n> --month <YYYY-MM> (--category-id <id> | --category-group-id <id> | --flex) [--apply-to-future]'
          );
        }
        const token = loadToken();
        writeJson(stdout, await setBudgetAmountOp(token, input));
        return 0;
      }

      case 'review-recurring-stream': {
        const { flags, positionals, help } = parseArgs(rest, {
          valueFlags: [
            '--stream-id', '--status', '--amount', '--frequency',
            '--base-date', '--day-of-month', '--active', '--json',
          ],
        });
        if (help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        let input;
        if (flags['--json'] !== undefined) {
          assertOnlyJsonFlag(flags, positionals);
          input = parseJsonObject(flags['--json'], '--json');
        } else if (positionals.length === 2) {
          assertNoFlags(flags, 'positional JSON');
          input = mergeIdWithPayload(
            positionals[0],
            parseJsonObject(positionals[1], 'review payload'),
            'streamId'
          );
        } else if (positionals.length === 1) {
          assertNoFlags(flags, 'positional JSON');
          input = parseJsonObject(positionals[0], 'review payload');
        } else if (positionals.length === 0) {
          input = {
            streamId: flags['--stream-id'],
            reviewStatus: flags['--status'],
            ...(flags['--amount'] !== undefined
              ? { amount: parseFiniteNumber(flags['--amount'], '--amount') }
              : {}),
            ...(flags['--frequency'] !== undefined ? { frequency: flags['--frequency'] } : {}),
            ...(flags['--base-date'] !== undefined ? { baseDate: flags['--base-date'] } : {}),
            ...(flags['--day-of-month'] !== undefined ? { dayOfTheMonth: flags['--day-of-month'] } : {}),
            ...(flags['--active'] !== undefined
              ? { isActive: parseBooleanFlag(flags['--active'], '--active') }
              : {}),
          };
        } else {
          throw new Error(
            'Usage: review-recurring-stream <streamId> <json> | <jsonWithStreamId> | --json \'<json>\' | --stream-id <id> --status <approved|ignored> [options]'
          );
        }
        const token = loadToken();
        writeJson(stdout, await reviewRecurringStreamOp(token, input));
        return 0;
      }

      case 'mark-stream-not-recurring': {
        const { flags, positionals, help } = parseArgs(rest, { valueFlags: ['--json'] });
        if (help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        let input;
        if (flags['--json'] !== undefined) {
          assertOnlyJsonFlag(flags, positionals);
          input = parseJsonObject(flags['--json'], '--json');
        } else {
          assertExactPositionals(
            positionals,
            1,
            'mark-stream-not-recurring <streamId> | --json \'{"streamId":"..."}\''
          );
          input = { streamId: positionals[0] };
        }
        const token = loadToken();
        writeJson(stdout, await markStreamNotRecurringOp(token, input));
        return 0;
      }

      // ── Raw GraphQL escape hatch (CLI-only, auth required) ──

      case 'graphql': {
        const parsed = parseGraphqlArgs(rest);
        if (parsed.help) {
          stdout.write(HELP_TEXT + '\n');
          return 0;
        }
        const token = loadToken();
        writeJson(stdout, await executeGraphqlOp(token, parsed.input));
        return 0;
      }

      default:
        stderr.write(`Error: Unknown command "${rawCommand}"\nRun "monarch-mcp --help" for usage.\n`);
        return 1;
    }
  } catch (err) {
    stderr.write(`Error: ${err?.message ?? String(err)}\n`);
    return 1;
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  process.exitCode = await runCli(process.argv.slice(2));
}
