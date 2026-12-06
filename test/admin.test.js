import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, copyFile, stat, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { createApp } from '../src/app.js';
import { installAdminRoutes } from '../src/admin.js';
import { loadConfig } from '../src/config.js';
import { hashPassword } from '../src/security.js';
import { createSession } from '../src/phone-auth.js';
import { IssueStorage } from '../src/issue-storage.js';

if (existsSync('.env')) process.loadEnvFile('.env');
if (
  !process.env.TEST_DATABASE_URL ||
  process.env.TEST_DATABASE_URL === process.env.DATABASE_URL
)
  throw new Error('A separate TEST_DATABASE_URL is required');

test('superadmin workspace authorization, records, filters, media and sessions', async (t) => {
  const prisma = new PrismaClient({
    datasources: { db: { url: process.env.TEST_DATABASE_URL } },
  });
  const root = await mkdtemp(join(tmpdir(), 'nwash-admin-'));
  const storage = new IssueStorage(root);
  await storage.initialize();
  const key = randomUUID();
  const password = 'admin integration password';
  const admin = await prisma.user.create({
    data: {
      fullName: 'Admin Tester',
      email: `admin-${key}@example.com`,
      phoneNumber: `+97798${Date.now().toString().slice(-8)}`,
      passwordHash: await hashPassword(password),
    },
  });
  const ordinary = await prisma.user.create({
    data: {
      fullName: `Field Tester ${key}`,
      email: `field-${key}@example.com`,
      passwordHash: await hashPassword(password),
    },
  });
  const config = loadConfig({
    DATABASE_URL: process.env.TEST_DATABASE_URL,
    JWT_SECRET: 'admin-test-secret-value-with-at-least-32-bytes',
    SUPERADMIN_EMAILS: admin.email.toUpperCase(),
    ADMIN_COOKIE_SECURE: 'true',
  });
  const { app } = createApp({ prisma });
  await installAdminRoutes(app, prisma, config, storage);
  const server = await new Promise((resolve) => {
    const live = app.listen(0, '127.0.0.1', () => resolve(live));
  });
  const base = `http://127.0.0.1:${server.address().port}/admin`;
  let cookie;
  const request = (path, options = {}) =>
    fetch(`${base}${path}`, {
      ...options,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...options.headers },
    });
  const post = (path, body, headers = {}) =>
    request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const recordId = randomUUID();
  const attachmentId = randomUUID();
  const storageKey = `${randomUUID()}.jpg`;
  await copyFile('test/fixtures/photo.jpg', storage.pathFor(storageKey));
  const bytes = (await stat(storage.pathFor(storageKey))).size;
  const now = new Date();
  const data = {
    ownerId: ordinary.id,
    clientIssueId: key,
    description: `Leak observation ${key}`,
    clientCreatedAt: now,
    clientUpdatedAt: now,
    locationStatus: 'captured',
    locationSource: 'manual',
    latitude: 27.67272,
    longitude: 85.34395,
    accuracy: 10,
    locationTimestamp: BigInt(now.getTime()),
    fingerprint: 'a'.repeat(64),
  };
  await prisma.issue.create({
    data: {
      ...data,
      id: recordId,
      attachments: {
        create: {
          id: attachmentId,
          clientAttachmentId: 'photo-1',
          kind: 'photo',
          mimeType: 'image/jpeg',
          sizeBytes: bytes,
          sha256: 'b'.repeat(64),
          storageKey,
          createdAt: now,
        },
      },
    },
  });
  await prisma.issue.create({
    data: {
      ...data,
      ownerId: admin.id,
      clientIssueId: `text-${key}`,
      locationStatus: 'none',
      locationSource: null,
      latitude: null,
      longitude: null,
      accuracy: null,
      locationTimestamp: null,
      description: `Text observation ${key}`,
    },
  });
  try {
    await t.test(
      'serves the same-process shell with security headers and denies anonymous data',
      async () => {
        const shell = await request('/');
        assert.equal(shell.status, 200);
        assert.match(await shell.text(), /Uploaded records/);
        assert.match(
          shell.headers.get('content-security-policy'),
          /frame-ancestors 'none'/,
        );
        assert.equal((await request('/assets/styles.css')).status, 200);
        for (const path of [
          '/api/session',
          '/api/records',
          '/api/overview',
          `/api/records/${recordId}`,
          `/api/records/${recordId}/attachments/${attachmentId}`,
        ])
          assert.equal((await request(path)).status, 401);
      },
    );
    await t.test(
      'denies ordinary users, incorrect passwords, malformed JSON and cross-origin login',
      async () => {
        assert.equal(
          (await post('/api/login', { email: ordinary.email, password }))
            .status,
          401,
        );
        assert.equal(
          (await post('/api/login', { email: admin.email, password: 'wrong' }))
            .status,
          401,
        );
        assert.equal(
          (
            await post(
              '/api/login',
              { email: admin.email, password },
              { Origin: 'https://attacker.example' },
            )
          ).status,
          403,
        );
        assert.equal(
          (
            await request('/api/login', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: '{',
            })
          ).status,
          400,
        );
        const session = await createSession(prisma, admin, config);
        assert.equal(
          (
            await request('/api/records', {
              headers: { Cookie: `nwash_admin=${session.accessToken}` },
            })
          ).status,
          401,
        );
        assert.equal(
          (
            await request('/api/records', {
              headers: { Authorization: `Bearer ${session.accessToken}` },
            })
          ).status,
          401,
        );
      },
    );
    await t.test(
      'uses a secure HttpOnly cookie and supports admin accounts with phone and email',
      async () => {
        const login = await post('/api/login', {
          email: admin.email,
          password,
        });
        assert.equal(login.status, 200);
        const setCookie = login.headers.get('set-cookie');
        assert.match(setCookie, /HttpOnly/);
        assert.match(setCookie, /Secure/);
        assert.match(setCookie, /SameSite=Strict/);
        assert.match(setCookie, /Path=\/admin/);
        assert.equal((await login.json()).accessToken, undefined);
        cookie = setCookie.split(';')[0];
        const session = await request('/api/session');
        assert.equal(session.status, 200);
        assert.equal((await session.json()).user.email, admin.email);
      },
    );
    await t.test(
      'reads records across owners, searches submitters, filters and validates pagination',
      async () => {
        const result = await (await request(`/api/records?q=${key}`)).json();
        assert.equal(result.total, 2);
        assert.ok(
          result.records.some((record) => record.owner.id === ordinary.id),
        );
        assert.equal(result.records[0].fingerprint, undefined);
        assert.equal(result.records[0].owner.passwordHash, undefined);
        const photo = await (
          await request(
            `/api/records?q=${key}&media=photo&location=captured&period=7`,
          )
        ).json();
        assert.equal(photo.total, 1);
        assert.equal(photo.records[0].id, recordId);
        assert.match(
          photo.records[0].attachments[0].contentPath,
          /^\/admin\/api\/records\//,
        );
        assert.equal(photo.records[0].attachments[0].storageKey, undefined);
        assert.equal(
          (await (await request(`/api/records?q=${key}&media=audio`)).json())
            .total,
          0,
        );
        assert.equal(
          (
            await (
              await request(`/api/records?q=${key}&media=text&location=missing`)
            ).json()
          ).total,
          1,
        );
        assert.equal(
          (
            await (
              await request(
                `/api/records?q=${encodeURIComponent(ordinary.email)}`,
              )
            ).json()
          ).total,
          1,
        );
        assert.equal((await request('/api/records?page=0')).status, 400);
        assert.equal((await request('/api/records?media=video')).status, 400);
        assert.equal(
          (await request('/api/records?location=wrong')).status,
          400,
        );
        assert.equal((await request('/api/records?period=NaN')).status, 400);
        assert.equal((await request('/api/records?q=one&q=two')).status, 400);
        const overview = await (await request('/api/overview')).json();
        assert.ok(overview.records >= 2);
        assert.ok(overview.photos >= 1);
        assert.ok(overview.contributors >= 2);
        assert.equal((await request('/api/records/not-an-id')).status, 404);
      },
    );
    await t.test('analysis retry requires admin cookie, same origin, enabled AI and a retryable state', async () => {
      const path = `/api/records/${recordId}/analysis/retry`;
      assert.equal((await post(path, {}, { Cookie: '' })).status, 401);
      assert.equal((await post(path, {}, { Origin: 'https://other.example' })).status, 403);
      assert.equal((await post(path, {})).status, 503);
      config.aiEnabled = true;
      assert.equal((await post(path, {})).status, 409);
      await prisma.issue.update({ where: { id: recordId }, data: { analysisStatus: 'failed', analysisAttempts: 3, analysisError: 'AI_HTTP_429' } });
      assert.equal((await post(path, {})).status, 202);
      const row = await prisma.issue.findUnique({ where: { id: recordId } });
      assert.equal(row.analysisStatus, 'pending');
      assert.equal(row.analysisAttempts, 0);
      const detail = await (await request(`/api/records/${recordId}`)).json();
      assert.equal(detail.record.analysis.status, 'pending');
      assert.equal(detail.record.analysis.error, null);
      config.aiEnabled = false;
    });
    await t.test(
      'serves private original media with byte ranges and reports missing files',
      async () => {
        const detail = await (await request(`/api/records/${recordId}`)).json();
        assert.equal(detail.record.location.latitude, 27.67272);
        const path = `/api/records/${recordId}/attachments/${attachmentId}`;
        const image = await request(path);
        assert.equal(image.status, 200);
        assert.equal(image.headers.get('content-type'), 'image/jpeg');
        assert.equal((await image.arrayBuffer()).byteLength, bytes);
        assert.match(image.headers.get('cache-control'), /no-store/);
        const range = await request(path, { headers: { Range: 'bytes=0-9' } });
        assert.equal(range.status, 206);
        assert.equal((await range.arrayBuffer()).byteLength, 10);
        assert.equal(
          (await request(path, { headers: { Range: `bytes=${bytes + 10}-` } }))
            .status,
          416,
        );
        assert.equal(
          (
            await request(
              `/api/records/${randomUUID()}/attachments/${attachmentId}`,
            )
          ).status,
          404,
        );
        await rm(storage.pathFor(storageKey));
        assert.equal((await request(path)).status, 503);
      },
    );
    await t.test(
      'revokes access when allowlist changes, account is disabled or user logs out',
      async () => {
        config.superadminEmails = [];
        assert.equal((await request('/api/records')).status, 403);
        config.superadminEmails = [admin.email];
        await prisma.user.update({
          where: { id: admin.id },
          data: { disabledAt: new Date() },
        });
        assert.equal((await request('/api/session')).status, 401);
        await prisma.user.update({
          where: { id: admin.id },
          data: { disabledAt: null },
        });
        assert.equal((await post('/api/logout', {})).status, 200);
        assert.equal((await request('/api/session')).status, 401);
      },
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await prisma.user.deleteMany({
      where: { id: { in: [admin.id, ordinary.id] } },
    });
    await prisma.$disconnect();
    await rm(root, { recursive: true, force: true });
  }
});
