import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { loadEnvConfig } from '@next/env';
import { eq, inArray } from 'drizzle-orm';
import { users, accounts } from './schema';

loadEnvConfig(process.cwd());

// Exercise the real OAuth routes, state cookies, allowlist, and database hooks.
// Only the external provider is simulated. Never send credentials to Google.
test('first Google sign-in requires a verified address on the allowlist', async () => {
  const base = 'http://localhost:3000';
  const allowed = `allowed-${randomUUID()}@example.invalid`;
  const stranger = `other-${randomUUID()}@example.invalid`;
  Object.assign(process.env, {
    BETTER_AUTH_URL: base, ALLOWED_EMAILS: allowed,
    GOOGLE_CLIENT_ID: 'test-only', GOOGLE_CLIENT_SECRET: 'test-only',
  });
  const { db, databaseClient } = await import('./index');
  try {
    const { auth } = await import('../lib/auth');
    const { socialProviders } = await auth.$context;
    assert.ok(Array.isArray(socialProviders));
    const google = socialProviders.find(p => p.id === 'google');
    assert.ok(google);
    google.validateAuthorizationCode = async () => ({ accessToken: 'test-only' });

    const login = async (email: string, emailVerified: boolean) => {
      google.getUserInfo = async () => ({
        user: { name: 'Test user', email, emailVerified }, data: { sub: email },
      });
      const response = await auth.handler(new Request(base + '/api/auth/sign-in/social', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ provider: 'google', callbackURL: '/cut-list' }),
      }));
      assert.equal(response.status, 200);
      const state = new URL((await response.json()).url).searchParams.get('state');
      assert.ok(state);
      const callback = new URL('/api/auth/callback/google', base);
      callback.searchParams.set('code', 'test-only');
      callback.searchParams.set('state', state);
      const result = await auth.handler(new Request(callback, {
        headers: { Cookie: response.headers.getSetCookie().map(c => c.split(';')[0]).join('; ') },
      }));
      assert.equal(result.status, 302);
      const destination = new URL(result.headers.get('Location')!, base);
      if (destination.pathname === '/cut-list') {
        assert.ok(result.headers.getSetCookie().some(cookie => cookie.includes('session_token=')));
      }
      return destination.pathname;
    };

    assert.equal(await login(stranger, true), '/auth-error');
    assert.equal(await login(allowed, false), '/auth-error');
    const matchingUsers = () => db.select().from(users).where(inArray(users.email, [allowed, stranger]));
    assert.deepEqual(await matchingUsers(), []);
    assert.equal(await login(allowed, true), '/cut-list');
    assert.equal(await login(allowed, true), '/cut-list');
    const rows = await matchingUsers();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].email, allowed);
    assert.equal(rows[0].emailVerified, true);
    const linked = await db.select().from(accounts).where(eq(accounts.userId, rows[0].id));
    assert.deepEqual(linked.map(a => a.providerId), ['google']);
  } finally {
    await db.delete(users).where(inArray(users.email, [allowed, stranger]));
    await databaseClient.end();
  }
});
