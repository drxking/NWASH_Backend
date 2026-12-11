import { sendError } from './http.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const select = { id: true, fullName: true, email: true, phoneNumber: true, address: true,
  createdAt: true, lastLoginAt: true, disabledAt: true, approvalStatus: true, approvalUpdatedAt: true,
  approvalUpdatedBy: true, approvalReason: true };
const listSelect = { ...select, _count: { select: { issues: true } } };

// Mounted behind the existing admin audience, session and superadmin allowlist checks.
export function installAdminUserRoutes(router, prisma, limiter) {
  router.use('/api/users', (req, res, next) => {
    const wait = limiter.check(`admin-users:${req.authUser.id}`, 120, 60000);
    if (wait) return sendError(res, 'RATE_LIMITED', [], wait);
    next();
  });
  router.get('/api/users', async (req, res) => {
    const status = req.query.approvalStatus;
    const limit = req.query.limit === undefined ? 20 : Number(req.query.limit);
    let cursor;
    try {
      if (req.query.cursor !== undefined) {
        if (typeof req.query.cursor !== 'string' || req.query.cursor.length > 300) throw new Error();
        cursor = JSON.parse(Buffer.from(req.query.cursor, 'base64url').toString());
        if (!uuid.test(cursor.id) || typeof cursor.date !== 'string' || new Date(cursor.date).toISOString() !== cursor.date) throw new Error();
      }
    } catch { return sendError(res, 'VALIDATION_ERROR'); }
    if ((status !== undefined && !['pending', 'approved', 'rejected'].includes(status)) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100) return sendError(res, 'VALIDATION_ERROR');
    const [rows, statusCounts] = await Promise.all([prisma.user.findMany({
      where: { ...(status ? { approvalStatus: status } : {}), ...(cursor ? { OR: [
        { createdAt: { lt: new Date(cursor.date) } }, { createdAt: new Date(cursor.date), id: { lt: cursor.id } },
      ] } : {}) }, select: listSelect, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit + 1,
    }), prisma.user.groupBy({ by: ['approvalStatus'], _count: { _all: true } })]);
    const page = rows.slice(0, limit);
    const users = page.map(({ _count, ...user }) => ({ ...user, totalIssues: _count.issues }));
    const summary = { total: 0, pending: 0, approved: 0, rejected: 0 };
    for (const group of statusCounts) {
      summary[group.approvalStatus] = group._count._all;
      summary.total += group._count._all;
    }
    const last = page.at(-1);
    res.json({ users, summary, nextCursor: rows.length > limit ? Buffer.from(JSON.stringify({ id: last.id, date: last.createdAt.toISOString() })).toString('base64url') : null });
  });
  router.patch('/api/users/:userId/approval', async (req, res) => {
    if (!uuid.test(req.params.userId)) return sendError(res, 'NOT_FOUND');
    const body = req.body;
    if (!body || Array.isArray(body) || typeof body !== 'object' ||
        Object.keys(body).some(k => !['approvalStatus', 'reason'].includes(k)) ||
        !['approved', 'rejected'].includes(body.approvalStatus) ||
        (body.reason !== undefined && (typeof body.reason !== 'string' || [...body.reason].length > 2000 || body.reason.includes('\u0000'))))
      return sendError(res, 'VALIDATION_ERROR');
    const reason = body.reason?.trim() || null;
    const user = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${req.params.userId}::uuid FOR UPDATE`;
      const old = await tx.user.findUnique({ where: { id: req.params.userId }, select: { approvalStatus: true } });
      if (!old) return null;
      const timestamp = new Date();
      const updated = await tx.user.update({ where: { id: req.params.userId }, data: {
        approvalStatus: body.approvalStatus, approvalUpdatedAt: timestamp,
        approvalUpdatedBy: req.authUser.id, approvalReason: reason,
      }, select });
      await tx.approvalAudit.create({ data: { actorId: req.authUser.id, targetId: req.params.userId,
        oldStatus: old.approvalStatus, newStatus: body.approvalStatus, reason, timestamp, requestId: req.requestId } });
      return updated;
    });
    if (!user) return sendError(res, 'NOT_FOUND');
    res.json({ user });
  });
}
