'use client';

import { useEffect, useRef, useState } from 'react';
import { Clock, MessageCircle } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { formatApproxMinutes, formatDuration } from '@/lib/format';
import { MoodPicker, type Mood } from './MoodPicker';
import { CloseDayBanner } from './CloseDayBanner';
import { ExerciseVideoToggle } from '@/ui/video/ExerciseVideoToggle';
import { RestTimerButton } from './RestTimerButton';
import { FocusScrollProvider, FocusUnit } from './FocusScroll';
import type { ExerciseVideoInfo } from './TodayList';
import type { PlannedPayload, ActualPayload } from '@/server/agent/shapes';

// Warmup/cooldown card: time-budgeted instructions, deliberately without
// inputs — guidance is never logged into `actual`.
function GuidanceCard({
  title,
  guidance,
}: {
  title: string;
  guidance: { duration_min?: number; notes: string };
}) {
  const header =
    guidance.duration_min !== undefined
      ? `${title} · ${formatApproxMinutes(guidance.duration_min)}`
      : title;
  return (
    <div className="rounded-lg border border-neutral-800 bg-neutral-900/60 p-3">
      <p className="text-xs uppercase tracking-wider text-neutral-400 mb-1">{header}</p>
      <p className="text-sm text-neutral-300 whitespace-pre-wrap">{guidance.notes}</p>
    </div>
  );
}

type SetRow = {
  reps?: number;
  weight_kg?: number;
  rpe?: number;
  duration_sec?: number;
  distance_m?: number;
  notes?: string;
};

// Which inputs a set row shows, derived from the exercise's planned target.
// Every field that gets prefilled MUST have a visible column (a hidden prefill
// would be silently submitted as data the user never saw). Weight and RPE only
// when prescribed — bodyweight rep work otherwise drowns in irrelevant inputs;
// a per-exercise reveal covers "I added load anyway".
type Columns = {
  reps: boolean;
  weight: boolean;
  rpe: boolean;
  duration: boolean;
  distance: boolean;
};

function columnsForTarget(target: Record<string, unknown>): Columns {
  const duration = target.duration_sec !== undefined;
  const distance = target.distance_m !== undefined;
  return {
    reps: target.reps !== undefined || (!duration && !distance),
    weight: target.weight_kg !== undefined,
    rpe: target.rpe !== undefined,
    duration,
    distance,
  };
}

type ExerciseState = {
  exercise_name: string;
  sets: SetRow[];
  notes: string;
};

type BlockState = {
  name: string;
  exercises: ExerciseState[];
};

// Debounce so a burst of keystrokes collapses into one PATCH; short enough that a
// quick note-and-navigate still lands before the user leaves the page.
const AUTOSAVE_DELAY_MS = 700;

const cloneBlocks = (src: BlockState[]): BlockState[] =>
  src.map((b) => ({ ...b, exercises: b.exercises.map((ex) => ({ ...ex, sets: ex.sets.slice() })) }));

