import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../src/config.js';

test('admin cookie security defaults and explicit HTTP override', () => {
  const base = { DATABASE_URL: 'postgresql://unused/test', JWT_SECRET: 'a'.repeat(32) };
  const cookieSecure = (env) => loadConfig({ ...base, ...env }).adminCookieSecure;

  assert.equal(cookieSecure({ NODE_ENV: 'production' }), true);
  assert.equal(cookieSecure({ NODE_ENV: 'production', ADMIN_COOKIE_SECURE: 'true' }), true);
  assert.equal(cookieSecure({ NODE_ENV: 'production', ADMIN_COOKIE_SECURE: 'false' }), false);
  assert.equal(cookieSecure({ NODE_ENV: 'production', ADMIN_COOKIE_SECURE: '' }), true);
  assert.equal(cookieSecure({ NODE_ENV: 'production', ADMIN_COOKIE_SECURE: 'typo' }), true);
  assert.equal(cookieSecure({ NODE_ENV: 'development' }), false);
  assert.equal(cookieSecure({ NODE_ENV: 'development', ADMIN_COOKIE_SECURE: 'true' }), true);
});
