// One-time per-run setup: dev-login a fresh eval user (find-or-create by email) and record the
// three required terms consents directly, bypassing the acceptAction server action (same
// shortcut as scripts/eval-providers.ts). Prints {userId,email} as JSON.
//
// Run (eval stack up):
//   DATABASE_URL=postgres://app:dev@localhost:15433/fitness EVAL_BASE=http://localhost:3100 \
//   pnpm exec tsx scripts/eval-setup-user.ts --email persona-pullup-1@flashlite.local

import { db } from '@/server/db/client';
import { users } from '@/server/db/schema';
import { recordTermsAcceptance } from '@/server/db/queries';
import { eq } from 'drizzle-orm';

const BASE = process.env.EVAL_BASE ?? 'http://localhost:3100';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const email = (arg('email') ?? '').toLowerCase();
  if (!email) throw new Error('missing --email');

  const res = await fetch(`${BASE}/api/dev/login?email=${encodeURIComponent(email)}`, {
    redirect: 'manual',
  });
  if (res.status >= 400) throw new Error(`dev-login failed: HTTP ${res.status}`);

  const row = (await db.select().from(users).where(eq(users.email, email)).limit(1))[0];
  if (!row) throw new Error(`user ${email} not found after dev-login`);
  await recordTermsAcceptance(row.id, { terms: true, health: true, adult18: true });

  console.log(JSON.stringify({ userId: row.id, email }));
  process.exit(0);
}

main().catch((e) => {
  console.error('eval-setup-user fatal:', e);
  process.exit(1);
});