function initialBlocks(planned: PlannedPayload, draft?: ActualPayload | null): BlockState[] {
  return planned.blocks.map((b, bIdx) => ({
    name: b.name,
    exercises: b.exercises.map((ex, eIdx) => {
      // Draft overlay: drafts are written from this same planned structure, so
      // index-match and verify by name; on mismatch (plan edited since the
      // draft) fall back to plan-derived defaults for that exercise.
      const dEx = draft?.blocks[bIdx]?.exercises[eIdx];
      if (dEx && dEx.exercise_name === ex.exercise_name) {
        return {
          exercise_name: ex.exercise_name,
          sets: dEx.sets.map((s) => ({ ...s })),
          notes: dEx.notes ?? '',
        };
      }
      const target = ex.target ?? {};
      const setCount = typeof target.sets === 'number' ? target.sets : 1;
      const reps =
        typeof target.reps === 'number'
          ? target.reps
          : target.reps && typeof target.reps === 'object'
            ? (target.reps as { min: number }).min
            : undefined;
      const weight =
        typeof target.weight_kg === 'number'
          ? target.weight_kg
          : target.weight_kg && typeof target.weight_kg === 'object'
            ? (target.weight_kg as { min: number }).min
            : undefined;
      const duration = typeof target.duration_sec === 'number' ? target.duration_sec : undefined;
      const distance = typeof target.distance_m === 'number' ? target.distance_m : undefined;
      const rpe =
        typeof target.rpe === 'number'
          ? target.rpe
          : target.rpe && typeof target.rpe === 'object'
            ? (target.rpe as { min: number }).min
            : undefined;
      return {
        exercise_name: ex.exercise_name,
        sets: Array.from({ length: setCount }, () => ({
          reps,
          weight_kg: weight === undefined ? undefined : Number(weight),
          rpe,
          duration_sec: duration,
          distance_m: distance,
        })),
        notes: '',
      };
    }),
  }));
}

// Tap-friendly disclosure, not a hover tooltip — mobile is the primary surface.
function RpeHeader({ label, infoLabel, infoText }: { label: string; infoLabel: string; infoText: string }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="w-20 relative inline-flex items-center gap-1">
      {label}
      <button
        type="button"
        aria-label={infoLabel}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="rounded-full border border-neutral-600 text-neutral-400 size-3.5 leading-none text-[9px] inline-flex items-center justify-center hover:text-neutral-200"
      >
        ?
      </button>
      {open && (
        <span className="absolute bottom-full left-0 mb-1 z-10 w-56 normal-case tracking-normal rounded border border-neutral-700 bg-neutral-900 p-2 text-[11px] text-neutral-300 shadow-lg">
          {infoText}
        </span>
      )}
    </span>
  );
}

