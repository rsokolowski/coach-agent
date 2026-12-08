'use client';

import { useActionState, useId } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { submitAccessRequest, type AccessRequestState } from './actions';

const INITIAL: AccessRequestState = { ok: false };

export function AccessRequestForm() {
  const t = useTranslations('AccessRequest');
  const [state, formAction, pending] = useActionState(submitAccessRequest, INITIAL);
  const emailId = useId();
  const nameId = useId();
  const sourceId = useId();

  if (state.ok) {
    return (
      <div className="rounded-2xl border border-[#2a2440] bg-[#14111f] p-6 text-center">
        <p className="text-lg font-semibold text-[#e9e7f0]">{t('successTitle')}</p>
        <p className="mt-2 text-sm text-[#bcb8cc]">{t('successBody')}</p>
      </div>
    );
  }

  const fieldErr = state.fieldErrors;

  return (
    <form
      action={formAction}
      className="rounded-2xl border border-[#2a2440] bg-[#14111f] p-6 text-left"
    >
      {/* Honeypot: hidden from humans, tempting to bots. A non-empty value drops the submit. */}
      <div aria-hidden="true" className="absolute -left-[9999px] h-0 w-0 overflow-hidden">
        <label htmlFor={`${emailId}-company`}>Company</label>
        <input
          id={`${emailId}-company`}
          type="text"
          name="company"
          tabIndex={-1}
          autoComplete="off"
        />
      </div>

      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={emailId} className="text-[#cfc9e3]">
            {t('emailLabel')}
          </Label>
          <Input
            id={emailId}
            type="email"
            name="email"
            autoComplete="email"
            aria-invalid={fieldErr?.email ? true : undefined}
            className="border-[#3a2f63] text-[#e9e7f0]"
          />
          {fieldErr?.email ? (
            <p className="text-xs text-red-400">{t(fieldErr.email)}</p>
          ) : null}
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor={nameId} className="text-[#cfc9e3]">
            {t('nameLabel')}
          </Label>
          <Input
            id={nameId}
            type="text"
            name="name"
            autoComplete="name"
            aria-invalid={fieldErr?.name ? true : undefined}
            className="border-[#3a2f63] text-[#e9e7f0]"
          />
          {fieldErr?.name ? <p className="text-xs text-red-400">{t(fieldErr.name)}</p> : null}
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor={sourceId} className="text-[#cfc9e3]">
            {t('sourceLabel')}
          </Label>
          <Textarea
            id={sourceId}
            name="source"
            rows={2}
            aria-invalid={fieldErr?.source ? true : undefined}
            className="border-[#3a2f63] text-[#e9e7f0]"
          />
          {fieldErr?.source ? (
            <p className="text-xs text-red-400">{t(fieldErr.source)}</p>
          ) : null}
        </div>

        <Button
          type="submit"
          size="lg"
          disabled={pending}
          className="mt-1 rounded-full bg-gradient-to-r from-[#8b5cf6] to-[#6366f1] font-semibold text-white shadow-[0_8px_30px_-10px_#8b5cf6] hover:opacity-90"
        >
          {pending ? t('submitting') : t('submit')}
        </Button>

        <p className="text-xs leading-relaxed text-[#8b82b3]">
          {t.rich('privacyNote', {
            link: (chunks) => (
              <Link href="/privacy" className="underline hover:text-[#bcb8cc]">
                {chunks}
              </Link>
            ),
          })}
        </p>
      </div>
    </form>
  );
}
