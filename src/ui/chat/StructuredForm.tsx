'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Camera } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Checkbox } from '@/components/ui/checkbox';
import { cn } from '@/lib/utils';
import { PhotoSourceMenu } from './PhotoSourceMenu';
import { PhotoStrip } from './PhotoStrip';
import { usePhotoAttachments, type AttachmentError } from './usePhotoAttachments';
import type { PhotoQuestion, Question, StructuredForm as StructuredFormType } from '@/server/agent/types';

type Answer = { value: unknown; note?: string };
type Answers = Record<string, Answer>;

// The handle a pinned form reports upward so a parent (ChatPanel) can render the submit action
// in the pinned footer instead of inline. `submit` is a STABLE wrapper over a ref to the latest
// closure, so the parent never fires a stale closure that would send old answers.
export type PinnedFormHandle = { submit: () => void; canSubmit: boolean; uploading: boolean };

export function StructuredForm({
  form,
  onSubmit,
  pinned = false,
  onPinnedChange,
}: {
  form: StructuredFormType;
  onSubmit: (answers: Answers, photoIds: string[]) => void;
  // When true the form hides its own inline submit button and reports its submit handle upward
  // (so the action can live in the pinned footer). When false/undefined it behaves exactly as
  // before — its own inline button, never calling onPinnedChange (historical/answered forms).
  pinned?: boolean;
  onPinnedChange?: (handle: PinnedFormHandle | null) => void;
}) {
  const t = useTranslations('Chat');
  // Seed the model-supplied defaults so a displayed default is actually submittable. Without
  // this, `answers` starts `{}` and both `submit()` and `hasNonPhotoAnswer` skip the untouched
  // key — a single-question number form with a default would render the default yet dead-end
  // with a disabled submit. Initial state only, so a later user edit still wins.
  const [answers, setAnswers] = useState<Answers>(() => {
    const seed: Answers = {};
    for (const q of form.questions) {
      if (q.type === 'number' && q.default !== undefined) seed[q.key] = { value: q.default };
    }
    return seed;
  });
  const [openNotes, setOpenNotes] = useState<Set<string>>(new Set());
  // One shared attachment pool for the whole form: its MAX_PHOTOS cap (4) matches the
  // server's MAX_PHOTOS_PER_MESSAGE, so multiple photo questions can coexist without
  // ever exceeding the per-message limit.
  const [photoError, setPhotoError] = useState<AttachmentError | null>(null);
  const att = usePhotoAttachments(setPhotoError);
  const hasPhoto = form.questions.some((q) => q.type === 'photo');

  // Blank-form submit used to silently no-op (useChatStream.submitForm early-returns on an
  // empty payload). Disable submit until there's something to send: any non-photo answer
  // set, or a ready photo attached. A multi_select cleared back to [] counts as nothing.
  const hasNonPhotoAnswer = form.questions.some((q) => {
    if (q.type === 'photo') return false;
    const v = answers[q.key]?.value;
    if (v === undefined) return false;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === 'string') return v.length > 0;
    return true;
  });
  const canSubmit = hasNonPhotoAnswer || att.readyPhotoIds.length > 0;

  const setAnswer = (key: string, value: unknown) =>
    setAnswers((prev) => ({ ...prev, [key]: { value, note: prev[key]?.note } }));
  const setNote = (key: string, note: string) =>
    setAnswers((prev) => ({ ...prev, [key]: { value: prev[key]?.value, note } }));

  const submit = () => {
    const cleaned: Answers = {};
    for (const q of form.questions) {
      // Photos ride alongside as `photoIds`, never as an answer value.
      if (q.type === 'photo') continue;
      const a = answers[q.key];
      if (!a) continue;
      const note = a.note && a.note.length > 0 ? a.note : undefined;
      // Omit an untouched question entirely — but keep a note-only "skip with a caveat"
      // (value undefined + a typed note): serializeAnswersText renders it as
      // `(no answer) (note: "...")` so the caveat still reaches the LLM, and buildFormAnswers
      // drops the valueless entry so the /api/chat `formAnswers[].value` schema still holds.
      if (a.value === undefined && !note) continue;
      cleaned[q.key] = { value: a.value, note };
    }
    onSubmit(cleaned, att.readyPhotoIds);
  };

  // A pinned form reports its submit handle so the parent renders the action in the footer. The
  // reported `submit` is a STABLE callback backed by a ref to the latest closure — the parent
  // calls submitRef.current() (set after each commit, so it's current by any click), never a
  // stale closure with old answers.
  const submitRef = useRef(submit);
  useEffect(() => {
    submitRef.current = submit;
  });
  const stableSubmit = useCallback(() => submitRef.current(), []);
  useEffect(() => {
    if (!pinned) return;
    onPinnedChange?.({ submit: stableSubmit, canSubmit, uploading: att.uploading });
    // Report null when the form unmounts or `pinned` flips back to false, so the footer reverts.
    return () => onPinnedChange?.(null);
  }, [pinned, canSubmit, att.uploading, stableSubmit, onPinnedChange]);

  return (
    <div className="flex flex-col gap-3">
      {form.prompt && <p className="text-sm text-neutral-300">{form.prompt}</p>}
      {form.questions.map((q) =>
        q.type === 'photo' ? (
          <PhotoQuestionCard
            key={q.key}
            q={q}
            attachLabel={t('attachPhoto')}
            onAddFiles={(files) => {
              setPhotoError(null);
              void att.addFiles(files);
            }}
          />
        ) : (
          <QuestionCard
            key={q.key}
            q={q}
            value={answers[q.key]?.value}
            note={answers[q.key]?.note ?? ''}
            noteOpen={openNotes.has(q.key)}
            onValue={(v) => setAnswer(q.key, v)}
            onNote={(n) => setNote(q.key, n)}
            onToggleNote={() => {
              setOpenNotes((prev) => {
                const next = new Set(prev);
                if (next.has(q.key)) next.delete(q.key);
                else next.add(q.key);
                return next;
              });
            }}
            addNoteLabel={t('addNote')}
            notePlaceholder={t('notePlaceholder')}
          />
        ),
      )}
      {hasPhoto && (
        <>
          {photoError && (
            <p role="alert" className="text-xs text-red-400">
              {photoError === 'too_many' ? t('photoTooMany') : t('photoProcessFailed')}
            </p>
          )}
          <PhotoStrip
            attachments={att.attachments}
            onRemove={(id) => {
              setPhotoError(null);
              att.remove(id);
            }}
            onRetry={att.retry}
          />
        </>
      )}
      {/* Block submit while a photo is still uploading (so its id isn't lost) and while the
          form is empty (an empty submit silently no-ops downstream — a dead-end). When pinned,
          the action lives in the footer (reported via onPinnedChange) — hide the inline button. */}
      {!pinned && (
        <Button onClick={submit} disabled={att.uploading || !canSubmit} className="self-end">
          {t('submit')}
        </Button>
      )}
    </div>
  );
}

