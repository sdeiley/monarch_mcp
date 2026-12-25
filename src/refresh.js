/**
 * Monarch database refresh pipeline.
 * Fetches transactions from Monarch API and imports into local SQLite.
 */

import fs from 'node:fs';
import { fetchTransactions } from './fetch.js';
import { importTransactions } from './import.js';
import { resolveDataDir, resolveDbPath } from './config.js';

/**
 * Refresh the local SQLite database by fetching from Monarch API and importing.
 * @param {string} token - Monarch auth token
 * @param {object} [options]
 * @param {'recent'|'full'} [options.mode='recent'] - Fetch mode
 * @param {string} [options.dataDir] - Override data directory
 * @param {string} [options.since] - Fetch from a specific date (YYYY-MM-DD)
 * @param {number} [options.months] - Fetch last N months
 * @param {function} [options.onBatch] - Progress callback
 * @returns {Promise<{success: boolean, message: string, imported: number, pruned: number}>}
 */
export async function refreshDb(token, options = {}) {
  const { mode = 'recent', dataDir, since, months, onBatch } = options ?? {};
  const effectiveMode = mode ?? 'recent';
  const dir = dataDir ?? resolveDataDir();
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = resolveDbPath(dir);

  const data = await fetchTransactions({
    token,
    mode: effectiveMode,
    since,
    months: months ?? undefined,
    onBatch,
  });

  const result = importTransactions(data, dbPath);

  let message;
  if (effectiveMode === 'full') {
    message = `Full database rebuilt with ${result.imported} transactions`;
  } else if (since) {
    message = `Database updated with ${result.imported} transactions since ${since}`;
  } else if (months !== undefined && months !== null) {
    const unit = months === 1 ? 'month' : 'months';
    message = `Database updated with ${result.imported} transactions from the last ${months} ${unit}`;
  } else {
    message = `Database updated with ${result.imported} recent transactions`;
  }

  return {
    success: true,
    message,
    imported: result.imported,
    pruned: result.pruned,
  };
}
