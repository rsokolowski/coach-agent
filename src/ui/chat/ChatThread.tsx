'use client';

import { Fragment } from 'react';
import { useTranslations } from 'next-intl';
import { Message } from './Message';
import { StructuredForm, type PinnedFormHandle } from './StructuredForm';
import { CtaCard } from './CtaCard';
import { formatDateDivider, localDayKey } from './timeFormat';
import type { ChatItem } from './chatClient';
import type { StructuredForm as StructuredFormType } from '@/server/agent/types';

// The message list shared by both chat surfaces (ChatPanel, ExerciseChatSheet).
// The scroll container + its effect stay in each surface; this is purely the list.
export function ChatThread({
  items,
  busy,
  onSubmitForm,
  onRetry,
  vapidPublicKey = '',
  notifyMuted = false,
  workingLabel,
  pinnedFormIndex,
  onPinnedFormChange,
}: {
  items: ChatItem[];
  busy: boolean;
  onSubmitForm: (
    answers: Record<string, { value: unknown; note?: string }>,
    form: StructuredFormType,
    photoIds: string[],
  ) => void;
  // Retry a failed durable turn (F1): restores the original message to the composer. Optional
  // — ExerciseChatSheet and the OFF (SSE) path never produce a failed-turn item, so they can
  // omit it; the button only renders for an item flagged `failed`.
  onRetry?: () => void;
  // Threaded to CtaCard's notifications branch (Task 11). Empty until the call site
  // passes the real key; the shell ignores it.
  vapidPublicKey?: string;
  // Server-computed mute flag; suppresses the notify CtaCard on reload of a muted message.
  notifyMuted?: boolean;
  // Neutral label for the in-bubble working card (the live chat reply). Threaded to Message;
  // the card falls back to t('trainerWorking') when omitted (ExerciseChatSheet).
  workingLabel?: string;
  // The index of the pending form item whose submit action is pinned to the footer (B3). The
  // form at this index hides its inline button and reports its handle via onPinnedFormChange.
  // Undefined (ExerciseChatSheet, no pending form) leaves every form with its inline button.
  pinnedFormIndex?: number;
  onPinnedFormChange?: (handle: PinnedFormHandle | null) => void;
}) {
  const t = useTranslations('Chat');
  return (
    <>
      {items.map((it, i) => {
        const prev = items[i - 1];
        const divider =
          it.createdAt && (!prev?.createdAt || localDayKey(prev.createdAt) !== localDayKey(it.createdAt))
            ? formatDateDivider(it.createdAt)
            : null;
        const node =
          it.kind === 'user' ? (
            <Message
              role="user"
              text={it.text}
              formAnswers={it.formAnswers}
              exerciseName={it.exerciseName}
              photos={it.photos}
              clip={it.clip}
              createdAt={it.createdAt}
            />
          ) : it.failed ? (
            // A durable turn ended failed/timeout/error (F1): no coach reply was persisted.
            // Show a brief error notice + a retry affordance (restores the original message to
            // the composer) instead of an empty reply bubble.
            <div className="flex flex-col gap-2 items-start">
              <p className="text-xs text-amber-400/80">{t('turnFailed')}</p>
              <button
                type="button"
                onClick={onRetry}
                className="rounded-full border border-neutral-700 bg-neutral-900 px-3 py-1.5 text-sm text-neutral-200 hover:bg-neutral-800"
              >
                {t('turnRetry')}
              </button>
            </div>
          ) : (
            (() => {
              const streaming = busy && i === items.length - 1;
              // `text` is the model's reply — empty until `final`, when the form (if any)
              // arrives alongside it. The working card covers the gap while streaming.
              return (
                <div className="flex flex-col gap-2 items-start">
                  <Message
                    role="assistant"
                    text={it.text}
                    streaming={streaming}
                    toolChips={it.toolChips}
                    source={it.source}
                    citations={it.citations}
                    createdAt={it.createdAt}
                    videos={it.videos}
                    frames={it.frames}
                    workingLabel={workingLabel}
                    activity={it.activity}
                  />
                  {it.form && (
                    <StructuredForm
                      form={it.form}
                      onSubmit={(a, ids) => onSubmitForm(a, it.form!, ids)}
                      pinned={i === pinnedFormIndex}
                      onPinnedChange={onPinnedFormChange}
                    />
                  )}
                  <CtaCard cta={it.cta} vapidPublicKey={vapidPublicKey} notifyMuted={notifyMuted} />
                </div>
              );
            })()
          );
        // Key on the Fragment, not the node, so a divider appearing/disappearing for
        // an index doesn't change the node's key and remount its subtree (which would
        // lose StructuredForm input state mid-stream).
        return (
          <Fragment key={i}>
            {divider && (
              <div className="flex items-center gap-2 my-1">
                <span className="h-px flex-1 bg-neutral-800" />
                <span className="text-[10px] uppercase tracking-wider text-neutral-500">
                  {divider}
                </span>
                <span className="h-px flex-1 bg-neutral-800" />
              </div>
            )}
            {node}
          </Fragment>
        );
      })}
    </>
  );
}
