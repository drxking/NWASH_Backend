import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';

if (process.getBuiltinModule('fs').existsSync('.env')) process.loadEnvFile('.env');
assert.ok(process.env.TEST_DATABASE_URL && process.env.TEST_DATABASE_URL !== process.env.DATABASE_URL);

test('approval migration backfills legacy accounts without touching disabled state, sessions, bindings or records', async () => {
  const db = new PrismaClient({ datasources: { db: { url: process.env.TEST_DATABASE_URL } } });
  const schema = `approval_migration_${randomUUID().replaceAll('-', '')}`;
  const migration = await readFile('prisma/migrations/20261126000000_user_approval/migration.sql', 'utf8');
  const rollback = await readFile('prisma/migrations/20261126000000_user_approval/rollback.sql', 'utf8');
  const apply = async (tx, sql) => {
    for (const statement of sql.replace(/--[^\n]*/g, '').split(';').map(s => s.trim()).filter(s => s && !['BEGIN', 'COMMIT'].includes(s)))
      await tx.$executeRawUnsafe(statement);
  };
  try {
    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
      await tx.$executeRawUnsafe(`SET LOCAL search_path TO "${schema}"`);
      // Legacy relational data with stable IDs, including a disabled account.
      await tx.$executeRawUnsafe('CREATE TABLE users (id UUID PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), disabled_at TIMESTAMPTZ)');
      for (const table of ['device_bindings', 'auth_sessions', 'issues'])
        await tx.$executeRawUnsafe(`CREATE TABLE ${table} (id UUID PRIMARY KEY, user_id UUID REFERENCES users(id), value TEXT)`);
      const owner = randomUUID(); const disabled = randomUUID();
      await tx.$executeRaw`INSERT INTO users (id) VALUES (${owner}::uuid)`;
      await tx.$executeRaw`INSERT INTO users (id, disabled_at) VALUES (${disabled}::uuid, now())`;
      for (const table of ['device_bindings', 'auth_sessions', 'issues'])
        await tx.$executeRawUnsafe(`INSERT INTO ${table} VALUES ($1::uuid, $2::uuid, $3)`, randomUUID(), owner, 'preserve-exactly');
      const before = await tx.$queryRaw`SELECT * FROM users ORDER BY id`;
      await apply(tx, migration);
      const after = await tx.$queryRaw`SELECT id, created_at, disabled_at, approval_status::text, approval_updated_at, approval_updated_by, approval_reason FROM users ORDER BY id`;
      assert.deepEqual(after.map(({ approval_status, approval_updated_at, approval_updated_by, approval_reason, ...row }) => row), before);
      assert.ok(after.every(row => row.approval_status === 'approved' && row.approval_updated_at === null && row.approval_updated_by === null && row.approval_reason === null));
      const newId = randomUUID();
      await tx.$executeRaw`INSERT INTO users (id) VALUES (${newId}::uuid)`;
      assert.equal((await tx.$queryRaw`SELECT approval_status FROM users WHERE id = ${newId}::uuid`)[0].approval_status, 'pending');
      for (const table of ['device_bindings', 'auth_sessions', 'issues']) {
        const rows = await tx.$queryRawUnsafe(`SELECT * FROM ${table}`);
        assert.equal(rows.length, 1); assert.equal(rows[0].user_id, owner); assert.equal(rows[0].value, 'preserve-exactly');
      }
      await apply(tx, rollback);
      assert.equal((await tx.$queryRaw`SELECT count(*)::int AS count FROM users`)[0].count, 3);
      await tx.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
    });
  } finally { await db.$disconnect(); }
});
