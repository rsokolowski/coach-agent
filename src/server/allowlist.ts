import { stat, readFile, writeFile } from 'node:fs/promises';
import { log } from '@/server/log';
import { getConfig } from '@/server/config';

// Module-level mtime cache: re-read the file only when it changes on disk.
// isEmailAllowed runs from middleware on every request, so the common path
// must be a single cheap fs.stat().
let cache: { mtimeMs: number; set: Set<string> } | null = null;
let warnedNoFile = false;

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === 'ENOENT';
}

export async function isEmailAllowed(email: string | null | undefined): Promise<boolean> {
  const filePath = getConfig().auth.allowedEmailsFile;

  if (!filePath) {
    // Unset: allow all in dev/e2e, but fail closed in production — this gate is the
    // only protection on a public hostname, so an unset var there must not open the door.
    if (process.env.NODE_ENV === 'production') {
      if (!warnedNoFile) {
        warnedNoFile = true;
        log.error('allowedEmailsFile is unset in production — denying all sign-ins');
      }
      return false;
    }
    return true;
  }

  if (!email) return false;
  const normalized = canonicalizeEmail(email);

  let mtimeMs: number;
  try {
    ({ mtimeMs } = await stat(filePath));
  } catch (err) {
    return handleFsError(err, filePath, normalized);
  }

  if (!cache || cache.mtimeMs !== mtimeMs) {
    try {
      cache = { mtimeMs, set: await parseFile(filePath) };
    } catch (err) {
      return handleFsError(err, filePath, normalized);
    }
  }

  return cache.set.has(normalized);
}

// ENOENT means the file was intentionally removed → deny all (fail closed). Any other
// fs error (EMFILE, EIO, EACCES…) is likely transient; serving the last-known-good set
// avoids destroying allowlisted users' sessions over a flaky signal. With no warm cache
// there's nothing safe to serve, so deny.
function handleFsError(err: unknown, filePath: string, normalizedEmail: string): boolean {
  if (isEnoent(err)) {
    log.error({ err, filePath }, 'allowlist file missing — denying all sign-ins');
    cache = null;
    return false;
  }
  if (cache) {
    log.error({ err, filePath }, 'allowlist file unreadable — serving stale allowlist');
    return cache.set.has(normalizedEmail);
  }
  log.error({ err, filePath }, 'allowlist file unreadable, no cache — denying all sign-ins');
  return false;
}

// The significant lines of an allowlist file: trimmed, non-blank, non-comment. Shared by the
// read path (parseFile) and the writer (addEmailToAllowlist) so the line syntax lives in one
// place — diverging the two would let an approved email fail to match the gate.
function* allowlistLines(contents: string): Generator<string> {
  for (const raw of contents.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    yield line;
  }
}

async function parseFile(filePath: string): Promise<Set<string>> {
  const contents = await readFile(filePath, 'utf8');
  const set = new Set<string>();
  for (const line of allowlistLines(contents)) set.add(canonicalizeEmail(line));
  return set;
}

// Both the allowlist entries and the incoming address pass through this, so the two
// sides compare equal whenever they denote the same mailbox. For Gmail, dots in the
// local part are insignificant, anything after a '+' is an alias suffix, and
// googlemail.com is the same provider as gmail.com — so alice.smith@gmail.com,
// alicesmith@gmail.com and alicesmith+x@googlemail.com all canonicalize alike.
// Dots are significant for other providers, so only Gmail gets that treatment.
// Exported so the access-request flow dedups submissions the same way the gate matches.
export function canonicalizeEmail(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at === -1) return trimmed;

  let local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  if (domain !== 'gmail.com' && domain !== 'googlemail.com') return trimmed;

  const plus = local.indexOf('+');
  if (plus !== -1) local = local.slice(0, plus);
  local = local.replaceAll('.', '');
  return `${local}@gmail.com`;
}

// Append an approved email to the allowlist file so the applicant can sign in. The mtime
// cache picks the change up on the next isEmailAllowed (we also reset it as belt-and-braces).
// When allowedEmailsFile is unset (dev allow-all) there's nothing to write — return
// {added:false} and let the caller still flip the DB status, so the admin flow stays testable.
// Concurrency note: this read-modify-write isn't atomic, but with a single admin on a single
// VM at low volume the lost-append window is negligible; not worth file locking.
export async function addEmailToAllowlist(email: string): Promise<{ added: boolean }> {
  const filePath = getConfig().auth.allowedEmailsFile;
  if (!filePath) {
    log.warn('allowedEmailsFile unset — skipping allowlist write (dev allow-all)');
    return { added: false };
  }

  const trimmed = email.trim();
  // This writer feeds the auth gate; defend the sink itself rather than trusting every caller
  // to have pre-validated. An embedded newline/CR/control char would inject an extra allowlist
  // line (e.g. "a@b.com\nattacker@evil.com"). Callers should never reach here with such input
  // (the public form's zod .email() rejects it), so failing loudly flags a real anomaly.
  if (trimmed.length === 0 || /[\u0000-\u001f]/.test(trimmed)) {
    throw new Error('addEmailToAllowlist: refusing to write malformed email to the allowlist');
  }
  const canonical = canonicalizeEmail(trimmed);

  let existing = '';
  try {
    existing = await readFile(filePath, 'utf8');
  } catch (err) {
    if (!isEnoent(err)) throw err; // missing file is fine — we'll create it
  }

  for (const line of allowlistLines(existing)) {
    if (canonicalizeEmail(line) === canonical) {
      cache = null; // ensure a freshly-created file is still picked up on next read
      return { added: false };
    }
  }

  const prefix = existing.length === 0 || existing.endsWith('\n') ? existing : `${existing}\n`;
  await writeFile(filePath, `${prefix}${trimmed}\n`, 'utf8');
  cache = null; // belt-and-suspenders; the mtime change would invalidate it anyway
  return { added: true };
}
