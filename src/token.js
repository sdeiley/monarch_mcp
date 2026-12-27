/**
 * Monarch auth credential loading.
 * Reads from MONARCH_TOKEN / MONARCH_COOKIE env vars or token file (~/.monarch-token).
 * Supports both Monarch's current session cookie + CSRF auth and legacy tokens.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const defaultTokenPath = path.join(os.homedir(), '.monarch-token');

/**
 * Extract the csrftoken value from a Cookie header string.
 * @param {string} cookie
 * @returns {string|null}
 */
export function extractCsrfFromCookie(cookie) {
  if (!cookie) return null;
  const m = String(cookie).match(/(?:^|;\s*)csrftoken=([^;]+)/i);
  return m ? m[1] : null;
}

function readTokenFile(p) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    throw new Error(`Invalid JSON in credential file ${p}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid credential format in ${p} (expected JSON object)`);
  }
  return parsed;
}

/**
 * Load Monarch auth credentials. Priority: MONARCH_PROXY_TOKEN > MONARCH_TOKEN > MONARCH_COOKIE > file.
 * Returns a legacy token string, a proxy auth object ({ authType: 'proxy', proxyToken }),
 * or a cookie auth object:
 *   { authType: 'cookie', cookie, csrfToken, deviceUuid?, monarchClient?, clientVersion? }
 * @param {string} [tokenPath] - Override credential file path (defaults to ~/.monarch-token)
 * @returns {string|object}
 * @throws {Error} If no valid credentials are found
 */
export function loadToken(tokenPath) {
  if (process.env.MONARCH_PROXY_TOKEN) {
    return {
      authType: 'proxy',
      proxyToken: process.env.MONARCH_PROXY_TOKEN,
    };
  }

  if (process.env.MONARCH_TOKEN) {
    return process.env.MONARCH_TOKEN;
  }

  if (process.env.MONARCH_COOKIE) {
    const cookie = process.env.MONARCH_COOKIE;
    const csrfToken = process.env.MONARCH_CSRF_TOKEN || extractCsrfFromCookie(cookie);
    if (!csrfToken) {
      throw new Error('MONARCH_COOKIE is set but lacks csrftoken (set MONARCH_CSRF_TOKEN or include csrftoken in cookie)');
    }
    return {
      authType: 'cookie',
      cookie,
      csrfToken,
    };
  }

  const p = tokenPath ?? defaultTokenPath;

  if (!fs.existsSync(p)) {
    throw new Error(
      'No auth token found.\n' +
      '  - Set MONARCH_PROXY_TOKEN, MONARCH_TOKEN, or MONARCH_COOKIE environment variable\n' +
      '  - Or create a token file at ' + p
    );
  }

  const data = readTokenFile(p);
  if (data.cookie) {
    const csrfToken = data.csrfToken || extractCsrfFromCookie(data.cookie);
    if (!csrfToken) {
      throw new Error(`${p} has cookie but no csrfToken`);
    }
    return {
      authType: 'cookie',
      cookie: data.cookie,
      csrfToken,
      ...(data.deviceUuid ? { deviceUuid: data.deviceUuid } : {}),
      ...(data.monarchClient ? { monarchClient: data.monarchClient } : {}),
      ...(data.clientVersion ? { clientVersion: data.clientVersion } : {}),
    };
  }

  if (data.token) {
    return data.token;
  }

  throw new Error(`${p} exists but has no token field (or cookie session)`);
}

/**
 * Build GraphQL request headers for proxy bearer tokens, legacy string tokens, or cookie+CSRF credentials.
 * @param {string|object} auth
 * @returns {Record<string, string>}
 */
export function buildAuthHeaders(auth) {
  if (auth && typeof auth === 'object' && auth.authType === 'proxy' && auth.proxyToken) {
    return {
      'Authorization': `Bearer ${auth.proxyToken}`,
      'Content-Type': 'application/json',
    };
  }

  if (typeof auth === 'string' && auth) {
    return {
      'Authorization': `Token ${auth}`,
      'Content-Type': 'application/json',
      'Client-Platform': 'web',
    };
  }

  if (auth && typeof auth === 'object' && auth.cookie && auth.csrfToken) {
    const headers = {
      'Cookie': auth.cookie,
      'x-csrftoken': auth.csrfToken,
      'Origin': 'https://app.monarch.com',
      'Referer': 'https://app.monarch.com/',
      'Content-Type': 'application/json',
      'accept': '*/*',
      'client-platform': 'web',
      'monarch-client': auth.monarchClient || 'monarch-core-web-app-noon',
    };
    if (auth.clientVersion) headers['monarch-client-version'] = auth.clientVersion;
    if (auth.deviceUuid) headers['device-uuid'] = auth.deviceUuid;
    return headers;
  }

  throw new Error('Invalid Monarch auth credentials');
}

/**
 * Get credential status info as a structured, redacted object.
 * @param {string} [tokenPath] - Override credential file path
 * @returns {{ source: string, authType?: string, token: string|null, valid?: boolean, endpoint?: string, csrfPresent?: boolean, capturedAt?: string, age?: string, path?: string }}
 */
export function tokenStatus(tokenPath) {
  if (process.env.MONARCH_PROXY_TOKEN) {
    return {
      source: 'MONARCH_PROXY_TOKEN environment variable',
      authType: 'proxy',
      valid: true,
      endpoint: process.env.MONARCH_API_URL || 'https://api.monarch.com/graphql',
      token: process.env.MONARCH_PROXY_TOKEN.substring(0, 8) + '...',
    };
  }

  if (process.env.MONARCH_TOKEN) {
    return {
      source: 'MONARCH_TOKEN environment variable',
      authType: 'token',
      valid: true,
      token: process.env.MONARCH_TOKEN.substring(0, 8) + '...',
    };
  }

  if (process.env.MONARCH_COOKIE) {
    const csrf = process.env.MONARCH_CSRF_TOKEN || extractCsrfFromCookie(process.env.MONARCH_COOKIE) || '';
    const csrfPresent = Boolean(csrf);
    return {
      source: 'MONARCH_COOKIE environment variable',
      authType: 'cookie',
      valid: csrfPresent,
      csrfPresent,
      token: csrfPresent ? `cookie (csrf ${csrf.substring(0, 8)}...)` : 'cookie (missing csrftoken)',
    };
  }

  const p = tokenPath ?? defaultTokenPath;

  if (!fs.existsSync(p)) {
    return { source: 'none', valid: false, token: null };
  }

  const data = readTokenFile(p);
  const age = Date.now() - new Date(data.capturedAt).getTime();
  const mins = Math.floor(age / 60000);
  const hours = Math.floor(mins / 60);
  const ageStr = Number.isFinite(hours)
    ? (hours > 0 ? `${hours}h ${mins % 60}m` : `${mins}m`)
    : 'unknown';

  if (data.cookie) {
    const csrf = data.csrfToken || extractCsrfFromCookie(data.cookie) || '';
    const csrfPresent = Boolean(csrf);
    return {
      source: data.source || 'unknown',
      authType: 'cookie',
      valid: csrfPresent,
      csrfPresent,
      token: csrfPresent ? `cookie (csrf ${csrf.substring(0, 8)}...)` : 'cookie (missing csrftoken)',
      capturedAt: data.capturedAt,
      age: ageStr,
      path: p,
    };
  }

  return {
    source: data.source || 'unknown',
    authType: 'token',
    valid: Boolean(data.token),
    token: (data.token || '').substring(0, 8) + '...',
    capturedAt: data.capturedAt,
    age: ageStr,
    path: p,
  };
}
