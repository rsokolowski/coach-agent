import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => {
  return {
    recordTermsAcceptance: vi.fn(async () => {}),
    auth: vi.fn(async () => ({ user: { id: 'u1' } }) as unknown),
    // next/navigation's redirect throws to unwind the request; mirror that so the
    // action stops after it and callers can assert on the thrown URL.
    redirect: vi.fn((url: string) => {
      throw new Error(`REDIRECT:${url}`);
    }),
  };
});

vi.mock('@/server/db/queries', () => ({ recordTermsAcceptance: h.recordTermsAcceptance }));
vi.mock('@/server/auth', () => ({ auth: h.auth }));
vi.mock('next/navigation', () => ({ redirect: h.redirect }));

import { acceptAction } from '@/app/terms/accept-action';

function fd(boxes: { terms?: boolean; health?: boolean; adult18?: boolean }): FormData {
  const f = new FormData();
  if (boxes.terms) f.set('acceptTerms', 'on');
  if (boxes.health) f.set('consentHealth', 'on');
  if (boxes.adult18) f.set('adult18', 'on');
  return f;
}

beforeEach(() => {
  h.recordTermsAcceptance.mockClear();
  h.redirect.mockClear();
  h.auth.mockResolvedValue({ user: { id: 'u1' } } as unknown);
});

describe('acceptAction (three unbundled required consents)', () => {
  it('does NOT record and bounces to /terms?error=terms when the regulamin box is unchecked', async () => {
    await expect(acceptAction(fd({ health: true, adult18: true }))).rejects.toThrow(
      'REDIRECT:/terms?error=terms',
    );
    expect(h.recordTermsAcceptance).not.toHaveBeenCalled();
  });

  it('does NOT record and bounces to /terms?error=health when the health box is unchecked', async () => {
    await expect(acceptAction(fd({ terms: true, adult18: true }))).rejects.toThrow(
      'REDIRECT:/terms?error=health',
    );
    expect(h.recordTermsAcceptance).not.toHaveBeenCalled();
  });

  it('does NOT record and bounces to /terms?error=adult when the 18+ box is unchecked', async () => {
    await expect(acceptAction(fd({ terms: true, health: true }))).rejects.toThrow(
      'REDIRECT:/terms?error=adult',
    );
    expect(h.recordTermsAcceptance).not.toHaveBeenCalled();
  });

  it('records acceptance and redirects to /chat when all three boxes are checked', async () => {
    await expect(acceptAction(fd({ terms: true, health: true, adult18: true }))).rejects.toThrow(
      'REDIRECT:/chat',
    );
    expect(h.recordTermsAcceptance).toHaveBeenCalledExactlyOnceWith('u1', {
      terms: true,
      health: true,
      adult18: true,
    });
  });

  it('redirects to /login (without recording) when there is no session', async () => {
    h.auth.mockResolvedValue(null as unknown);
    await expect(acceptAction(fd({ terms: true, health: true, adult18: true }))).rejects.toThrow(
      'REDIRECT:/login',
    );
    expect(h.recordTermsAcceptance).not.toHaveBeenCalled();
  });
});