export function SessionLogger({
  planItemId: _planItemId,
  planned,
  draft,
  onSubmit,
  onDraftSave,
  busy = false,
  onAskCoach,
  videos,
  showAutosaveHint = false,
  showCloseDayHint = false,
}: {
  planItemId: string;
  planned: PlannedPayload;
  draft?: ActualPayload | null;
  onSubmit: (actual: ActualPayload) => void;
  onDraftSave?: (actual: ActualPayload) => void;
  busy?: boolean;
  onAskCoach?: (exerciseName: string) => void;
  videos?: Record<string, ExerciseVideoInfo>;
  // One-time, behavior-gated first-run hints (Task 8): autosave reassurance near the top,
  // close-day explainer just above the close CTA. Default off so returning users see neither.
  showAutosaveHint?: boolean;
  showCloseDayHint?: boolean;
}) {
  const t = useTranslations('Today');
  const tClose = useTranslations('CloseDay');
  // initialBlocks is the mount-time snapshot of `planned` (overlaid with any stored
  // draft). If the coach mutates the plan mid-session via the mini-chat
  // (update_plan_item), router.refresh() updates the `planned` prop but this state
  // does NOT re-sync. Known v1 limitation.
  const [blocks, setBlocks] = useState<BlockState[]>(() => initialBlocks(planned, draft));
  // Snapshot planned at mount so columns can never disagree with the prefilled state
  // below (live-prop drift is the documented v1 plan-resync limitation).
  const [plannedAtMount] = useState(planned);
  // Per-exercise user-revealed optional columns, keyed `${bIdx}:${eIdx}`. Seeded at
  // mount from the initial blocks so a draft-restored weight/RPE keeps its column
  // visible even after the user clears the last value — visibility is monotonic.
  // (The hasWeight/hasRpe render-time guards below remain as the invariant safety net.)
  const [revealed, setRevealed] = useState<Record<string, { weight?: boolean; rpe?: boolean }>>(
    () => {
      const seed: Record<string, { weight?: boolean; rpe?: boolean }> = {};
      blocks.forEach((b, bIdx) => {
        b.exercises.forEach((ex, eIdx) => {
          const weight = ex.sets.some((s) => s.weight_kg !== undefined);
          const rpe = ex.sets.some((s) => s.rpe !== undefined);
          if (weight || rpe) seed[`${bIdx}:${eIdx}`] = { ...(weight && { weight }), ...(rpe && { rpe }) };
        });
      });
      return seed;
    },
  );
  const reveal = (key: string, col: 'weight' | 'rpe') =>
    setRevealed((prev) => ({ ...prev, [key]: { ...prev[key], [col]: true } }));
  const [mood, setMood] = useState<Mood | undefined>(draft?.felt);
  const [durationMin, setDurationMin] = useState<string>(
    draft?.duration_min !== undefined ? String(draft.duration_min) : '',
  );
  const [userNotes, setUserNotes] = useState<string>(draft?.user_notes ?? '');
  // Per-exercise notes reveal; a non-empty note keeps its textarea visible without this.
  // Seeded at mount from the initial blocks so a draft-restored note's textarea stays
  // mounted even if the user clears it mid-edit (otherwise it would unmount on empty).
  const [notesOpen, setNotesOpen] = useState<Record<string, boolean>>(() => {
    const seed: Record<string, boolean> = {};
    blocks.forEach((b, bIdx) => {
      b.exercises.forEach((ex, eIdx) => {
        if (ex.notes.trim().length > 0) seed[`${bIdx}:${eIdx}`] = true;
      });
    });
    return seed;
  });

  const updateSet = (bIdx: number, eIdx: number, sIdx: number, patch: Partial<SetRow>) => {
    setBlocks((prev) => {
      const next = cloneBlocks(prev);
      const ex = next[bIdx]?.exercises[eIdx];
      if (!ex) return prev;
      ex.sets[sIdx] = { ...ex.sets[sIdx], ...patch };
      return next;
    });
  };

  const addSet = (bIdx: number, eIdx: number) => {
    setBlocks((prev) => {
      const next = cloneBlocks(prev);
      const ex = next[bIdx]?.exercises[eIdx];
      if (!ex) return prev;
      const last = ex.sets[ex.sets.length - 1] ?? {};
      ex.sets.push({
        reps: last.reps,
        weight_kg: last.weight_kg,
        rpe: last.rpe,
        duration_sec: last.duration_sec,
        distance_m: last.distance_m,
      });
      return next;
    });
  };

  const removeSet = (bIdx: number, eIdx: number, sIdx: number) => {
    setBlocks((prev) => {
      const next = cloneBlocks(prev);
      const ex = next[bIdx]?.exercises[eIdx];
      if (!ex) return prev;
      ex.sets.splice(sIdx, 1);
      return next;
    });
  };

  const buildActual = (src: BlockState[]): ActualPayload => ({
    blocks: src.map((b) => ({
      name: b.name,
      exercises: b.exercises.map((ex) => {
        const sets = ex.sets.map((s) => {
          const out: SetRow = {};
          if (s.reps !== undefined) out.reps = s.reps;
          if (s.weight_kg !== undefined) out.weight_kg = s.weight_kg;
          if (s.rpe !== undefined) out.rpe = s.rpe;
          if (s.duration_sec !== undefined) out.duration_sec = s.duration_sec;
          if (s.distance_m !== undefined) out.distance_m = s.distance_m;
          if (s.notes && s.notes.length > 0) out.notes = s.notes;
          return out;
        });
        return {
          exercise_name: ex.exercise_name,
          sets,
          ...(ex.notes.trim() ? { notes: ex.notes.trim() } : {}),
        };
      }),
    })),
    ...(mood ? { felt: mood } : {}),
    ...(durationMin ? { duration_min: Number(durationMin) } : {}),
    ...(userNotes ? { user_notes: userNotes } : {}),
  });

  // Autosave: every edit (sets, notes, mood, duration, session notes) debounce-persists
  // the partial `actual` as a draft (PATCH, status stays `planned`) — no finalize, no
  // coach feedback, survives reload. Replaces the old explicit/Zrobione-triggered save:
  // from the user's perspective there is no manual save anymore.
  const autosaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Latest-ref so the debounced effect calls the current onDraftSave without listing it
  // as a dep (it's a fresh closure each parent render and would reset the timer).
  const onDraftSaveRef = useRef(onDraftSave);
  useEffect(() => {
    onDraftSaveRef.current = onDraftSave;
  });
  const mountedAutosave = useRef(false);
  useEffect(() => {
    // Skip the mount run: nothing changed yet, and an immediate PATCH of plan-derived
    // prefills would fabricate a draft the user never touched.
    if (!mountedAutosave.current) {
      mountedAutosave.current = true;
      return;
    }
    autosaveTimer.current = setTimeout(() => {
      onDraftSaveRef.current?.(buildActual(blocks));
    }, AUTOSAVE_DELAY_MS);
    return () => clearTimeout(autosaveTimer.current);
    // buildActual closes over mood/durationMin/userNotes; listing them keeps the draft
    // current when only a top-level field changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blocks, mood, durationMin, userNotes]);

  const submit = () => {
    // A finalize supersedes any queued autosave — its POST persists the (more complete)
    // actual, and a late PATCH would 409 against the now-done item anyway.
    clearTimeout(autosaveTimer.current);
    onSubmit(buildActual(blocks));
  };

  const setExerciseNotes = (bIdx: number, eIdx: number, value: string) => {
    setBlocks((prev) => {
      const next = cloneBlocks(prev);
      const ex = next[bIdx]?.exercises[eIdx];
      if (!ex) return prev;
      ex.notes = value;
      return next;
    });
  };

  // From the snapshot like all other planned rendering — a live read would show
  // a fresh coach note above stale exercise targets after a mid-session update.
  const coachNote = plannedAtMount.coach_notes;

  return (
    <FocusScrollProvider>
    <div className="flex flex-col gap-4">
      {showAutosaveHint && <p className="text-xs text-neutral-500 self-start">{t('autosaveHint')}</p>}
      {typeof plannedAtMount.estimated_duration_min === 'number' && (
        <p className="text-xs text-neutral-400 inline-flex items-center gap-1 self-start">
          <Clock className="size-3.5" aria-hidden />
          {formatApproxMinutes(plannedAtMount.estimated_duration_min)}
        </p>
      )}
      {coachNote && (
        <FocusUnit className="rounded-lg border border-sky-700/40 bg-sky-500/10 p-3">
          <p className="text-xs uppercase text-sky-300 mb-1">{t('coachNote')}</p>
          <p className="text-sm text-neutral-200 whitespace-pre-wrap">{coachNote}</p>
        </FocusUnit>
      )}

      {plannedAtMount.warmup && (
        <FocusUnit>
          <GuidanceCard title={t('warmupTitle')} guidance={plannedAtMount.warmup} />
        </FocusUnit>
      )}

      {blocks.map((b, bIdx) => (
        <div key={`${b.name}-${bIdx}`} className="flex flex-col gap-2">
          <h2 className="text-lg font-semibold">{b.name}</h2>
          {b.exercises.map((ex, eIdx) => {
            // Columns derive from the planned target (state holds only what the user edits).
            const exKey = `${bIdx}:${eIdx}`;
            const plannedEx = plannedAtMount.blocks[bIdx]?.exercises[eIdx];
            const base = columnsForTarget((plannedEx?.target ?? {}) as Record<string, unknown>);
            const targetNotes = plannedEx?.target.notes;
            const restSec = plannedEx?.target.rest_sec;
            const video = videos?.[ex.exercise_name];
            // A column is also forced visible when any set already holds a value for it —
            // otherwise a draft-restored weight/RPE (the target may not prescribe it, and
            // `revealed` doesn't survive a reload) would be hidden yet still submitted,
            // breaking the "every prefilled field has a visible column" invariant.
            const hasWeight = ex.sets.some((s) => s.weight_kg !== undefined);
            const hasRpe = ex.sets.some((s) => s.rpe !== undefined);
            const cols: Columns = {
              ...base,
              weight: base.weight || !!revealed[exKey]?.weight || hasWeight,
              rpe: base.rpe || !!revealed[exKey]?.rpe || hasRpe,
            };
            return (
            <FocusUnit key={`${ex.exercise_name}-${eIdx}`} className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-3 flex flex-col gap-2">
              {video ? (
                <ExerciseVideoToggle
                  videoId={video.videoId}
                  startSec={video.demoStartSec}
                  label={<span className="font-medium">{ex.exercise_name}</span>}
                  name={ex.exercise_name}
                />
              ) : (
                <p className="font-medium">{ex.exercise_name}</p>
              )}
              {targetNotes && (
                <p className="text-xs text-neutral-400 whitespace-pre-wrap">{targetNotes}</p>
              )}
              {restSec !== undefined && (
                <div className="flex items-center gap-2">
                  <p className="text-xs text-neutral-500">{`${t('restLabel')}: ${formatDuration(restSec)}`}</p>
                  <RestTimerButton
                    exerciseKey={exKey}
                    exerciseName={ex.exercise_name}
                    restSec={restSec}
                  />
                </div>
              )}
              <div className="flex items-center gap-3">
                {onAskCoach && (
                  <button
                    type="button"
                    onClick={() => onAskCoach(ex.exercise_name)}
                    className="text-xs text-sky-400 self-start inline-flex items-center gap-1"
                  >
                    <MessageCircle className="size-3.5" aria-hidden />
                    {t('askCoach')}
                  </button>
                )}
              </div>
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-2 text-[10px] uppercase tracking-wider text-neutral-500">
                  <span className="w-6" />
                  {cols.reps && <span className="w-20">{t('colReps')}</span>}
                  {cols.duration && <span className="w-20">{t('colDuration')}</span>}
                  {cols.distance && <span className="w-24">{t('colDistance')}</span>}
                  {cols.weight && <span className="w-24">{t('colWeight')}</span>}
                  {cols.rpe && (
                    <RpeHeader
                      label={t('colRpe')}
                      infoLabel={t('rpeInfoLabel')}
                      infoText={t('rpeInfoText')}
                    />
                  )}
                </div>
                {ex.sets.map((s, sIdx) => (
                  <div key={sIdx} className="flex items-center gap-2">
                    <span className="text-xs text-neutral-500 w-6">#{sIdx + 1}</span>
                    {cols.reps && (
                      <Input
                        type="number"
                        placeholder={t('colReps')}
                        value={s.reps ?? ''}
                        onChange={(e) => updateSet(bIdx, eIdx, sIdx, { reps: e.target.value === '' ? undefined : Number(e.target.value) })}
                        className="w-20 text-sm"
                      />
                    )}
                    {cols.duration && (
                      <Input
                        type="number"
                        placeholder={t('colDuration')}
                        value={s.duration_sec ?? ''}
                        onChange={(e) => updateSet(bIdx, eIdx, sIdx, { duration_sec: e.target.value === '' ? undefined : Number(e.target.value) })}
                        className="w-20 text-sm"
                      />
                    )}
                    {cols.distance && (
                      <Input
                        type="number"
                        placeholder={t('colDistance')}
                        value={s.distance_m ?? ''}
                        onChange={(e) => updateSet(bIdx, eIdx, sIdx, { distance_m: e.target.value === '' ? undefined : Number(e.target.value) })}
                        className="w-24 text-sm"
                      />
                    )}
                    {cols.weight && (
                      <Input
                        type="number"
                        placeholder={t('colWeight')}
                        value={s.weight_kg ?? ''}
                        onChange={(e) => updateSet(bIdx, eIdx, sIdx, { weight_kg: e.target.value === '' ? undefined : Number(e.target.value) })}
                        className="w-24 text-sm"
                      />
                    )}
                    {cols.rpe && (
                      <Input
                        type="number"
                        placeholder={t('colRpe')}
                        value={s.rpe ?? ''}
                        onChange={(e) => updateSet(bIdx, eIdx, sIdx, { rpe: e.target.value === '' ? undefined : Number(e.target.value) })}
                        className="w-20 text-sm"
                      />
                    )}
                    <button
                      type="button"
                      aria-label={t('removeSet')}
                      title={t('removeSet')}
                      onClick={() => removeSet(bIdx, eIdx, sIdx)}
                      className="text-neutral-500 hover:text-rose-400 px-1"
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => addSet(bIdx, eIdx)}
                  className="text-xs text-sky-400"
                >
                  {t('addSet')}
                </button>
                {!cols.weight && (
                  <button
                    type="button"
                    onClick={() => reveal(exKey, 'weight')}
                    className="text-xs text-neutral-500 hover:text-neutral-300"
                  >
                    {t('addWeightCol')}
                  </button>
                )}
                {!cols.rpe && (
                  <button
                    type="button"
                    onClick={() => reveal(exKey, 'rpe')}
                    className="text-xs text-neutral-500 hover:text-neutral-300"
                  >
                    {t('addRpeCol')}
                  </button>
                )}
                {!(ex.notes || notesOpen[exKey]) && (
                  <button
                    type="button"
                    onClick={() => setNotesOpen((prev) => ({ ...prev, [exKey]: true }))}
                    className="text-xs text-neutral-500 hover:text-neutral-300"
                  >
                    {t('addNote')}
                  </button>
                )}
              </div>
              {(ex.notes || notesOpen[exKey]) && (
                <Textarea
                  placeholder={t('exerciseNotes')}
                  value={ex.notes}
                  onChange={(e) => setExerciseNotes(bIdx, eIdx, e.target.value)}
                  rows={2}
                  className="text-sm"
                />
              )}
            </FocusUnit>
            );
          })}
        </div>
      ))}

      {plannedAtMount.cooldown && (
        <FocusUnit>
          <GuidanceCard title={t('cooldownTitle')} guidance={plannedAtMount.cooldown} />
        </FocusUnit>
      )}

      {/* Session wrap-up as one focus unit: mood/duration, notes, and the close CTA
          read as a single "finish the day" moment rather than three drifting cards. */}
      <FocusUnit className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <MoodPicker value={mood} onChange={setMood} />
          <div className="flex items-center gap-2">
            <span className="text-sm text-neutral-400">{t('duration')}</span>
            <Input
              type="number"
              value={durationMin}
              onChange={(e) => setDurationMin(e.target.value)}
              className="w-20 text-sm"
              placeholder="min"
            />
          </div>
        </div>

        <Textarea
          placeholder={t('userNotes')}
          value={userNotes}
          onChange={(e) => setUserNotes(e.target.value)}
          rows={2}
          className="text-sm"
        />

        {/* One session per day: logging it IS closing the day (finalize + summary +
            plan tomorrow). No "save" — edits already autosaved; no "save without
            closing" — that path only confused finalize with close. */}
        {showCloseDayHint && <p className="text-xs text-neutral-500">{t('closeDayHint')}</p>}
        <CloseDayBanner
          title={tClose('cardTitle')}
          subtitle={tClose('cardSubtitle')}
          action={
            <Button onClick={() => submit()} disabled={busy} className="bg-amber-500/30 hover:bg-amber-500/40">
              {busy ? tClose('starting') : tClose('start')}
            </Button>
          }
        />
      </FocusUnit>
    </div>
    </FocusScrollProvider>
  );
}
