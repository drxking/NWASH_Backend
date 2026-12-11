import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { createApp } from '../src/app.js';
import { installAuthRoutes } from '../src/auth.js';
import { installAdminRoutes } from '../src/admin.js';
import { installIssueRoutes } from '../src/issues.js';
import { installApiFallback } from '../src/http.js';
import { createSession } from '../src/phone-auth.js';
import { hashPassword } from '../src/security.js';
import { loadConfig } from '../src/config.js';
import { IssueStorage } from '../src/issue-storage.js';

if (process.getBuiltinModule('fs').existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.TEST_DATABASE_URL;
assert.ok(url && url !== process.env.DATABASE_URL);

test('approval sessions, admin review, uploads, retries and commit races', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const root = await mkdtemp(join(tmpdir(), 'approval-'));
  const storage = new IssueStorage(root);
  await storage.initialize();
  const password = 'approval test password';
  const admin = await db.user.create({ data: { fullName: 'Reviewer', email: `${randomUUID()}@example.com`, passwordHash: await hashPassword(password) } });
  const config = loadConfig({ DATABASE_URL: url, JWT_SECRET: 'approval-tests-secret-at-least-32-bytes', SUPERADMIN_EMAILS: admin.email });
  const { app } = createApp({ prisma: db });
  await installAuthRoutes(app, db, config);
  installIssueRoutes(app, db, { ...config, uploadIpLimit: 1000, uploadUserLimit: 1000 }, storage);
  await installAdminRoutes(app, db, config, storage);
  installApiFallback(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie;
  let user;
  const request = (path, method = 'GET', body, headers = {}) => fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const review = (approvalStatus, reason = 'Reviewed profile') => request(`/admin/api/users/${user.id}/approval`, 'PATCH', { approvalStatus, reason }, { Cookie: cookie });
  const profile = { fullName: 'Field Contributor', phoneNumber: '+9779861234567', address: 'Lalitpur', device: { platform: 'android', identifierType: 'android_id', identifier: '1234567890abcdef' } };
  const meta = () => ({ clientIssueId: randomUUID(), clientCreatedAt: '2026-11-20T00:00:00.000Z', clientUpdatedAt: '2026-11-20T00:00:00.000Z', description: 'Water leak', locationStatus: 'none', attachments: [] });
  let accessToken;
  const upload = (metadata) => {
    const form = new FormData(); form.append('metadata', JSON.stringify(metadata));
    return fetch(base + '/api/v1/issues', { method: 'POST', headers: { Authorization: `Bearer ${accessToken}`, 'Idempotency-Key': metadata.clientIssueId }, body: form });
  };
  const assertNoFiles = async () => {
    assert.deepEqual(await readdir(storage.stagingDir), []);
    assert.deepEqual(await readdir(storage.objectsDir), []);
  };
  try {
    const injected = await request('/api/v1/auth/signup', 'POST', { ...profile, approvalStatus: 'approved' });
    assert.equal(injected.status, 400);
    const signup = await request('/api/v1/auth/signup', 'POST', profile);
    assert.equal(signup.status, 201);
    const enrolled = await signup.json(); user = enrolled.user; accessToken = enrolled.accessToken;
    assert.equal(user.approvalStatus, 'pending');
    assert.ok(enrolled.refreshToken);
    const firstLoginAt = (await db.user.findUnique({ where: { id: user.id }, select: { lastLoginAt: true } })).lastLoginAt;
    assert.ok(firstLoginAt);
    const binding = await db.deviceBinding.findFirst({ where: { userId: user.id } });
    // Before multipart parsing: even malformed requests get approval denial, with no writes.
    const denied = await fetch(base + '/api/v1/issues', { method: 'POST', headers: { Authorization: `Bearer ${accessToken}` }, body: 'invalid multipart' });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await denied.json(), { code: 'ACCOUNT_NOT_APPROVED', message: 'This account is not approved to upload records.', approvalStatus: 'pending' });
    assert.equal(await db.issue.count({ where: { ownerId: user.id } }), 0);
    await assertNoFiles();
    for (const path of ['/admin/api/users', `/admin/api/users/${user.id}/approval`]) {
      assert.equal((await request(path, path.endsWith('approval') ? 'PATCH' : 'GET', path.endsWith('approval') ? { approvalStatus: 'approved' } : undefined)).status, 401);
      assert.equal((await request(path, 'GET', undefined, { Authorization: `Bearer ${accessToken}` })).status, 401);
    }
    // A valid admin-audience session still needs the allowlisted role on each request.
    const ordinaryAdminAudience = await createSession(db, await db.user.findUnique({ where: { id: user.id } }), { ...config, jwtAudience: `${config.jwtAudience}:superadmin` });
    const nonAdminCookie = { Cookie: `nwash_admin=${ordinaryAdminAudience.accessToken}` };
    assert.equal((await request('/admin/api/users', 'GET', undefined, nonAdminCookie)).status, 403);
    assert.equal((await request(`/admin/api/users/${user.id}/approval`, 'PATCH', { approvalStatus: 'approved' }, nonAdminCookie)).status, 403);
    const login = await request('/admin/api/login', 'POST', { email: admin.email, password });
    cookie = login.headers.get('set-cookie').split(';')[0];
    const listing = await request('/admin/api/users?approvalStatus=pending&limit=1', 'GET', undefined, { Cookie: cookie });
    assert.equal(listing.status, 200);
    const listed = await listing.json();
    assert.equal(listed.users.length, 1);
    assert.equal(listed.users[0].approvalStatus, 'pending');
    assert.ok(listed.summary.total >= 2);
    assert.ok(listed.summary.pending >= 1);
    const contributor = (await (await request('/admin/api/users?approvalStatus=pending&limit=100', 'GET', undefined, { Cookie: cookie })).json()).users.find(item => item.id === user.id);
    assert.equal(contributor.totalIssues, 0);
    assert.ok(contributor.lastLoginAt);
    assert.ok(!JSON.stringify(listed).match(/refreshHash|passwordHash|identifierHmac|devices/));
    assert.equal((await request('/admin/api/users?cursor=garbage', 'GET', undefined, { Cookie: cookie })).status, 400);
    assert.equal((await request('/admin/api/users?approvalStatus=bad', 'GET', undefined, { Cookie: cookie })).status, 400);
    for (const body of [{ approvalStatus: 'pending' }, { approvalStatus: 'approved', role: 'admin' }, { approvalStatus: 'approved', reason: 'x'.repeat(2001) }])
      assert.equal((await request(`/admin/api/users/${user.id}/approval`, 'PATCH', body, { Cookie: cookie })).status, 400);
    assert.equal((await request(`/admin/api/users/${randomUUID()}/approval`, 'PATCH', { approvalStatus: 'approved' }, { Cookie: cookie })).status, 404);
    const approved = await review('approved');
    assert.equal(approved.status, 200);
    const reviewed = (await approved.json()).user;
    assert.equal(reviewed.approvalUpdatedBy, admin.id);
    assert.ok(reviewed.approvalUpdatedAt);
    const audit = await db.approvalAudit.findFirst({ where: { targetId: user.id } });
    assert.equal(audit.actorId, admin.id); assert.equal(audit.oldStatus, 'pending'); assert.equal(audit.newStatus, 'approved');
    assert.equal(audit.reason, 'Reviewed profile'); assert.equal(audit.requestId, approved.headers.get('x-request-id'));
    const phoneLogin = { phoneNumber: profile.phoneNumber, device: profile.device };
    assert.equal((await (await request('/api/v1/auth/login', 'POST', phoneLogin)).json()).user.approvalStatus, 'approved');
    const loginAtBeforeRefresh = (await db.user.findUnique({ where: { id: user.id }, select: { lastLoginAt: true } })).lastLoginAt;
    assert.ok(loginAtBeforeRefresh >= firstLoginAt);
    const refreshed = await (await request('/api/v1/auth/refresh', 'POST', { refreshToken: enrolled.refreshToken })).json();
    assert.equal(refreshed.user.approvalStatus, 'approved');
    assert.equal((await db.user.findUnique({ where: { id: user.id }, select: { lastLoginAt: true } })).lastLoginAt.getTime(), loginAtBeforeRefresh.getTime());
    accessToken = refreshed.accessToken;
    const record = meta();
    const first = await upload(record); assert.equal(first.status, 201);
    const issue = (await first.json()).issue;
    const activity = (await (await request('/admin/api/users?approvalStatus=approved&limit=100', 'GET', undefined, { Cookie: cookie })).json()).users.find(item => item.id === user.id);
    assert.equal(activity.totalIssues, 1);
    const retry = await upload(record); assert.equal(retry.status, 200); assert.equal((await retry.json()).issue.id, issue.id);
    await review('rejected', 'Needs verification');
    const blocked = await upload(record); assert.equal(blocked.status, 403); assert.equal((await blocked.json()).approvalStatus, 'rejected');
    assert.equal((await (await request('/api/v1/auth/login', 'POST', phoneLogin)).json()).user.approvalStatus, 'rejected');
    const rejectedSession = await (await request('/api/v1/auth/refresh', 'POST', { refreshToken: refreshed.refreshToken })).json();
    assert.equal(rejectedSession.user.approvalStatus, 'rejected');
    accessToken = rejectedSession.accessToken;
    assert.equal((await (await request('/api/v1/auth/me', 'GET', undefined, { Authorization: `Bearer ${accessToken}` })).json()).user.approvalStatus, 'rejected');
    assert.equal((await request(`/api/v1/issues/${issue.id}`, 'GET', undefined, { Authorization: `Bearer ${accessToken}` })).status, 200);
    await review('approved');
    // Reject after file promotion but before final authorization/commit.
    storage.beforeCommit = async () => { assert.equal((await review('rejected', 'Rejected during upload')).status, 200); };
    const racing = meta();
    racing.attachments = [{ clientAttachmentId: 'photo', kind: 'photo', createdAt: racing.clientCreatedAt }];
    const form = new FormData(); form.append('metadata', JSON.stringify(racing));
    form.append('media:photo', new Blob([await readFile('test/fixtures/photo.jpg')], { type: 'image/jpeg' }), 'photo.jpg');
    const raced = await fetch(base + '/api/v1/issues', { method: 'POST', headers: { Authorization: `Bearer ${accessToken}`, 'Idempotency-Key': racing.clientIssueId }, body: form });
    assert.equal(raced.status, 403); assert.equal((await raced.json()).approvalStatus, 'rejected');
    assert.equal(await db.issue.count({ where: { ownerId: user.id } }), 1);
    assert.equal(await db.attachment.count({ where: { issue: { ownerId: user.id } } }), 0);
    await assertNoFiles();
    storage.beforeCommit = async () => {};
    await review('approved');
    assert.equal((await upload(racing)).status, 400); // Missing media, no consumed idempotency key.
    assert.equal((await upload({ ...racing, attachments: [] })).status, 201);
    assert.equal((await db.issue.findUnique({ where: { id: issue.id } })).ownerId, user.id);
    assert.equal((await db.deviceBinding.findUnique({ where: { id: binding.id } })).identifierHmac, binding.identifierHmac);
    await db.user.update({ where: { id: user.id }, data: { disabledAt: new Date() } });
    assert.equal((await upload(meta())).status, 401);
    // Throttling uses standard Retry-After semantics.
    let throttled;
    for (let i = 0; i < 125; i++) {
      const response = await request('/admin/api/users?limit=1', 'GET', undefined, { Cookie: cookie });
      if (response.status === 429) { throttled = response; break; }
    }
    assert.ok(Number(throttled?.headers.get('retry-after')) > 0);
    // Retired/unknown ingestion routes remain unavailable.
    for (const route of ['/api/v1/reports', '/api/v1/issues/bulk', '/api/v1/issues/restore'])
      assert.equal((await request(route, 'POST', {}, { Authorization: `Bearer ${accessToken}` })).status, 404);
  } finally {
    await new Promise(r => server.close(r));
    await db.approvalAudit.deleteMany({ where: { actorId: admin.id } });
    await db.user.deleteMany({ where: { id: { in: [admin.id, ...(user ? [user.id] : [])] } } });
    await db.$disconnect(); await rm(root, { recursive: true, force: true });
  }
});
