import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseEnv } from 'node:util';
import { PrismaClient } from '@prisma/client';
import argon2 from 'argon2';
import {
  normalizeEmail,
  normalizeFullName,
  validPassword,
  hashPassword,
} from '../src/security.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const db = new PrismaClient();
let muted = false;
const output = new Writable({
  write(chunk, _encoding, callback) {
    if (!muted) process.stdout.write(chunk);
    callback();
  },
});
const rl = createInterface({
  input: process.stdin,
  output,
  terminal: Boolean(process.stdin.isTTY),
});
async function question(prompt, secret = false) {
  if (!process.stdin.isTTY)
    throw new Error(
      'Use an interactive terminal, or provide SUPERADMIN_SETUP_EMAIL, SUPERADMIN_SETUP_NAME and SUPERADMIN_SETUP_PASSWORD.',
    );
  if (secret) {
    process.stdout.write(prompt);
    muted = true;
  }
  try {
    return await rl.question(secret ? '' : prompt);
  } finally {
    muted = false;
    if (secret) process.stdout.write('\n');
  }
}
try {
  const email = normalizeEmail(
    process.env.SUPERADMIN_SETUP_EMAIL ||
      (await question('Superadmin email: ')),
  );
  if (!email) throw new Error('Enter a valid email address.');
  const existing = await db.user.findUnique({ where: { email } });
  if (existing?.disabledAt)
    throw new Error(
      'This account is disabled. Re-enable it before granting access.',
    );
  const fullName =
    existing?.fullName ||
    normalizeFullName(
      process.env.SUPERADMIN_SETUP_NAME || (await question('Full name: ')),
    );
  if (!fullName) throw new Error('Full name must contain 1–100 characters.');
  const password =
    process.env.SUPERADMIN_SETUP_PASSWORD ||
    (await question(
      existing
        ? 'Existing account password (hidden): '
        : 'New password (hidden, 8–128 characters): ',
      true,
    ));
  if (existing) {
    if (
      !existing.passwordHash ||
      !(await argon2.verify(existing.passwordHash, password))
    )
      throw new Error(
        'The existing account password did not match. No access was granted.',
      );
  } else {
    if (!validPassword(password))
      throw new Error('Password must contain 8–128 characters.');
    await db.user.create({
      data: { email, fullName, passwordHash: await hashPassword(password) },
    });
  }
  const contents = existsSync('.env') ? readFileSync('.env', 'utf8') : '';
  const emails = new Set(
    [
      parseEnv(contents).SUPERADMIN_EMAILS || '',
      process.env.SUPERADMIN_EMAILS || '',
    ]
      .flatMap((value) => value.split(','))
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
  emails.add(email);
  const setting = `SUPERADMIN_EMAILS=${[...emails].join(',')}`;
  const updated = /^SUPERADMIN_EMAILS=.*$/m.test(contents)
    ? contents.replace(/^SUPERADMIN_EMAILS=.*$/m, setting)
    : `${contents}${contents.endsWith('\n') || !contents ? '' : '\n'}${setting}\n`;
  writeFileSync('.env', updated, { mode: 0o600 });
  console.log(
    'Superadmin access configured. Restart the backend and open /admin/.',
  );
} catch (error) {
  console.error(
    error?.code
      ? `Setup failed (${error.code}). Check database access and retry.`
      : error.message,
  );
  process.exitCode = 1;
} finally {
  rl.close();
  await db.$disconnect();
}
