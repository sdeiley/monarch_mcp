#!/usr/bin/env node

/**
 * Monarch MCP CLI entry point.
 * Usage: monarch-mcp <command>
 *
 * Commands:
 *   init      Create data directory and show setup instructions
 *   refresh   Fetch transactions from Monarch API and update local DB
 *   serve     Start the MCP server (stdio transport)
 */

import fs from 'node:fs';
import { resolveDataDir } from '../config.js';
import { loadToken } from '../token.js';
import { refreshDb } from '../refresh.js';

const command = process.argv[2];

switch (command) {
  case 'init':
    runInit();
    break;
  case 'refresh':
    await runRefresh();
    break;
  case 'serve':
    await runServe();
    break;
  default:
    printHelp();
}

function printHelp() {
  console.log(`monarch-mcp — MCP server for Monarch Money

Usage: monarch-mcp <command>

Commands:
  init      Create data directory and show setup instructions
  refresh   Fetch transactions from Monarch API and update local DB
  serve     Start the MCP server (stdio transport)

Environment:
  MONARCH_COOKIE     Session Cookie header (with csrftoken) for refresh/writes
  MONARCH_CSRF_TOKEN CSRF token override (optional if csrftoken is in MONARCH_COOKIE)
  MONARCH_TOKEN      Legacy auth token (alternative to MONARCH_COOKIE / ~/.monarch-token)
  MONARCH_DATA_DIR   Data directory (default: ~/.monarch)`);
}

function runInit() {
  const dataDir = resolveDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  console.log(`Data directory ready: ${dataDir}`);
  console.log(`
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
     {"mcpServers": {"monarch": {"type": "stdio", "command": "npx", "args": ["monarch-mcp", "serve"]}}}`);
}

async function runRefresh() {
  const mode = process.argv.includes('--full') ? 'full' : 'recent';
  const token = loadToken();
  console.error(mode === 'full' ? 'Fetching ALL transactions...' : 'Fetching recent transactions...');
  const result = await refreshDb(token, {
    mode,
    onBatch: (batch, fetched, total) => {
      console.error(`  Batch ${batch}: ${fetched}/${total}`);
    },
  });
  console.log(result.message);
}

async function runServe() {
  const { main } = await import('./stdio.js');
  await main();
}
