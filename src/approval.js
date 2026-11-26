import { ApiError } from './http.js';

export class ApprovalError extends Error {
  constructor(status) {
    super('This account is not approved to upload records.');
    this.approvalStatus = status;
  }
}

// At finalization, FOR UPDATE serializes against admin approval updates until commit.
export async function requireUploadApproval(db, userId, lock = false) {
  if (lock) await db.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
  const user = await db.user.findUnique({ where: { id: userId }, select: { approvalStatus: true, disabledAt: true } });
  if (!user || user.disabledAt) throw new ApiError('UNAUTHORIZED');
  if (user.approvalStatus !== 'approved') throw new ApprovalError(user.approvalStatus);
}

export function sendApprovalError(res, error) {
  return res.status(403).set('Cache-Control', 'no-store').json({
    code: 'ACCOUNT_NOT_APPROVED', message: error.message, approvalStatus: error.approvalStatus,
  });
}
