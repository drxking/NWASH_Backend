import { randomUUID } from 'node:crypto';
import { analyzeIssue, AnalysisError, createAiClient } from './ai.js';

// The lease makes claims safe across API processes and recovers interrupted jobs.
export async function processNextAnalysis(prisma, storage, config, client = createAiClient(config)) {
  const now = new Date();
  await prisma.issue.updateMany({
    where: { analysisStatus: 'processing', analysisNextAt: { lte: now }, analysisAttempts: { gte: config.aiMaxAttempts } },
    data: { analysisStatus: 'failed', analysisLease: null, analysisError: 'AI_RETRY_LIMIT' },
  });
  const eligible = {
    analysisStatus: { in: ['pending', 'processing'] }, analysisNextAt: { lte: now },
    analysisAttempts: { lt: config.aiMaxAttempts },
  };
  const candidate = await prisma.issue.findFirst({ where: eligible, orderBy: [{ analysisNextAt: 'asc' }, { id: 'asc' }], select: { id: true } });
  if (!candidate) return false;
  const lease = randomUUID();
  const leaseUntil = () => new Date(Date.now() + Math.max(60000, config.aiTimeoutMs * 2));
  const claimed = await prisma.issue.updateMany({
    where: { id: candidate.id, ...eligible },
    data: { analysisStatus: 'processing', analysisLease: lease, analysisAttempts: { increment: 1 }, analysisNextAt: leaseUntil(), analysisError: null },
  });
  if (!claimed.count) return false;
  const owned = { id: candidate.id, analysisLease: lease, analysisStatus: 'processing' };
  let heartbeatWork = Promise.resolve();
  const heartbeat = setInterval(() => {
    heartbeatWork = heartbeatWork.then(() => prisma.issue.updateMany({ where: owned, data: { analysisNextAt: leaseUntil() } })).catch(() => {});
  }, 15000);
  heartbeat.unref();
  try {
    const issue = await prisma.issue.findUnique({ where: { id: candidate.id }, include: { attachments: { orderBy: { clientAttachmentId: 'asc' } } } });
    if (!issue) return true;
    try {
      const result = await analyzeIssue(issue, storage, client, config, async result => {
        const saved = await prisma.issue.updateMany({ where: owned, data: { analysisResult: result } });
        if (!saved.count) throw new AnalysisError('AI_LEASE_LOST', true);
      });
      await prisma.issue.updateMany({ where: owned, data: {
        analysisStatus: result.errors.length ? 'partial' : 'completed', analysisResult: result,
        analysisLease: null, analysisError: null, analyzedAt: new Date(),
      } });
    } catch (error) {
      const retry = (!(error instanceof AnalysisError) || error.retryable) && issue.analysisAttempts < config.aiMaxAttempts;
      await prisma.issue.updateMany({ where: owned, data: {
        analysisStatus: retry ? 'pending' : 'failed', analysisLease: null,
        analysisError: error instanceof AnalysisError ? error.code : 'AI_PROCESSING_ERROR',
        analysisNextAt: new Date(Date.now() + Math.min(300000, 10000 * 2 ** issue.analysisAttempts)),
      } });
    }
  } finally {
    clearInterval(heartbeat);
    await heartbeatWork;
  }
  return true;
}

export function startAnalysisWorker(prisma, storage, config) {
  if (!config.aiEnabled) return { stop: async () => {} };
  let stopped = false;
  let timer;
  let active = Promise.resolve();
  const controller = new AbortController();
  const client = createAiClient(config, { signal: controller.signal });
  const run = () => {
    active = processNextAnalysis(prisma, storage, config, client)
      .catch(() => console.error('AI worker could not process queue; it will retry.'))
      .finally(() => { if (!stopped) { timer = setTimeout(run, config.aiPollMs); timer.unref(); } });
  };
  run();
  return { async stop() { stopped = true; clearTimeout(timer); controller.abort(); await active; } };
}
