'use client';

import { useState } from 'react';
import { useFormStatus } from 'react-dom';
import { useTranslations } from 'next-intl';
import { Modal } from '@/ui/common/Modal';
import { Portal } from '@/ui/common/Portal';

function SubmitButton({ armed }: { armed: boolean }) {
  const t = useTranslations('Account');
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={!armed || pending}
      className="rounded-md bg-red-600 px-3 py-2 text-sm font-semibold text-white hover:bg-red-500 disabled:cursor-not-allowed disabled:bg-red-950/60 disabled:text-red-200/40"
    >
      {pending ? t('deletePending') : t('deleteButton')}
    </button>
  );
}

export function DeleteAccountModal({
  open,
  onClose,
  deleteAccountAction,
}: {
  open: boolean;
  onClose: () => void;
  deleteAccountAction: () => void | Promise<void>;
}) {
  const t = useTranslations('Account');
  const [value, setValue] = useState('');
  const [prevOpen, setPrevOpen] = useState(open);

  // Clear the field whenever the modal (re)opens — a render-phase reset, never an
  // effect — so a previously-typed confirmation can't leave the button pre-armed.
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) setValue('');
  }

  if (!open) return null;

  const word = t('deleteConfirmWord');
  const armed = value.trim().toLocaleUpperCase('pl') === word.toLocaleUpperCase('pl');

  return (
    <Portal>
      <Modal
        ariaLabel={t('deleteTitle')}
        headerTitle={t('deleteTitle')}
        onClose={onClose}
        closeLabel={t('cancel')}
      >
        <p className="text-sm text-neutral-300">{t('deleteBody')}</p>
        <label className="flex flex-col gap-1 text-sm text-neutral-400">
          {t('deleteConfirmPrompt', { word })}
          <input
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={t('deletePlaceholder')}
            autoComplete="off"
            autoCapitalize="characters"
            className="rounded-md border border-neutral-700 bg-neutral-900 px-3 py-2 text-base text-neutral-100 outline-none focus:border-neutral-500"
          />
        </label>
        {/* No onClick teardown here: closing the modal would unmount the form and
            cancel the submit. The signOut redirect in the action tears the page down. */}
        <form action={deleteAccountAction} className="flex justify-end">
          <SubmitButton armed={armed} />
        </form>
      </Modal>
    </Portal>
  );
}
