'use client';

import { useRef, type ReactElement, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Camera, Film, Images } from 'lucide-react';
import { Menu } from '@base-ui/react/menu';

const menuItemClass =
  'flex cursor-pointer items-center gap-2.5 px-3.5 py-2.5 text-sm text-neutral-200 outline-none select-none data-highlighted:bg-neutral-800';
const menuIconClass = 'size-4 text-neutral-400';

// Attachment-source picker shared by the chat composer and the structured-form photo
// questions: a menu offering "take photo" (direct camera capture) and "from gallery", plus
// an optional "video" source (one clip) rendered only when `onAddClip` is passed — the
// composer passes it; the structured-form photo questions don't. The `capture` input is what
// makes mobile browsers open the camera directly; with a plain `multiple` picker they often
// hide the camera option, so both must coexist. `triggerButton` is rendered as the menu
// trigger (callers style their own button); `children` is its content.
export function PhotoSourceMenu({
  onAddFiles,
  onAddClip,
  disabled = false,
  triggerAriaLabel,
  triggerButton,
  children,
  side = 'top',
}: {
  onAddFiles: (files: File[]) => void;
  // When provided, the menu also offers a "video" source (one clip). Omitted by the
  // structured-form photo questions, which never accept a clip.
  onAddClip?: (file: File) => void;
  disabled?: boolean;
  triggerAriaLabel: string;
  triggerButton: ReactElement;
  children: ReactNode;
  side?: 'top' | 'bottom';
}) {
  const t = useTranslations('Chat');
  const fileRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const clipRef = useRef<HTMLInputElement>(null);

  const onChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) onAddFiles(Array.from(e.target.files));
    e.target.value = '';
  };

  const onClipChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file && onAddClip) onAddClip(file);
  };

  return (
    <>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        aria-label={t('photoFromGallery')}
        onChange={onChange}
      />
      <input
        ref={cameraRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        aria-label={t('photoTakePhoto')}
        onChange={onChange}
      />
      {onAddClip && (
        // accept="video/*" makes mobile offer the camera (record) alongside the library.
        <input
          ref={clipRef}
          type="file"
          accept="video/*"
          className="hidden"
          aria-label={t('attachClip')}
          onChange={onClipChange}
        />
      )}
      <Menu.Root>
        <Menu.Trigger disabled={disabled} aria-label={triggerAriaLabel} render={triggerButton}>
          {children}
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner side={side} align="start" sideOffset={8}>
            <Menu.Popup className="z-50 min-w-48 rounded-xl border border-neutral-800 bg-neutral-900 py-1 shadow-lg outline-none">
              <Menu.Item className={menuItemClass} onClick={() => cameraRef.current?.click()}>
                <Camera className={menuIconClass} aria-hidden />
                {t('photoTakePhoto')}
              </Menu.Item>
              <Menu.Item className={menuItemClass} onClick={() => fileRef.current?.click()}>
                <Images className={menuIconClass} aria-hidden />
                {t('photoFromGallery')}
              </Menu.Item>
              {onAddClip && (
                <Menu.Item className={menuItemClass} onClick={() => clipRef.current?.click()}>
                  <Film className={menuIconClass} aria-hidden />
                  {t('attachClip')}
                </Menu.Item>
              )}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    </>
  );
}
