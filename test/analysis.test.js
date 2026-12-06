import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { processNextAnalysis, startAnalysisWorker } from '../src/analysis-worker.js';
import { AnalysisError } from '../src/ai.js';
import { issueResponse } from '../src/issue-contract.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl || testUrl === process.env.DATABASE_URL) throw new Error('Separate TEST_DATABASE_URL required');
const config = { aiModel: 'test-model', aiTranscriptionModel: 'test-transcribe', aiTimeoutMs: 1000, aiMaxAttempts: 2 };
const summary = { descriptionSummary: 'Reported leak.', audioSummary: null, overallSummary: 'Reporter describes a leak.', recommendations: ['Inspect tap'], limitations: ['No photo supplied'] };

test('durable queue claims, retries, lease recovery and public result serialization', async () => {
  const prisma = new PrismaClient({ datasources: { db: { url: testUrl } } });
  const user = await prisma.user.create({ data: { fullName: 'Analysis test' } });
  let id;
  // Scope candidate selection so other concurrently running integration suites keep their records.
  const scoped = { issue: {
    findFirst: args => prisma.issue.findFirst({ ...args, where: { ...args.where, id } }),
    findUnique: args => prisma.issue.findUnique(args),
    updateMany: args => prisma.issue.updateMany({ ...args, where: { ...args.where, id } }),
  } };
  const reset = data => prisma.issue.update({ where: { id }, data: { analysisStatus: 'pending', analysisAttempts: 0, analysisNextAt: new Date(0), analysisLease: null, ...data } });
  try {
    const issue = await prisma.issue.create({ data: {
      ownerId: user.id, clientIssueId: randomUUID(), clientCreatedAt: new Date(), clientUpdatedAt: new Date(),
      description: 'The tap leaks', locationStatus: 'none', fingerprint: 'a'.repeat(64),
    } });
    id = issue.id;
    let calls = 0;
    const client = { summarize: async () => { calls++; return { ...summary }; } };
    await Promise.all([processNextAnalysis(scoped, {}, config, client), processNextAnalysis(scoped, {}, config, client)]);
    let row = await prisma.issue.findUnique({ where: { id }, include: { attachments: true } });
    assert.equal(row.analysisStatus, 'completed');
    assert.equal(row.analysisAttempts, 1);
    assert.equal(calls, 1);
    assert.equal(issueResponse(row).analysis.result.descriptionSummary, summary.descriptionSummary);
    assert.equal(issueResponse(row).analysis.result.audioSummary, null);
    assert.equal(await processNextAnalysis(scoped, {}, config, client), false);

    const unavailable = { summarize: async () => { throw new AnalysisError('AI_HTTP_429', true); } };
    await reset({});
    await processNextAnalysis(scoped, {}, config, unavailable);
    row = await prisma.issue.findUnique({ where: { id } });
    assert.equal(row.analysisStatus, 'pending');
    assert.equal(row.analysisError, 'AI_HTTP_429');
    assert.ok(row.analysisNextAt > new Date());
    await prisma.issue.update({ where: { id }, data: { analysisNextAt: new Date(0) } });
    await processNextAnalysis(scoped, {}, config, unavailable);
    assert.equal((await prisma.issue.findUnique({ where: { id } })).analysisStatus, 'failed');

    await reset({ analysisStatus: 'processing', analysisLease: randomUUID(), analysisAttempts: 1 });
    await processNextAnalysis(scoped, {}, config, client);
    assert.equal((await prisma.issue.findUnique({ where: { id } })).analysisStatus, 'completed');
    await reset({ analysisStatus: 'processing', analysisLease: randomUUID(), analysisAttempts: 2 });
    await processNextAnalysis(scoped, {}, config, client);
    row = await prisma.issue.findUnique({ where: { id } });
    assert.equal(row.analysisStatus, 'failed');
    assert.equal(row.analysisError, 'AI_RETRY_LIMIT');

    await reset({});
    await processNextAnalysis(scoped, {}, config, { summarize: async () => { throw new AnalysisError('AI_HTTP_401'); } });
    assert.equal((await prisma.issue.findUnique({ where: { id } })).analysisStatus, 'failed');
    await startAnalysisWorker({}, {}, { aiEnabled: false }).stop();
  } finally {
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.$disconnect();
  }
});
