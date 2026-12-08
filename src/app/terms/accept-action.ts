'use server';

import { redirect } from 'next/navigation';
import { auth } from '@/server/auth';
import { recordTermsAcceptance, type GrantedConsents } from '@/server/db/queries';

// The three consents are unbundled and each individually required (Art. 9 explicit
// health-data consent must be separable). All three checkboxes must be ticked: on any
// missing one we bounce back to /terms with an error param identifying which group failed
// and record NOTHING — only a complete acceptance writes a legal_acceptances row. The
// recorded consents are the proof of consent for the current TERMS_VERSION.
export async function acceptAction(formData: FormData): Promise<void> {
  const s = await auth();
  if (!s?.user?.id) redirect('/login');
  if (formData.get('acceptTerms') !== 'on') redirect('/terms?error=terms');
  if (formData.get('consentHealth') !== 'on') redirect('/terms?error=health');
  if (formData.get('adult18') !== 'on') redirect('/terms?error=adult');
  const consents: GrantedConsents = { terms: true, health: true, adult18: true };
  await recordTermsAcceptance(s.user.id, consents);
  redirect('/chat');
}
