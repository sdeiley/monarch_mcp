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
  listAccountsOp,
  listCategoriesOp,
  listTagsOp,
  queryTransactionsOp,
  refreshTransactionsOp,
  updateTransactionOp,
  splitTransactionOp,
  createTagOp,
  setTransactionTagsOp,
  listRulesOp,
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
  accounts                                 List accounts with transaction counts
  categories                               List categories with group and type
  tags                                     List deduplicated, sorted tag names
  query <sql> | --json '{"sql":"..."}'     Run read-only SQL (alias: query-transactions)

Live API Reads (auth required):
  refresh [--full | --mode <recent|full>] [--json ['{"mode":"..."}']]
                                           Refresh local DB (plain text unless --json;
                                           alias refresh-transactions always outputs JSON)
  list-rules [--json '{}']                 List all transaction rules (alias: rules)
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

Environment:
  MONARCH_COOKIE     Session Cookie header (with csrftoken) for refresh/live commands
  MONARCH_CSRF_TOKEN CSRF token override (required when using proxy-swapped cloud secrets)
  MONARCH_TOKEN      Legacy auth token (alternative to MONARCH_COOKIE / ~/.monarch-token)
  MONARCH_DATA_DIR   Data directory (default: ~/.monarch)
  NODE_USE_ENV_PROXY Set to 1 if routing outbound fetch() via HTTP_PROXY/HTTPS_PROXY`;

const NEGATIVE_NUMBER_RE = /^-(?:\d+(?:\.\d*)?|\.\d+)$/;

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
        flags[name] = val;
        continue;
      }
      if (boolSet.has(name)) {
        flags[name] = parseBooleanFlag(val, name);
        continue;
      }
      throw new Error(`Unknown flag: ${name}`);
    }

    if (valueSet.has(token)) {
      if (i + 1 >= tokens.length) {
        throw new Error(`Missing value for ${token}`);
      }
      const next = tokens[i + 1];
      if (next === '--help' || next === '-h' || valueSet.has(next) || boolSet.has(next)) {
        throw new Error(`Missing value for ${token}`);
      }
      flags[token] = tokens[++i];
      continue;
    }

    if (boolSet.has(token)) {
      flags[token] = true;
      continue;
    }

    if (token.startsWith('--') || (token.startsWith('-') && token.length > 1 && !NEGATIVE_NUMBER_RE.test(token))) {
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
  let fullFlag;
  let modeFlag;
  let jsonOutput = forceJsonOutput;
  let jsonInput;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '--help' || token === '-h') {
      return { help: true };
    }
    if (token === '--full') {
      fullFlag = true;
      continue;
    }
    if (token.startsWith('--full=')) {
      fullFlag = parseBooleanFlag(token.slice('--full='.length), '--full');
      continue;
    }
    if (token === '--mode') {
      if (i + 1 >= tokens.length || tokens[i + 1].startsWith('-')) {
        throw new Error('Missing value for --mode');
      }
      modeFlag = tokens[++i];
      continue;
    }
    if (token.startsWith('--mode=')) {
      modeFlag = token.slice('--mode='.length);
      continue;
    }
    if (token === '--json') {
      jsonOutput = true;
      const next = tokens[i + 1];
      if (next !== undefined && next.trimStart().startsWith('{')) {
        jsonInput = parseJsonObject(tokens[++i], '--json');
      }
      continue;
    }
    if (token.startsWith('--json=')) {
      const val = token.slice('--json='.length);
      if (val === 'true' || val === 'false' || val === '1' || val === '0') {
        const enabled = parseBooleanFlag(val, '--json');
        jsonOutput = forceJsonOutput || enabled;
      } else {
        jsonOutput = true;
        jsonInput = parseJsonObject(val, '--json');
      }
      continue;
    }
    if (token.startsWith('-')) {
      throw new Error(`Unknown flag: ${token}`);
    }
    throw new Error(`Unexpected argument: ${token}`);
  }

  if (jsonInput !== undefined) {
    if (fullFlag !== undefined || modeFlag !== undefined) {
      throw new Error('Cannot combine --json payload with --full or --mode.');
    }
    return { help: false, input: jsonInput, jsonOutput };
  }

  if (fullFlag !== undefined && modeFlag !== undefined) {
    throw new Error('Cannot combine --full with --mode.');
  }

  const mode = modeFlag ?? (fullFlag ? 'full' : 'recent');
  return { help: false, input: { mode }, jsonOutput };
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
        if (input.mode !== undefined && input.mode !== 'recent' && input.mode !== 'full') {
          throw new Error(`Invalid refresh mode "${input.mode}" — use "recent" or "full".`);
        }
        const unknown = Object.keys(input).filter(k => k !== 'mode');
        if (unknown.length > 0) {
          throw new Error(`Unknown refresh field(s): ${unknown.join(', ')}.`);
        }
        const mode = input.mode ?? 'recent';
        const token = loadToken();
        stderr.write(mode === 'full' ? 'Fetching ALL transactions...\n' : 'Fetching recent transactions...\n');
        const result = await refreshTransactionsOp(token, {
          mode,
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