function PhotoQuestionCard({
  q,
  attachLabel,
  onAddFiles,
}: {
  q: PhotoQuestion;
  attachLabel: string;
  onAddFiles: (files: File[]) => void;
}) {
  return (
    <div className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-3 flex flex-col gap-2">
      <p className="font-semibold text-sm">{q.question}</p>
      {/* The card lives inside the scrolling chat thread; open the menu downward so
          it isn't clipped above. */}
      <PhotoSourceMenu
        onAddFiles={onAddFiles}
        triggerAriaLabel={attachLabel}
        side="bottom"
        triggerButton={<Button type="button" variant="outline" size="sm" className="self-start" />}
      >
        <Camera className="size-4" aria-hidden />
        {attachLabel}
      </PhotoSourceMenu>
    </div>
  );
}

function QuestionCard(props: {
  q: Question;
  value: unknown;
  note: string;
  noteOpen: boolean;
  onValue: (v: unknown) => void;
  onNote: (n: string) => void;
  onToggleNote: () => void;
  addNoteLabel: string;
  notePlaceholder: string;
}) {
  const { q, value, note, noteOpen, onValue, onNote, onToggleNote, addNoteLabel, notePlaceholder } =
    props;
  const supportsNote = q.type !== 'text';
  return (
    <div className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-3 flex flex-col gap-2">
      <p className="font-semibold text-sm">{q.question}</p>
      <Field q={q} value={value} onValue={onValue} />
      {supportsNote && (
        <div className="flex flex-col gap-1">
          {!noteOpen ? (
            <button type="button" className="text-xs text-sky-400 self-start" onClick={onToggleNote}>
              {addNoteLabel}
            </button>
          ) : (
            <Textarea
              value={note}
              onChange={(e) => onNote(e.target.value)}
              placeholder={notePlaceholder}
              rows={2}
              className="text-sm"
            />
          )}
        </div>
      )}
    </div>
  );
}

