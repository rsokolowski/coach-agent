import { getConfig } from '@/server/config';

// Author-only gating for the admin surfaces. Config-driven (auth.adminEmails)
// to match the existing config style — no DB role column.
// Fail closed: an empty list means nobody is an admin.
export function isAdmin(email: string | null | undefined): boolean {
  if (!email) return false;
  const target = email.trim().toLowerCase();
  return getConfig()
    .auth.adminEmails.map((e) => e.trim().toLowerCase())
    .filter(Boolean)
    .includes(target);
}
