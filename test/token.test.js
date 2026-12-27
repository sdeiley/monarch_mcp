import { describe, it, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_TOKEN_PATH = path.join(__dirname, 'fixtures', 'test-token.json');

describe('token module', () => {
  let token;
  let savedEnv;

  before(async () => {
    token = await import('../src/token.js');
  });

  afterEach(() => {
    // Restore env
    if (savedEnv !== undefined) {
      process.env.MONARCH_TOKEN = savedEnv;
    } else {
      delete process.env.MONARCH_TOKEN;
    }
    delete process.env.MONARCH_PROXY_TOKEN;
    delete process.env.MONARCH_API_URL;
    delete process.env.MONARCH_COOKIE;
    delete process.env.MONARCH_CSRF_TOKEN;
    // Clean up fixture token file
    if (fs.existsSync(FIXTURE_TOKEN_PATH)) {
      fs.unlinkSync(FIXTURE_TOKEN_PATH);
    }
  });

  describe('loadToken', () => {
    it('returns MONARCH_TOKEN env var when set', () => {
      savedEnv = process.env.MONARCH_TOKEN;
      process.env.MONARCH_TOKEN = 'env-token-123';
      assert.equal(token.loadToken(FIXTURE_TOKEN_PATH), 'env-token-123');
    });

    it('reads token from JSON file at tokenPath', () => {
      savedEnv = process.env.MONARCH_TOKEN;
      delete process.env.MONARCH_TOKEN;
      fs.writeFileSync(FIXTURE_TOKEN_PATH, JSON.stringify({ token: 'file-token-456' }));
      assert.equal(token.loadToken(FIXTURE_TOKEN_PATH), 'file-token-456');
    });

    it('env var takes priority over file', () => {
      savedEnv = process.env.MONARCH_TOKEN;
      process.env.MONARCH_TOKEN = 'env-wins';
      fs.writeFileSync(FIXTURE_TOKEN_PATH, JSON.stringify({ token: 'file-loses' }));
      assert.equal(token.loadToken(FIXTURE_TOKEN_PATH), 'env-wins');
    });

    it('throws when no env var and no file exists', () => {
      savedEnv = process.env.MONARCH_TOKEN;
      delete process.env.MONARCH_TOKEN;
      assert.throws(
        () => token.loadToken('/nonexistent/path/token.json'),
        /No auth token found/
      );
    });

    it('throws when file exists but has no token field', () => {
      savedEnv = process.env.MONARCH_TOKEN;
      delete process.env.MONARCH_TOKEN;
      fs.writeFileSync(FIXTURE_TOKEN_PATH, JSON.stringify({ source: 'test' }));
      assert.throws(
        () => token.loadToken(FIXTURE_TOKEN_PATH),
        /no token field/
      );
    });
  });

  describe('tokenStatus', () => {
    it('returns source MONARCH_TOKEN when env var set', () => {
      savedEnv = process.env.MONARCH_TOKEN;
      process.env.MONARCH_TOKEN = 'abcdefghijklmnop';
      const status = token.tokenStatus(FIXTURE_TOKEN_PATH);
      assert.equal(status.source, 'MONARCH_TOKEN environment variable');
      assert.ok(status.token.startsWith('abcdefgh'));
    });

    it('returns source none when neither env var nor file exists', () => {
      savedEnv = process.env.MONARCH_TOKEN;
      delete process.env.MONARCH_TOKEN;
      const status = token.tokenStatus('/nonexistent/path/token.json');
      assert.equal(status.source, 'none');
      assert.equal(status.token, null);
    });

    it('masks cookie session without exposing sessionid', () => {
      savedEnv = process.env.MONARCH_TOKEN;
      delete process.env.MONARCH_TOKEN;
      fs.writeFileSync(FIXTURE_TOKEN_PATH, JSON.stringify({
        authType: 'cookie',
        cookie: 'sessionid=secret999; csrftoken=csrf12345678',
        csrfToken: 'csrf12345678',
        capturedAt: new Date().toISOString(),
        source: 'chrome-extension',
      }));
      const status = token.tokenStatus(FIXTURE_TOKEN_PATH);
      assert.equal(status.authType, 'cookie');
      assert.equal(status.valid, true);
      assert.equal(status.csrfPresent, true);
      assert.equal(status.token, 'cookie (csrf csrf1234...)');
      assert.ok(!status.token.includes('secret999'));
    });

    it('reports valid:false and csrfPresent:false when MONARCH_COOKIE lacks csrftoken', () => {
      savedEnv = process.env.MONARCH_TOKEN;
      delete process.env.MONARCH_TOKEN;
      process.env.MONARCH_COOKIE = '__proxy_placeholder__';
      const status = token.tokenStatus(FIXTURE_TOKEN_PATH);
      assert.equal(status.authType, 'cookie');
      assert.equal(status.valid, false);
      assert.equal(status.csrfPresent, false);
    });

    it('sanitizes malformed credential file JSON without leaking raw contents', () => {
      savedEnv = process.env.MONARCH_TOKEN;
      delete process.env.MONARCH_TOKEN;
      fs.writeFileSync(FIXTURE_TOKEN_PATH, '{"cookie":"sessionid=TOP_SECRET_LEAK_XYZ"');
      assert.throws(
        () => token.loadToken(FIXTURE_TOKEN_PATH),
        (err) => /Invalid JSON in credential file/.test(err.message) && !err.message.includes('TOP_SECRET_LEAK_XYZ')
      );
      assert.throws(
        () => token.tokenStatus(FIXTURE_TOKEN_PATH),
        (err) => /Invalid JSON in credential file/.test(err.message) && !err.message.includes('TOP_SECRET_LEAK_XYZ')
      );
    });
  });

  describe('cookie session & buildAuthHeaders', () => {
    it('loads cookie session file and builds Cookie + x-csrftoken headers', () => {
      savedEnv = process.env.MONARCH_TOKEN;
      delete process.env.MONARCH_TOKEN;
      fs.writeFileSync(FIXTURE_TOKEN_PATH, JSON.stringify({
        authType: 'cookie',
        cookie: 'sessionid=s1; csrftoken=c1',
        deviceUuid: 'dev-42',
        clientVersion: '1.0.0',
      }));

      const auth = token.loadToken(FIXTURE_TOKEN_PATH);
      assert.equal(auth.authType, 'cookie');
      assert.equal(auth.csrfToken, 'c1');

      const headers = token.buildAuthHeaders(auth);
      assert.equal(headers.Cookie, 'sessionid=s1; csrftoken=c1');
      assert.equal(headers['x-csrftoken'], 'c1');
      assert.equal(headers.Origin, 'https://app.monarch.com');
      assert.equal(headers.Referer, 'https://app.monarch.com/');
      assert.equal(headers['device-uuid'], 'dev-42');
      assert.equal(headers['monarch-client-version'], '1.0.0');
      assert.equal(headers.Authorization, undefined);
    });

    it('loads MONARCH_COOKIE env var when set', () => {
      savedEnv = process.env.MONARCH_TOKEN;
      delete process.env.MONARCH_TOKEN;
      process.env.MONARCH_COOKIE = 'sessionid=s2; csrftoken=c2';
      const auth = token.loadToken(FIXTURE_TOKEN_PATH);
      assert.equal(auth.authType, 'cookie');
      assert.equal(auth.csrfToken, 'c2');
    });

    it('loads MONARCH_PROXY_TOKEN with highest priority and builds Bearer header', () => {
      savedEnv = process.env.MONARCH_TOKEN;
      process.env.MONARCH_TOKEN = 'legacy-loses';
      process.env.MONARCH_COOKIE = 'sessionid=s2; csrftoken=c2';
      process.env.MONARCH_PROXY_TOKEN = 'proxy-token-abcdef123456';
      process.env.MONARCH_API_URL = 'https://proxy.example.run.app/graphql';

      const auth = token.loadToken(FIXTURE_TOKEN_PATH);
      assert.deepEqual(auth, { authType: 'proxy', proxyToken: 'proxy-token-abcdef123456' });

      const headers = token.buildAuthHeaders(auth);
      assert.equal(headers.Authorization, 'Bearer proxy-token-abcdef123456');
      assert.equal(headers['Content-Type'], 'application/json');
      assert.equal(headers.Cookie, undefined);

      const status = token.tokenStatus(FIXTURE_TOKEN_PATH);
      assert.equal(status.source, 'MONARCH_PROXY_TOKEN environment variable');
      assert.equal(status.authType, 'proxy');
      assert.equal(status.valid, true);
      assert.equal(status.endpoint, 'https://proxy.example.run.app/graphql');
      assert.equal(status.token, 'proxy-to...');
      assert.ok(!status.token.includes('abcdef123456'));
    });
  });
});
