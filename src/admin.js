import { installAdminUserRoutes } from './admin-users.js';
import express from 'express';
import argon2 from 'argon2';
import { fileURLToPath } from 'node:url';
import { stat } from 'node:fs/promises';
import { authenticate } from './auth.js';
import { createSession } from './phone-auth.js';
import { hashPassword, normalizeEmail } from './security.js';
import { RateLimiter } from './rate-limit.js';
import { issueResponse } from './issue-contract.js';
import { logServerError, sendError } from './http.js';

const cookieName = 'nwash_admin';
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ownerSelect = {
  id: true,
  fullName: true,
  email: true,
  phoneNumber: true,
  address: true,
};
const include = {
  owner: { select: ownerSelect },
  attachments: { orderBy: { clientAttachmentId: 'asc' } },
};
const publicRecord = (row) => {
  const record = issueResponse(row);
  return {
    ...record,
    owner: row.owner,
    attachments: record.attachments.map((item) => ({
      ...item,
      contentPath: `/admin/api/records/${row.id}/attachments/${item.id}`,
    })),
  };
};

export async function installAdminRoutes(app, prisma, config, storage) {
  const router = express.Router();
  const limiter = new RateLimiter();
  const dummyHash = await hashPassword('admin-missing-account-dummy-password');
  // A separate audience prevents mobile access tokens from becoming admin sessions.
  const adminConfig = {
    ...config,
    jwtAudience: `${config.jwtAudience}:superadmin`,
  };
  const auth = authenticate(prisma, adminConfig);
  const cookieOptions = {
    httpOnly: true,
    secure: config.adminCookieSecure,
    sameSite: 'strict',
    path: '/admin',
  };
  const allowed = (email) =>
    Boolean(email && config.superadminEmails?.includes(email.toLowerCase()));
  router.use((_req, res, next) => {
    res.set({
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    });
    next();
  });
  router.use('/api', (req, res, next) => {
    // State changes are same-origin JSON requests. Cross-site forms cannot submit them.
    if (
      req.method !== 'GET' &&
      (!req.is('application/json') ||
        (req.get('Origin') &&
          req.get('Origin') !== `${req.protocol}://${req.get('host')}`))
    ) {
      return res
        .status(403)
        .json({ error: { message: 'Same-origin JSON request required.' } });
    }
    next();
  });
  router.use('/api', express.json({ limit: '16kb' }));
  router.post('/api/login', async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    const retry = limiter.check(`admin:${req.ip}`, 10, 15 * 60 * 1000);
    const emailRetry = email
      ? limiter.check(`admin-email:${email}`, 5, 15 * 60 * 1000)
      : 0;
    if (retry || emailRetry)
      return sendError(res, 'RATE_LIMITED', [], Math.max(retry, emailRetry));
    if (
      !email ||
      typeof req.body?.password !== 'string' ||
      !req.body.password.length ||
      req.body.password.length > 128
    )
      return sendError(res, 'INVALID_CREDENTIALS');
    try {
      const user = allowed(email)
        ? await prisma.user.findUnique({ where: { email } })
        : null;
      const valid = await argon2.verify(
        user?.passwordHash || dummyHash,
        req.body.password,
      );
      if (!user || user.disabledAt || !valid)
        return sendError(res, 'INVALID_CREDENTIALS');
      const session = await createSession(prisma, user, adminConfig);
      res.cookie(cookieName, session.accessToken, {
        ...cookieOptions,
        maxAge: session.expiresIn * 1000,
      });
      return res.json({ user: session.user });
    } catch (error) {
      logServerError(req, error?.code || 'INTERNAL_ERROR');
      return sendError(res, 'INTERNAL_ERROR');
    }
  });
  router.use('/api', (req, res, next) => {
    const cookie = req.headers.cookie
      ?.split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${cookieName}=`));
    // Ignore bearer headers: the admin browser only accepts its own HttpOnly cookie.
    req.headers.authorization = cookie
      ? `Bearer ${cookie.slice(cookieName.length + 1)}`
      : undefined;
    return auth(req, res, next);
  });
  router.use('/api', async (req, res, next) => {
    // Phone profiles omit email from the mobile publicUser shape.
    const user = await prisma.user.findUnique({
      where: { id: req.authUser.id },
      select: { email: true },
    });
    if (!allowed(user?.email))
      return res
        .status(403)
        .json({ error: { message: 'Superadmin access required.' } });
    req.authUser = { ...req.authUser, email: user.email };
    next();
  });
  installAdminUserRoutes(router, prisma, limiter);
  router.get('/api/session', (req, res) => res.json({ user: req.authUser }));
  router.post('/api/logout', async (req, res) => {
    await prisma.authSession.update({
      where: { id: req.authSession.id },
      data: { revokedAt: new Date() },
    });
    res.clearCookie(cookieName, cookieOptions);
    res.json({ ok: true });
  });
  router.get('/api/overview', async (_req, res) => {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const [records, todayRecords, photos, audio, located, contributors] =
      await Promise.all([
        prisma.issue.count(),
        prisma.issue.count({ where: { receivedAt: { gte: today } } }),
        prisma.attachment.count({ where: { kind: 'photo' } }),
        prisma.attachment.count({ where: { kind: 'audio' } }),
        prisma.issue.count({ where: { locationStatus: 'captured' } }),
        prisma.user.count({ where: { issues: { some: {} } } }),
      ]);
    res.json({ records, todayRecords, photos, audio, located, contributors });
  });
  router.get('/api/records', async (req, res) => {
    const page = Number(req.query.page ?? 1);
    const q = req.query.q ?? '';
    const media = req.query.media ?? 'all';
    const location = req.query.location ?? 'all';
    const period = req.query.period ?? 'all';
    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      page > 100000 ||
      typeof q !== 'string' ||
      q.length > 200 ||
      !['all', 'photo', 'audio', 'text'].includes(media) ||
      !['all', 'captured', 'missing'].includes(location) ||
      !['all', '7', '30', '90'].includes(period)
    )
      return sendError(res, 'VALIDATION_ERROR');
    const where = {
      ...(q
        ? {
            OR: [
              { description: { contains: q, mode: 'insensitive' } },
              { clientIssueId: { contains: q, mode: 'insensitive' } },
              { owner: { fullName: { contains: q, mode: 'insensitive' } } },
              { owner: { email: { contains: q, mode: 'insensitive' } } },
              { owner: { phoneNumber: { contains: q } } },
              ...(uuid.test(q) ? [{ id: q }] : []),
            ],
          }
        : {}),
      ...(media === 'text'
        ? { attachments: { none: {} } }
        : media !== 'all'
          ? { attachments: { some: { kind: media } } }
          : {}),
      ...(location === 'captured'
        ? { locationStatus: 'captured' }
        : location === 'missing'
          ? { locationStatus: { not: 'captured' } }
          : {}),
      ...(period !== 'all'
        ? {
            receivedAt: {
              gte: new Date(Date.now() - Number(period) * 86400000),
            },
          }
        : {}),
    };
    const [total, rows] = await prisma.$transaction([
      prisma.issue.count({ where }),
      prisma.issue.findMany({
        where,
        include,
        orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * 20,
        take: 20,
      }),
    ]);
    res.json({ records: rows.map(publicRecord), total, page, pageSize: 20 });
  });
  router.get('/api/records/:id', async (req, res) => {
    if (!uuid.test(req.params.id)) return sendError(res, 'NOT_FOUND');
    const row = await prisma.issue.findUnique({
      where: { id: req.params.id },
      include,
    });
    if (!row) return sendError(res, 'NOT_FOUND');
    res.json({ record: publicRecord(row) });
  });
  router.post('/api/records/:id/analysis/retry', async (req, res) => {
    if (!uuid.test(req.params.id)) return sendError(res, 'NOT_FOUND');
    if (!config.aiEnabled) return sendError(res, 'SERVICE_UNAVAILABLE');
    const retry = limiter.check(`analysis:${req.authUser.id}`, 10, 60000);
    if (retry) return sendError(res, 'RATE_LIMITED', [], retry);
    const row = await prisma.issue.findUnique({ where: { id: req.params.id }, select: { analysisStatus: true } });
    if (!row) return sendError(res, 'NOT_FOUND');
    const updated = await prisma.issue.updateMany({
      where: { id: req.params.id, analysisStatus: { in: ['failed', 'partial'] } },
      data: { analysisStatus: 'pending', analysisAttempts: 0, analysisNextAt: new Date(), analysisLease: null, analysisError: null },
    });
    if (!updated.count) return res.status(409).json({ error: { message: 'Only failed or partial analyses can be retried.' } });
    res.status(202).json({ status: 'pending' });
  });
  router.get('/api/records/:id/attachments/:attachmentId', async (req, res) => {
    if (!uuid.test(req.params.id) || !uuid.test(req.params.attachmentId))
      return sendError(res, 'NOT_FOUND');
    const item = await prisma.attachment.findFirst({
      where: { id: req.params.attachmentId, issueId: req.params.id },
    });
    if (!item) return sendError(res, 'NOT_FOUND');
    const path = storage.pathFor(item.storageKey);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile() || info.size !== item.sizeBytes)
      return sendError(res, 'SERVICE_UNAVAILABLE');
    res.type(item.mimeType);
    res.set(
      'Content-Disposition',
      `inline; filename="${item.id}.${item.storageKey.split('.').at(-1)}"`,
    );
    res.sendFile(path, { cacheControl: false, acceptRanges: true }, (error) => {
      if (error && !res.headersSent) {
        if (error.status === 416) {
          res.status(416).end();
          return;
        }
        sendError(res, 'SERVICE_UNAVAILABLE');
      } else if (error) res.destroy();
    });
  });
  router.use('/api', (_req, res) => sendError(res, 'NOT_FOUND'));
  const directory = fileURLToPath(new URL('./admin/', import.meta.url));
  router.get(['/', '/login'], (_req, res) =>
    res.sendFile(`${directory}index.html`),
  );
  router.use(
    '/assets',
    express.static(directory, { index: false, dotfiles: 'deny' }),
  );
  router.use((error, req, res, _next) => {
    if (res.headersSent) return res.destroy();
    if (
      error.type === 'entity.parse.failed' ||
      error.type === 'entity.too.large'
    )
      return sendError(res, 'VALIDATION_ERROR');
    logServerError(req, error?.code || 'INTERNAL_ERROR');
    sendError(res, 'INTERNAL_ERROR');
  });
  app.get('/', (_req, res) => res.redirect('/admin/'));
  app.use('/admin', router);
}
