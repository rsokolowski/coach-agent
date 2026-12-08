'use server';

import { z } from 'zod';
import { headers } from 'next/headers';
import { signIn } from '@/server/auth';
import { createAccessRequest } from '@/server/access-requests/store';
import { clientIp, rateLimit } from '@/server/ratelimit';
import { log } from '@/server/log';

// Server-only action, isolated in its own 'use server' module so SignInButton can stay a
// thin wrapper (and could become a Client Component later) without pulling @/server/auth
// into the client bundle. After Google returns, land back on `/`; the root page's smart
// redirect routes the now-authenticated user to /today or /chat. The whitelist is enforced
// by the NextAuth signIn callback.
export async function signInAction() {
  await signIn('google', { redirectTo: '/' });
}

// State shape for the AccessRequestForm's useActionState. fieldErrors values are i18n message
// keys in the AccessRequest namespace (errEmailInvalid, errSourceRequired, errGeneric, …) the
// client renders via t(...); ok=true swaps the form for the confirmation copy.
export type AccessRequestState = {
  ok: boolean;
  fieldErrors?: { email?: string; name?: string; source?: string };
};

const schema = z.object({
  email: z.string().trim().min(1, 'errEmailRequired').email('errEmailInvalid').max(254, 'errEmailLong'),
  name: z.string().trim().max(100, 'errNameLong').optional(),
  source: z.string().trim().min(1, 'errSourceRequired').max(500, 'errSourceLong'),
});

export async function submitAccessRequest(
  _prev: AccessRequestState,
  formData: FormData,
): Promise<AccessRequestState> {
  // Per-IP abuse backstop on the public form (3/hour). fieldErrors values are i18n keys
  // the client renders via t(...); reuse the form-wide `source` channel like errGeneric.
  if (!rateLimit(`accessreq:${clientIp(await headers())}`, { limit: 3, windowMs: 3_600_000 })) {
    return { ok: false, fieldErrors: { source: 'rateLimited' } };
  }

  // Honeypot: a real user never fills a hidden field. Bots that do get a silent success.
  const honeypot = String(formData.get('company') ?? '').trim();
  if (honeypot.length > 0) return { ok: true };

  const parsed = schema.safeParse({
    email: String(formData.get('email') ?? ''),
    // Trim first so a whitespace-only name folds to undefined (→ stored NULL), not ''.
    name: String(formData.get('name') ?? '').trim() || undefined,
    source: String(formData.get('source') ?? ''),
  });

  if (!parsed.success) {
    const fieldErrors: AccessRequestState['fieldErrors'] = {};
    for (const issue of parsed.error.issues) {
      const field = issue.path[0];
      if (field === 'email' || field === 'name' || field === 'source') {
        fieldErrors[field] ??= issue.message;
      }
    }
    return { ok: false, fieldErrors };
  }

  try {
    await createAccessRequest({
      email: parsed.data.email,
      name: parsed.data.name ?? null,
      source: parsed.data.source,
    });
  } catch (err) {
    log.error({ err }, 'failed to store access request');
    return { ok: false, fieldErrors: { source: 'errGeneric' } };
  }

  return { ok: true };
}
