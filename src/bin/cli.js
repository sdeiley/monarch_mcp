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
  refresh [--full] [--json]                Refresh local DB (alias: refresh-transactions)
  list-rules                               List all transaction rules (alias: rules)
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
  MONARCH_CSRF_TOKEN CSRF token override (optional if csrftoken is in MONARCH_COOKIE)
  MONARCH_TOKEN      Legacy auth token (alternative to MONARCH_COOKIE / ~/.monarch-token)
  MONARCH_DATA_DIR   Data directory (default: ~/.monarch)`;

function writeJson(stdout, value) {
  stdout.write(JSON.stringify(value, null, 2) + '\n');
}

function parseJsonValue(raw, label) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON for ${label}: ${err.message}`);
  }
  return parsed;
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

/**
 * Parse CLI arguments into flags and positionals.
 * Value-taking flags consume the next token unconditionally so negative
 * numbers (e.g. `--amount -15.99`) are parsed as flag values, not flags.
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

    const eqIdx = token.indexOf('=');
    if (token.startsWith('--') && eqIdx !== -1) {
      const name = token.slice(0, eqIdx);
      const val = token.slice(eqIdx + 1);
      if (valueSet.has(name)) {
        flags[name] = val;
        continue;
      }
      throw new Error(`Unknown flag: ${name}`);
    }

    if (valueSet.has(token)) {
      if (i + 1 >= tokens.length) {
        throw new Error(`Missing value for ${token}`);
      }
      flags[token] = tokens[++i];
      continue;
    }

    if (boolSet.has(token)) {
      flags[token] = true;
      continue;
    }

    if (token.startsWith('--')) {
      throw new Error(`Unknown flag: ${token}`);
    }

    positionals.push(token);
  }

  return { flags, positionals };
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
      case 'init':
        formatInit(stdout);
        return 0;

      case 'serve': {
        const { main } = await import('./stdio.js');
        await main();
        return 0;
      }

      case 'token-status':
        writeJson(stdout, tokenStatus());
        return 0;

      // ── Local SQLite reads (no auth required) ──

      case 'schema':
        writeJson(stdout, getSchemaOp());
        return 0;

      case 'accounts':
        writeJson(stdout, listAccountsOp());
        return 0;

      case 'categories':
        writeJson(stdout, listCategoriesOp());
        return 0;

      case 'tags':
        writeJson(stdout, listTagsOp());
        return 0;

      case 'query':
      case 'query-transactions': {
        const { flags, positionals } = parseArgs(rest, { valueFlags: ['--json'] });
        let sql;
        if (flags['--json'] !== undefined) {
          if (positionals.length > 0) {
            throw new Error('Pass either --json or a positional SQL query, not both.');
          }
          sql = parseJsonObject(flags['--json'], '--json').sql;
        } else {
          sql = positionals.join(' ');
        }
        writeJson(stdout, queryTransactionsOp(sql));
        return 0;
      }

      // ── Live API reads (auth required) ──

      case 'refresh':
      case 'refresh-transactions': {
        const { flags, positionals } = parseArgs(rest, { booleanFlags: ['--full', '--json'] });
        if (positionals.length > 0) {
          throw new Error(`Unexpected argument: ${positionals[0]}`);
        }
        const mode = flags['--full'] ? 'full' : 'recent';
        const token = loadToken();
        stderr.write(mode === 'full' ? 'Fetching ALL transactions...\n' : 'Fetching recent transactions...\n');
        const result = await refreshTransactionsOp(token, {
          mode,
          onBatch: (batch, fetched, total) => {
            stderr.write(`  Batch ${batch}: ${fetched}/${total}\n`);
          },
        });
        if (flags['--json']) {
          writeJson(stdout, result);
        } else {
          stdout.write(result.message + '\n');
        }
        return 0;
      }

      case 'list-rules':
      case 'rules': {
        const token = loadToken();
        writeJson(stdout, await listRulesOp(token));
        return 0;
      }

      case 'get-budget':
      case 'budget': {
        const { flags, positionals } = parseArgs(rest, {
          valueFlags: ['--start', '--start-month', '--end', '--end-month', '--json'],
        });
        let input;
        if (flags['--json'] !== undefined) {
          if (positionals.length > 0) {
            throw new Error('Pass either --json or positional month arguments, not both.');
          }
          input = parseJsonObject(flags['--json'], '--json');
        } else {
          input = {
            startMonth: flags['--start'] ?? flags['--start-month'] ?? positionals[0],
            endMonth: flags['--end'] ?? flags['--end-month'] ?? positionals[1],
          };
        }
        const token = loadToken();
        writeJson(stdout, await getBudgetOp(token, input));
        return 0;
      }

      case 'get-recurring':
      case 'recurring': {
        const { flags, positionals } = parseArgs(rest, {
          valueFlags: ['--start', '--start-date', '--end', '--end-date', '--json'],
        });
        let input;
        if (flags['--json'] !== undefined) {
          if (positionals.length > 0) {
            throw new Error('Pass either --json or positional date arguments, not both.');
          }
          input = parseJsonObject(flags['--json'], '--json');
        } else {
          input = {
            startDate: flags['--start'] ?? flags['--start-date'] ?? positionals[0],
            endDate: flags['--end'] ?? flags['--end-date'] ?? positionals[1],
          };
        }
        const token = loadToken();
        writeJson(stdout, await getRecurringOp(token, input));
        return 0;
      }

      // ── Live API writes (auth required) ──

      case 'update-transaction': {
        const { flags, positionals } = parseArgs(rest, { valueFlags: ['--json'] });
        let input;
        if (flags['--json'] !== undefined) {
          if (positionals.length > 0) {
            throw new Error('Pass either --json or <id> <json>, not both.');
          }
          input = parseJsonObject(flags['--json'], '--json');
        } else if (positionals.length === 2) {
          input = { ...parseJsonObject(positionals[1], 'update payload'), id: positionals[0] };
        } else {
          throw new Error('Usage: update-transaction <id> <json> | --json \'{"id":"...",...}\'');
        }
        const token = loadToken();
        writeJson(stdout, await updateTransactionOp(token, input));
        return 0;
      }

      case 'split-transaction': {
        const { flags, positionals } = parseArgs(rest, { valueFlags: ['--json'] });
        let input;
        if (flags['--json'] !== undefined) {
          if (positionals.length > 0) {
            throw new Error('Pass either --json or <transactionId> <splitsJson>, not both.');
          }
          input = parseJsonObject(flags['--json'], '--json');
        } else if (positionals.length === 2) {
          input = {
            transactionId: positionals[0],
            splits: parseJsonValue(positionals[1], 'splits'),
          };
        } else {
          throw new Error('Usage: split-transaction <transactionId> <splitsJson> | --json \'{"transactionId":"...","splits":[...]}\'');
        }
        const token = loadToken();
        writeJson(stdout, await splitTransactionOp(token, input));
        return 0;
      }

      case 'create-tag': {
        const { flags, positionals } = parseArgs(rest, { valueFlags: ['--color', '--json'] });
        let input;
        if (flags['--json'] !== undefined) {
          if (positionals.length > 0) {
            throw new Error('Pass either --json or <name> [color], not both.');
          }
          input = parseJsonObject(flags['--json'], '--json');
        } else {
          input = {
            name: positionals[0],
            ...(flags['--color'] ?? positionals[1] ? { color: flags['--color'] ?? positionals[1] } : {}),
          };
        }
        const token = loadToken();
        writeJson(stdout, await createTagOp(token, input));
        return 0;
      }

      case 'set-transaction-tags':
      case 'set-tags': {
        const { flags, positionals } = parseArgs(rest, { valueFlags: ['--json'] });
        let input;
        if (flags['--json'] !== undefined) {
          if (positionals.length > 0) {
            throw new Error('Pass either --json or <transactionId> <tagIdsJson>, not both.');
          }
          input = parseJsonObject(flags['--json'], '--json');
        } else if (positionals.length === 2) {
          input = {
            transactionId: positionals[0],
            tagIds: parseJsonValue(positionals[1], 'tagIds'),
          };
        } else {
          throw new Error('Usage: set-transaction-tags <transactionId> <tagIdsJson> | --json \'{"transactionId":"...","tagIds":[...]}\'');
        }
        const token = loadToken();
        writeJson(stdout, await setTransactionTagsOp(token, input));
        return 0;
      }

      case 'create-rule': {
        const { flags, positionals } = parseArgs(rest, { valueFlags: ['--json'] });
        let input;
        if (flags['--json'] !== undefined) {
          if (positionals.length > 0) {
            throw new Error('Pass either --json or <json>, not both.');
          }
          input = parseJsonObject(flags['--json'], '--json');
        } else if (positionals.length === 1) {
          input = parseJsonObject(positionals[0], 'rule payload');
        } else {
          throw new Error('Usage: create-rule <json> | --json \'<json>\'');
        }
        const token = loadToken();
        writeJson(stdout, await createRuleOp(token, input));
        return 0;
      }

      case 'update-rule': {
        const { flags, positionals } = parseArgs(rest, { valueFlags: ['--json'] });
        let input;
        if (flags['--json'] !== undefined) {
          if (positionals.length > 0) {
            throw new Error('Pass either --json or positional arguments, not both.');
          }
          input = parseJsonObject(flags['--json'], '--json');
        } else if (positionals.length === 2) {
          input = { ...parseJsonObject(positionals[1], 'rule payload'), id: positionals[0] };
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
        const { flags, positionals } = parseArgs(rest, { valueFlags: ['--json'] });
        let input;
        if (flags['--json'] !== undefined) {
          if (positionals.length > 0) {
            throw new Error('Pass either --json or <id>, not both.');
          }
          input = parseJsonObject(flags['--json'], '--json');
        } else {
          input = { id: positionals[0] };
        }
        const token = loadToken();
        writeJson(stdout, await deleteRuleOp(token, input));
        return 0;
      }

      case 'set-budget-amount': {
        const { flags, positionals } = parseArgs(rest, {
          valueFlags: ['--amount', '--month', '--category-id', '--category-group-id', '--json'],
          booleanFlags: ['--flex', '--apply-to-future'],
        });
        let input;
        if (flags['--json'] !== undefined) {
          if (positionals.length > 0) {
            throw new Error('Pass either --json or positional JSON, not both.');
          }
          input = parseJsonObject(flags['--json'], '--json');
        } else if (positionals.length === 1) {
          input = parseJsonObject(positionals[0], 'budget payload');
        } else if (positionals.length > 1) {
          throw new Error('Usage: set-budget-amount <json> | --json \'<json>\' | --amount <n> --month <YYYY-MM> (--category-id <id> | --category-group-id <id> | --flex) [--apply-to-future]');
        } else {
          input = {
            amount: flags['--amount'] !== undefined
              ? parseFiniteNumber(flags['--amount'], '--amount')
              : undefined,
            month: flags['--month'],
            ...(flags['--category-id'] !== undefined ? { categoryId: flags['--category-id'] } : {}),
            ...(flags['--category-group-id'] !== undefined ? { categoryGroupId: flags['--category-group-id'] } : {}),
            ...(flags['--flex'] ? { flex: true } : {}),
            ...(flags['--apply-to-future'] ? { applyToFuture: true } : {}),
          };
        }
        const token = loadToken();
        writeJson(stdout, await setBudgetAmountOp(token, input));
        return 0;
      }

      case 'review-recurring-stream': {
        const { flags, positionals } = parseArgs(rest, {
          valueFlags: [
            '--stream-id', '--status', '--amount', '--frequency',
            '--base-date', '--day-of-month', '--active', '--json',
          ],
        });
        let input;
        if (flags['--json'] !== undefined) {
          if (positionals.length > 0) {
            throw new Error('Pass either --json or positional arguments, not both.');
          }
          input = parseJsonObject(flags['--json'], '--json');
        } else if (positionals.length === 2) {
          input = { ...parseJsonObject(positionals[1], 'review payload'), streamId: positionals[0] };
        } else if (positionals.length === 1) {
          input = parseJsonObject(positionals[0], 'review payload');
        } else {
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
        }
        const token = loadToken();
        writeJson(stdout, await reviewRecurringStreamOp(token, input));
        return 0;
      }

      case 'mark-stream-not-recurring': {
        const { flags, positionals } = parseArgs(rest, { valueFlags: ['--json'] });
        let input;
        if (flags['--json'] !== undefined) {
          if (positionals.length > 0) {
            throw new Error('Pass either --json or <streamId>, not both.');
          }
          input = parseJsonObject(flags['--json'], '--json');
        } else {
          input = { streamId: positionals[0] };
        }
        const token = loadToken();
        writeJson(stdout, await markStreamNotRecurringOp(token, input));
        return 0;
      }

      default:
        stdout.write(HELP_TEXT + '\n');
        return 0;
    }
  } catch (err) {
    stderr.write(`Error: ${err.message}\n`);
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