function Field({ q, value, onValue }: { q: Question; value: unknown; onValue: (v: unknown) => void }) {
  const t = useTranslations('Chat');
  switch (q.type) {
    case 'single_select':
      return (
        <RadioGroup value={value as string | undefined ?? ''} onValueChange={(v) => onValue(v)}>
          {q.options.map((opt) => {
            const labelId = `${q.key}-${opt.value}-label`;
            return (
              <div key={opt.value} className="flex items-center gap-2">
                <RadioGroupItem value={opt.value} aria-labelledby={labelId} />
                <Label id={labelId} className="text-sm">{opt.label}</Label>
              </div>
            );
          })}
        </RadioGroup>
      );
    case 'multi_select': {
      const arr = Array.isArray(value) ? (value as string[]) : [];
      return (
        <div className="flex flex-col gap-1.5">
          {q.options.map((opt) => {
            const checked = arr.includes(opt.value);
            const labelId = `${q.key}-${opt.value}-label`;
            return (
              <div key={opt.value} className="flex items-center gap-2">
                <Checkbox
                  checked={checked}
                  aria-labelledby={labelId}
                  onCheckedChange={(c) => {
                    const next = c ? [...arr, opt.value] : arr.filter((v) => v !== opt.value);
                    onValue(next);
                  }}
                />
                <Label id={labelId} className="text-sm">{opt.label}</Label>
              </div>
            );
          })}
        </div>
      );
    }
    case 'number':
      return (
        <Input
          type="number"
          // No `?? q.default` here: the default is seeded into `answers` at mount, so display
          // and submitted state stay in lockstep — a cleared field must SHOW cleared, not snap
          // back to a default that submit() would omit anyway.
          value={(value as number | undefined) ?? ''}
          min={q.min}
          max={q.max}
          step={q.step}
          onChange={(e) => onValue(e.target.value === '' ? undefined : Number(e.target.value))}
          className={cn('w-32 text-sm')}
          aria-label={q.question}
        />
      );
    case 'text':
      return q.multiline ? (
        <Textarea
          value={(value as string | undefined) ?? ''}
          onChange={(e) => onValue(e.target.value)}
          placeholder={q.placeholder}
          rows={3}
          className="text-sm"
        />
      ) : (
        <Input
          value={(value as string | undefined) ?? ''}
          onChange={(e) => onValue(e.target.value)}
          placeholder={q.placeholder}
          className="text-sm"
        />
      );
    case 'date':
      return (
        <Input
          type="date"
          value={(value as string | undefined) ?? ''}
          onChange={(e) => onValue(e.target.value)}
          className="w-44 text-sm"
        />
      );
    case 'boolean': {
      const trueLabelId = `${q.key}-true-label`;
      const falseLabelId = `${q.key}-false-label`;
      return (
        <RadioGroup
          value={value === true ? 'true' : value === false ? 'false' : ''}
          onValueChange={(v) => onValue(v === 'true')}
        >
          <div className="flex items-center gap-2">
            <RadioGroupItem value="true" aria-labelledby={trueLabelId} />
            <Label id={trueLabelId} className="text-sm capitalize">{t('boolYes')}</Label>
          </div>
          <div className="flex items-center gap-2">
            <RadioGroupItem value="false" aria-labelledby={falseLabelId} />
            <Label id={falseLabelId} className="text-sm capitalize">{t('boolNo')}</Label>
          </div>
        </RadioGroup>
      );
    }
    case 'photo':
      // Photo questions render their own attach card (PhotoQuestionCard); never here.
      return null;
  }
}
