import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentInput, PhotoRef, ClipRef } from '@/server/agent/types';
import type { LlmMessage, LlmTextPart } from '@/server/llm/provider';
import {
  getSelectedGoal,
  listChartDefs,
  listPlanWindow,
  listLiveWorkbookNotes,
  listOtherGoalsWithOutcome,
  listRecentSessions,
  listUnclosedDays,
  readGoalProfile,
  readGoalWorkbook,
  readUserProfile,
} from '@/server/db/queries';
import { buildKbIndex, getDataRoot } from '@/server/kb/fs';
import { listRecentPhotos, getOwnedPhotos, listAnalysesForPhotos } from '@/server/photos/store';
import { PHOTOS_INDEX_LIMIT } from '@/server/photos/validate';
import { listRecentClips, getOwnedClips, listAnalysesForClips } from '@/server/clips/store';
import type { ClipRow, ClipAnalysisRow } from '@/server/clips/store';
import { CLIPS_INDEX_LIMIT } from '@/server/clips/validate';
import { USER_TZ } from '@/lib/format';

// Single TZ source shared with the UI formatters lives in @/lib/format.
export { USER_TZ };

// Polish short weekday names. Intl returns "wt." with a trailing dot in pl-PL; we want
// "Wt" (consistent capitalisation, no dot) so the LLM sees uniform tokens.
const PL_WEEKDAY_SHORT: Record<number, string> = {
  0: 'Nd',
  1: 'Pon',
  2: 'Wt',
  3: 'Śr',
  4: 'Czw',
  5: 'Pt',
  6: 'Sob',
};

// Polish short weekday for a plain YYYY-MM-DD (no time/tz component).
function plWeekdayForDate(dateIso: string): string {
  const d = new Date(`${dateIso}T00:00:00Z`);
  return PL_WEEKDAY_SHORT[d.getUTCDay()] ?? '?';
}

// Describe a resolved plan-item date for a tool result: its short Polish weekday (the same
// `Pon Wt Śr Czw Pt Sob Nd` tokens the agent already sees in the [PLAN] preamble), and
// whether it is the turn's current local day (Europe/Warsaw). Lets the model immediately
// see which calendar day a weekday/relative `target` resolved to and self-correct.
export function describeResolvedDate(
  dateIso: string,
  now: Date,
  tz: string = USER_TZ,
): { date: string; weekday: string; today: boolean } {
  const todayIso = formatLocalTime(now, tz).slice(0, 10);
  return { date: dateIso, weekday: plWeekdayForDate(dateIso), today: dateIso === todayIso };
}

// Format a Date as it would read on a wall clock in Europe/Warsaw, with Polish weekday.
// Example: 2026-05-21 14:23 Wt
export function formatLocalTime(d: Date, tz: string = USER_TZ): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const dateStr = `${get('year')}-${get('month')}-${get('day')}`;
  const timeStr = `${get('hour')}:${get('minute')}`;
  // Weekday in the target timezone, derived from the local-day string so it stays
  // consistent across the DST boundary.
  const localDateStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d);
  const wd = plWeekdayForDate(localDateStr);
  return `${dateStr} ${timeStr} ${wd}`;
}

// How many of the most-recent unclosed days get full per-item detail; older ones
// collapse to a single count+range line so a long absence can't bloat the prompt.
const UNCLOSED_DETAIL_DAYS = 5;

// How many of the user's other (non-active, non-draft) goals appear in [OTHER_GOALS].
// A structured paused-goal index so the trainer knows they exist and can refer to them,
// without loading their full workbooks.
const OTHER_GOALS_LIMIT = 5;

const ANALYSES_PER_PHOTO = 2;
const ANALYSES_CHAR_BUDGET = 1500; // total chars the analyses lines may add to [PHOTOS_INDEX]

const ANALYSES_PER_CLIP = 2;
const CLIP_ANALYSES_CHAR_BUDGET = 1500; // total chars the analyses lines may add to [CLIPS_INDEX]

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

// Render the [UNCLOSED_DAYS] block body. Items must arrive ordered by date,
// oldest first — exactly what listUnclosedDays returns.
export function formatUnclosedDays(
  items: ReadonlyArray<{
    id: string;
    plannedDate: string;
    type: string;
    status: string;
    planned: unknown;
    actual: unknown;
  }>,
): string[] {
  if (items.length === 0) return ['(brak)'];

  const byDate = new Map<string, (typeof items)[number][]>();
  for (const it of items) {
    const arr = byDate.get(it.plannedDate) ?? [];
    arr.push(it);
    byDate.set(it.plannedDate, arr);
  }
  const dates = [...byDate.keys()]; // ascending (insertion order = query order)
  const recentCount = Math.min(UNCLOSED_DETAIL_DAYS, dates.length);
  const collapsed = dates.slice(0, dates.length - recentCount);
  const detail = dates.slice(dates.length - recentCount);

  const lines: string[] = [];
  if (collapsed.length > 0) {
    lines.push(
      `+ ${collapsed.length} wcześniejszych niezamkniętych dni (${collapsed[0]} → ${collapsed[collapsed.length - 1]})`,
    );
  }
  for (const date of detail) {
    lines.push(`[${date} ${plWeekdayForDate(date)}]`);
    for (const it of byDate.get(date)!) {
      const title = (it.planned as { title?: string })?.title ?? '(bez tytułu)';
      const logged =
        it.status === 'done' ? 'zalogowane' : it.actual ? 'częściowy log' : 'brak logu';
      lines.push(`  - ${it.id} ${it.type} "${title}" (status: ${it.status}, ${logged})`);
    }
  }
  return lines;
}

// Returns [start, end] ISO dates (YYYY-MM-DD) bounding the local week containing `now`.
// Week starts Monday (Polish convention). Used as the START anchor of the [PLAN] window
// (planWindowBounds below); the weekday→date RESOLVER does not use it (see forwardWeekDates).
export function currentWeekBounds(now: Date, tz: string = USER_TZ): { start: string; end: string } {
  const localYmd = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  const local = new Date(`${localYmd}T00:00:00Z`);
  const dayOfWeek = local.getUTCDay() === 0 ? 7 : local.getUTCDay(); // make Sunday=7
  const monday = new Date(local);
  monday.setUTCDate(monday.getUTCDate() - (dayOfWeek - 1));
  const sunday = new Date(monday);
  sunday.setUTCDate(sunday.getUTCDate() + 6);
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  return { start: fmt(monday), end: fmt(sunday) };
}

// The [PLAN] window shown to the model: from the Monday of the current ISO week (so this
// week's already-logged days stay visible — needed to answer "how many did I train this
// week?") through today+13. The forward reach is the fix for a real churn bug: with the
// old bare current-week window, on a Sunday (and late in the week) NEXT week's already-built
// days fell outside the shown week and were invisible, so the model would "helpfully"
// rebuild a forward week it simply couldn't see. today+13 guarantees the entire next ISO
// week is always in range, even on Monday (its farthest Sunday is 13 days out).
export function planWindowBounds(now: Date, tz: string = USER_TZ): { start: string; end: string } {
  const start = currentWeekBounds(now, tz).start;
  const todayIso = formatLocalTime(now, tz).slice(0, 10);
  const end = new Date(`${todayIso}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + 13);
  return { start, end: end.toISOString().slice(0, 10) };
}

// The forward-looking 7-day window [today, today+1, …, today+6] in the user's
// timezone (YYYY-MM-DD ascending). Each weekday appears exactly once across the 7
// dates, so it's the single source for BOTH the [TEN TYDZIEŃ] block AND the
// weekday→date resolver: a weekday token maps unambiguously to its next occurrence
// ≥ today, never a past date. The model's cited dates and the server-resolved
// add_plan_item dates therefore always agree. Anchors on `now`'s local calendar date,
// so close_day (which passes now = the closed date) windows from the closed date.
export function forwardWeekDates(now: Date, tz: string = USER_TZ): string[] {
  const todayIso = formatLocalTime(now, tz).slice(0, 10);
  const out: string[] = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(`${todayIso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + i);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

// Maps Polish weekday spellings (short + full, case/diacritic-insensitive) AND their
// English equivalents to a Monday=0..Sunday=6 index. The resolver finds the matching
// weekday within the forward 7-day window (forwardWeekDates), so the index is just used
// to identify which weekday a token names — not to offset from a Monday.
// Diacritics are normalized away first (śr→sr, czw stays), so "śr"/"sr"/"sroda" all hit Wed.
const WEEKDAY_INDEX: Record<string, number> = {
  // Polish short
  pon: 0, wt: 1, sr: 2, czw: 3, pt: 4, sob: 5, nd: 6,
  // Polish full
  poniedzialek: 0, wtorek: 1, sroda: 2, czwartek: 3, piatek: 4, sobota: 5, niedziela: 6,
  // English (full + common short)
  monday: 0, tuesday: 1, wednesday: 2, thursday: 3, friday: 4, saturday: 5, sunday: 6,
  mon: 0, tue: 1, tues: 1, wed: 2, thu: 3, thur: 3, thurs: 3, fri: 4, sat: 5, sun: 6,
};

function stripDiacritics(s: string): string {
  // Strip combining marks (U+0300–U+036F); ł has no NFD decomposition so map it explicitly.
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l');
}

// Resolve a date spec to a concrete YYYY-MM-DD in the user's timezone, relative to `now`.
// Accepts (case/diacritic-insensitive, trimmed):
//   - a literal YYYY-MM-DD                              → passed through unchanged
//   - "dziś" / "dzisiaj" / "today"                      → today's local date
//   - "jutro" / "tomorrow"                              → today + 1
//   - "pojutrze"                                        → today + 2
//   - "+N" (N a non-negative integer, "+0".."+30")     → today + N
//   - a Polish/English weekday (short or full)          → that weekday's NEXT occurrence
//     ≥ today (today itself if it matches), found in the forward 7-day window
//     (forwardWeekDates, same window [TEN TYDZIEŃ] lists)
// Returns null when the spec is unrecognized; callers surface a clear tool error so a
// typo never silently lands on the wrong day. The weekday rule resolves forward (next
// occurrence ≥ today), so it never lands on a past date — and the resolved date always
// equals a row in [TEN TYDZIEŃ], eliminating off-by-week drift.
export function resolvePlannedDate(spec: string, now: Date, tz: string = USER_TZ): string | null {
  const raw = spec.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;

  // The user-local calendar date of `now` (formatLocalTime is the file's single
  // Date→local-YYYY-MM-DD idiom; its first 10 chars are that date).
  const todayIso = formatLocalTime(now, tz).slice(0, 10);
  const addDays = (n: number): string => {
    const d = new Date(`${todayIso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };

  const key = stripDiacritics(raw.toLowerCase());

  if (key === 'dzis' || key === 'dzisiaj' || key === 'today') return todayIso;
  if (key === 'jutro' || key === 'tomorrow') return addDays(1);
  if (key === 'pojutrze') return addDays(2);

  const rel = /^\+(\d{1,3})$/.exec(key);
  if (rel) {
    const n = Number(rel[1]);
    if (n >= 0 && n <= 365) return addDays(n);
    return null;
  }

  const wd = WEEKDAY_INDEX[key];
  if (wd !== undefined) {
    // WEEKDAY_INDEX is Mon=0..Sun=6; JS getUTCDay is Sun=0..Sat=6. Map to the JS day
    // number, then pick the one date in the forward window whose weekday matches — its
    // next occurrence ≥ today (today included).
    const jsDay = (wd + 1) % 7;
    return (
      forwardWeekDates(now, tz).find(
        (d) => new Date(`${d}T00:00:00Z`).getUTCDay() === jsDay,
      ) ?? null
    );
  }

  return null;
}

const promptCache = new Map<string, string>();
async function loadPrompt(file: string): Promise<string> {
  const cached = promptCache.get(file);
  if (cached) return cached;
  const text = await readFile(path.join(process.cwd(), 'src/server/agent/prompts', file), 'utf8');
  promptCache.set(file, text);
  return text;
}

// The system instruction is state-conditional: the onboarding playbook ships only while
// the turn is in onboarding mode (selected goal draft/absent — resolveTurnGating). The
// base file is complete on its own; appending the onboarding file reproduces the full
// pre-split document, so cross-references ("see Tone", "principle 2") resolve upward.
export async function buildSystemInstruction(opts: { onboarding: boolean }): Promise<string> {
  const base = await loadPrompt('system.en.md');
  if (!opts.onboarding) return base;
  return `${base}\n${await loadPrompt('system-onboarding.en.md')}`;
}

// The trainer is text-only: a sent photo is shown as its stored Polish description,
// explicitly framed as derived from a user photo. A photo with no description yet
// (describer failed or still pending) degrades to a placeholder — never bytes.
function neutralPhotoDescParts(
  refs: PhotoRef[] | undefined,
  descById: Map<string, { description: string | null }>,
): LlmTextPart[] {
  if (!refs || refs.length === 0) return [];
  return refs.map((ref) => {
    const d = descById.get(ref.id);
    return d?.description
      ? { type: 'text', text: `[Zdjęcie od użytkownika — id ${ref.id} — opis na podstawie fotografii:\n${d.description}]` }
      : { type: 'text', text: `[Zdjęcie od użytkownika — id ${ref.id} — opis chwilowo niedostępny]` };
  });
}

// Shared photo-description fetch for the neutral buildInitialMessages builder. One
// query covers every referenced photo across the current turn plus history.
async function fetchPhotoDescriptions(
  input: AgentInput,
): Promise<Map<string, { description: string | null }>> {
  const allRefs: PhotoRef[] = [
    ...(input.photos ?? []),
    ...input.recentMessages.flatMap((m) => m.photos ?? []),
  ];
  const descById = new Map<string, { description: string | null }>();
  if (allRefs.length > 0) {
    const rows = await getOwnedPhotos(input.userId, allRefs.map((r) => r.id));
    for (const r of rows) descById.set(r.id, { description: r.description });
  }
  return descById;
}

// The current message's clip is injected as the id-prefixed overview marker (spec §7) —
// built from the pass-1 watch row, never video bytes. A clip whose overview never landed
// (watch failed) degrades to a placeholder marker.
function currentClipMarkerPart(clip: ClipRef, row: ClipRow | undefined): LlmTextPart {
  if (row && row.exercise) {
    const dur = row.durationSec != null ? `~${row.durationSec}s` : '~?s';
    const angle = row.angle ?? '?';
    const angleNote = row.angleNote ?? '?';
    const motion = row.motion ?? '?';
    const start = row.segmentStart ?? 0;
    const end = row.segmentEnd ?? (row.durationSec ?? 0);
    const observations = (row.observations ?? []).join(', ') || '(brak)';
    return {
      type: 'text',
      text: `[Nagranie od użytkownika — id ${clip.id} — ${dur}, ujęcie: ${angle} (${angleNote}); ćwiczenie: ${row.exercise}; ruch: ${motion}; segment ${start}–${end}s; warto przyjrzeć się: ${observations}. Aby uzyskać szczegółową analizę z klatkami wywołaj analyze_clip (dodaj kontekst: cel, staż, na co zwrócić uwagę).]`,
    };
  }
  return { type: 'text', text: `[Nagranie od użytkownika — id ${clip.id} — nie udało się obejrzeć nagrania]` };
}

// For an in-window historical clip that has a deep analysis, surface its latest critique as
// a text marker so it survives context compaction (spec §7 history injection). No bytes.
function historicalClipMarkerParts(
  refs: ClipRef[] | undefined,
  latestAnalysisByClip: Map<string, string>,
): LlmTextPart[] {
  if (!refs || refs.length === 0) return [];
  const parts: LlmTextPart[] = [];
  for (const ref of refs) {
    const analysis = latestAnalysisByClip.get(ref.id);
    if (analysis) {
      parts.push({
        type: 'text',
        text: `[Nagranie od użytkownika — id ${ref.id} — analiza techniki:\n${analysis}]`,
      });
    }
  }
  return parts;
}

// Shared clip-row fetch for the neutral buildInitialMessages builder. One query covers the
// current turn's clip plus every clip referenced across history; a second fetches their
// latest deep analysis so a historical clip's critique resurfaces beneath its turn.
async function fetchClipContext(
  input: AgentInput,
): Promise<{ rowsById: Map<string, ClipRow>; latestAnalysisByClip: Map<string, string> }> {
  const allRefs: ClipRef[] = [
    ...(input.clip ? [input.clip] : []),
    ...input.recentMessages.flatMap((m) => (m.clip ? [m.clip] : [])),
  ];
  const rowsById = new Map<string, ClipRow>();
  const latestAnalysisByClip = new Map<string, string>();
  if (allRefs.length === 0) return { rowsById, latestAnalysisByClip };
  const ids = allRefs.map((r) => r.id);
  const [rows, analyses] = await Promise.all([
    getOwnedClips(input.userId, ids),
    listAnalysesForClips(ids),
  ]);
  for (const r of rows) rowsById.set(r.id, r);
  // analyses arrive newest-first — the first one seen per clip is the latest.
  for (const a of analyses) {
    if (!latestAnalysisByClip.has(a.clipId)) latestAnalysisByClip.set(a.clipId, a.analysis);
  }
  return { rowsById, latestAnalysisByClip };
}

function fmt(obj: unknown): string {
  return typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2);
}

// Render the [USER_PROFILE] section: a header carrying the last-updated date (a
// staleness signal the agent uses to decide when to refresh — see the close_day
// memory-refresh step), `basics` as a compact line, and the free-form `notes` as
// markdown verbatim. The verbatim markdown is far more legible to the model than
// the previous escaped-JSON blob, mirrors how [GOAL_WORKBOOK] is shown, and makes
// "reproduce the existing note and extend it" trivial when it calls update_user_profile.
export function formatUserProfileSection(
  profile: { data?: unknown; updatedAt?: Date } | null,
): string[] {
  const updated = profile?.updatedAt
    ? ` (zaktualizowano: ${formatLocalTime(profile.updatedAt).slice(0, 10)})`
    : '';
  const header = `[USER_PROFILE]${updated}`;
  const data = (profile?.data ?? null) as Record<string, unknown> | null;
  if (!data || Object.keys(data).length === 0) {
    return [header, '(brak — użytkownik nie podał jeszcze danych)'];
  }
  const { basics, notes, ...rest } = data as {
    basics?: unknown;
    notes?: unknown;
  } & Record<string, unknown>;
  const body: string[] = [];
  if (basics && typeof basics === 'object' && Object.keys(basics).length > 0) {
    body.push(`basics: ${JSON.stringify(basics)}`);
  }
  if (typeof notes === 'string' && notes.trim().length > 0) {
    if (body.length > 0) body.push('');
    body.push(notes);
  }
  // Forward-safety: never silently hide an unexpected key from the agent.
  if (Object.keys(rest).length > 0) {
    if (body.length > 0) body.push('');
    body.push(fmt(rest));
  }
  // basics empty and notes blank (e.g. a degenerate `{ basics: {}, notes: '' }`)
  // → read as "no data" rather than dumping empty fields.
  if (body.length === 0) return [header, '(brak — użytkownik nie podał jeszcze danych)'];
  return [header, ...body];
}

async function buildPreamble(input: AgentInput, now: Date): Promise<string> {
  const sections: string[] = [];

  // Fire the independent top-level queries in parallel.
  // We always resolve the *viewed* goal rather than trusting input.activeGoalId — keeps the
  // preamble accurate even if the agent created or paused a goal earlier in this
  // conversation. Cheap indexed lookups.
  const [profile, selectedGoal, otherGoals, kbIndex, photoRows, clipRows] = await Promise.all([
    readUserProfile(input.userId),
    getSelectedGoal(input.userId),
    listOtherGoalsWithOutcome(input.userId, OTHER_GOALS_LIMIT),
    buildKbIndex(getDataRoot(), input.userId),
    listRecentPhotos(input.userId, PHOTOS_INDEX_LIMIT),
    listRecentClips(input.userId, CLIPS_INDEX_LIMIT),
  ]);
  // A draft has no plan/workbook/charts yet and the agent is mid-onboarding for it; treat it
  // like "no active goal" for section rendering (the [OTHER_GOALS]/dossier give the context).
  const activeGoal = selectedGoal && selectedGoal.status !== 'draft' ? selectedGoal : null;

  const analyses = photoRows.length > 0
    ? await listAnalysesForPhotos(photoRows.map((p) => p.id))
    : [];
  const analysesByPhoto = new Map<string, typeof analyses>();
  for (const a of analyses) {
    const arr = analysesByPhoto.get(a.photoId) ?? [];
    if (arr.length < ANALYSES_PER_PHOTO) arr.push(a); // analyses is newest-first
    analysesByPhoto.set(a.photoId, arr);
  }

  const clipAnalyses = clipRows.length > 0
    ? await listAnalysesForClips(clipRows.map((c) => c.id))
    : [];
  const analysesByClip = new Map<string, ClipAnalysisRow[]>();
  for (const a of clipAnalyses) {
    const arr = analysesByClip.get(a.clipId) ?? [];
    if (arr.length < ANALYSES_PER_CLIP) arr.push(a); // clipAnalyses is newest-first
    analysesByClip.set(a.clipId, arr);
  }

  for (const line of formatUserProfileSection(profile)) sections.push(line);
  sections.push('');

  // [OTHER_GOALS]: a structured index of the user's other goals, rendered independently
  // of the active goal so it also shows during onboarding/drafts. Omitted when empty.
  if (otherGoals.length > 0) {
    sections.push('[OTHER_GOALS]');
    for (const g of otherGoals) {
      const summary = (g.outcome ?? g.statement ?? '').toString().slice(0, 200) || '(brak opisu)';
      const when = g.completedAt
        ? `ukończony ${formatLocalTime(g.completedAt).slice(0, 10)}`
        : `ostatnio aktywny ${formatLocalTime(g.lastActivityAt).slice(0, 10)}`;
      sections.push(`- [${g.id}] ${g.name} — ${summary} — ${when}`);
    }
    sections.push('');
  }

  // [TEN TYDZIEŃ]: the forward 7-day window [today … today+6] with Polish weekday short
  // names, so the model cites/uses exact dates instead of computing weekday→date (F5).
  // today leads the list and gets "← dziś". Rendered for every turn (incl. onboarding) —
  // the model needs concrete dates to plan the first days too. Same forward window the
  // weekday→date resolver in add_plan_item uses, so a weekday always resolves to its
  // next occurrence ≥ today (a row shown here), never a past date.
  const todayIso = formatLocalTime(now).slice(0, 10);
  sections.push('[TEN TYDZIEŃ]');
  for (const date of forwardWeekDates(now)) {
    sections.push(`- ${plWeekdayForDate(date)} ${date}${date === todayIso ? ' ← dziś' : ''}`);
  }
  sections.push('');

  if (activeGoal) {
    const planWindow = planWindowBounds(now);
    // todayIso (the user-local YYYY-MM-DD) is computed once above for [TEN TYDZIEŃ].

    // The comeback/reconcile [UNCLOSED_DAYS] nag is chat-only. The close_day job
    // must not see it: a close_day job for date X would find X itself listed (its
    // summary isn't written yet), and the nag competes with the job's actual task.
    // Skip the query entirely off-chat.
    const inChat = input.invocationContext === undefined || input.invocationContext === 'chat';

    // Fire the goal-scoped queries in parallel.
    const [goalProfileRow, workbook, planWindowItems, recent, chartDefs, unclosed] = await Promise.all([
      readGoalProfile(activeGoal.id),
      readGoalWorkbook(activeGoal.id),
      listPlanWindow(activeGoal.id, planWindow.start, planWindow.end),
      listRecentSessions(activeGoal.id, 5),
      listChartDefs(activeGoal.id),
      inChat ? listUnclosedDays(activeGoal.id, todayIso) : Promise.resolve(null),
    ]);

    sections.push('[ACTIVE_GOAL]');
    // completion is orthogonal to status — a completed goal stays active + loggable. Surface the
    // completion date here (it only appears in [OTHER_GOALS] otherwise, which excludes the active
    // goal) so the coach doesn't forget it already achieved the goal it's still coaching.
    const completedLine = activeGoal.completedAt
      ? `\nukończony: ${formatLocalTime(activeGoal.completedAt).slice(0, 10)}`
      : '';
    sections.push(
      `name: ${activeGoal.name}\nstarted_at: ${activeGoal.startedAt.toISOString().slice(0, 10)}\ntarget_date: ${activeGoal.targetDate ?? '(brak)'}\nstatus: ${activeGoal.status}${completedLine}`,
    );
    sections.push('');

    sections.push('[ACTIVE_GOAL_PROFILE]');
    sections.push(goalProfileRow && goalProfileRow.data ? fmt(goalProfileRow.data) : '(brak)');
    sections.push('');

    sections.push('[GOAL_WORKBOOK]');
    sections.push(workbook && workbook.markdown ? workbook.markdown : '(pusty)');
    const liveNotes = await listLiveWorkbookNotes(activeGoal.id);
    if (liveNotes.length > 0) {
      sections.push('');
      sections.push('## Dziennik (nowe notatki od ostatniej kompaktacji)');
      for (const n of liveNotes) {
        sections.push(`[${formatLocalTime(n.createdAt)}]\n${n.note}`);
      }
    }
    sections.push('');

    sections.push(`[PLAN] (${planWindow.start} – ${planWindow.end})`);
    if (planWindowItems.length === 0) {
      sections.push('(brak)');
    } else {
      for (const pi of planWindowItems) {
        const planned = pi.planned as { title?: string };
        sections.push(
          `- ${pi.id} ${pi.plannedDate} ${pi.type} "${planned.title ?? '(bez tytułu)'}" ${pi.status}`,
        );
      }
    }
    sections.push('');

    sections.push('[RECENT_SESSIONS]');
    if (recent.length === 0) {
      sections.push('(brak)');
    } else {
      for (const s of recent) {
        const ts = s.completedAt ? s.completedAt.toISOString() : '?';
        sections.push(`- ${s.id} ${ts} (${s.plannedDate}) ${(s.planned as { title?: string }).title ?? ''}`);
      }
    }
    sections.push('');

    if (inChat) {
      sections.push('[UNCLOSED_DAYS]');
      for (const line of formatUnclosedDays(unclosed ?? [])) sections.push(line);
      sections.push('');
    }

    sections.push('[CHART_DEFINITIONS]');
    if (chartDefs.length === 0) {
      sections.push('(brak)');
    } else {
      for (const c of chartDefs) sections.push(`- ${c.id} "${c.name}": ${JSON.stringify(c.spec)}`);
    }
    sections.push('');
  }

  sections.push('[KB_INDEX]');
  if (kbIndex.length === 0) {
    sections.push('(brak)');
  } else {
    for (const e of kbIndex) {
      sections.push(`- ${e.relPath} — ${e.description}. Last updated ${e.lastModified.toISOString().slice(0, 10)}.`);
    }
  }

  sections.push('');
  sections.push('[PHOTOS_INDEX]');
  if (photoRows.length === 0) {
    sections.push('(brak)');
  } else {
    let analysisCharBudget = ANALYSES_CHAR_BUDGET;
    for (const p of photoRows) {
      const date = formatLocalTime(p.createdAt).slice(0, 10);
      const note = p.agentNote ?? p.caption ?? '(bez opisu)';
      sections.push(`- ${p.id} ${date} [${p.kind ?? '?'}] ${note}`);
      for (const a of analysesByPhoto.get(p.id) ?? []) {
        const aDate = formatLocalTime(a.createdAt).slice(0, 10);
        const line = `    · analiza ${aDate}: ${truncate(a.answer, 120)} (pyt: ${truncate(a.question, 80)})`;
        if (line.length > analysisCharBudget) break; // budget spent — drop remaining (older) lines
        analysisCharBudget -= line.length;
        sections.push(line);
      }
    }
  }

  // [CLIPS_INDEX] mirrors [PHOTOS_INDEX]: recent clips as one-liners from the pass-1
  // overview, each clip's most-recent ≤2 deep analyses hung beneath, oldest dropped once a
  // global char budget is spent. Text only — never video bytes.
  sections.push('');
  sections.push('[CLIPS_INDEX]');
  if (clipRows.length === 0) {
    sections.push('(brak)');
  } else {
    let clipAnalysisCharBudget = CLIP_ANALYSES_CHAR_BUDGET;
    for (const c of clipRows) {
      const date = formatLocalTime(c.createdAt).slice(0, 10);
      sections.push(`- ${c.id} ${date} ${c.exercise ?? '(nieobejrzane)'} [${c.angle ?? '?'}]`);
      for (const a of analysesByClip.get(c.id) ?? []) {
        const aDate = formatLocalTime(a.createdAt).slice(0, 10);
        const line = `    · analiza ${aDate}: ${truncate(a.analysis, 120)} (focus: ${truncate(a.question, 80)})`;
        if (line.length > clipAnalysisCharBudget) break; // budget spent — drop remaining (older) lines
        clipAnalysisCharBudget -= line.length;
        sections.push(line);
      }
    }
  }

  return sections.join('\n');
}

// Build the per-turn conversation as provider-neutral LlmMessage[]. Each historical
// message is prefixed with the time it was sent (in the user's local timezone) so the
// LLM can reason about elapsed time. The new user message gets a "now" preamble so the
// LLM has unambiguous "current time" context. The system prompt documents these
// conventions so the LLM treats the bracketed metadata as context, not user input.
//
// The first message is a structured user-role preamble loading the agent's working
// memory: USER_PROFILE, ACTIVE_GOAL(_PROFILE), GOAL_WORKBOOK, PLAN,
// RECENT_SESSIONS, UNCLOSED_DAYS, CHART_DEFINITIONS, KB_INDEX. See spec §7.2.
//
// Assistant history maps to role 'assistant' (the per-provider adapter lowers it to
// e.g. Gemini's 'model'). The time-prefix conventions ([Teraz: ...] preamble,
// [YYYY-MM-DD HH:MM Wd] history) follow CLAUDE.md "Time and locale".
export async function buildInitialMessages(input: AgentInput): Promise<LlmMessage[]> {
  const now = input.now ?? new Date();

  const preamble = await buildPreamble(input, now);
  const preambleMessage: LlmMessage = { role: 'user', parts: [{ type: 'text', text: preamble }] };

  const descById = await fetchPhotoDescriptions(input);
  const { rowsById: clipRowsById, latestAnalysisByClip } = await fetchClipContext(input);

  // Each history turn carries its time-prefixed content plus any neutralized photo
  // descriptions and (for a clip with a deep analysis) the clip-technique marker. User
  // turns keep these as discrete text parts; assistant turns have no `parts` field in the
  // neutral union (it models a produced turn as text + toolCalls), so we fold the parts
  // into the single `text` the adapters replay.
  const history: LlmMessage[] = input.recentMessages.map((m) => {
    const parts: LlmTextPart[] = [
      { type: 'text', text: `[${formatLocalTime(m.createdAt)}]\n${m.content}` },
      ...neutralPhotoDescParts(m.photos, descById),
      ...historicalClipMarkerParts(m.clip ? [m.clip] : undefined, latestAnalysisByClip),
    ];
    if (m.role === 'assistant') {
      return { role: 'assistant', text: parts.map((p) => p.text).join('\n'), toolCalls: [] };
    }
    return { role: 'user', parts };
  });

  const nowLine = `[Teraz: ${formatLocalTime(now)} ${USER_TZ}]`;
  const finalMessage: LlmMessage = {
    role: 'user',
    parts: [
      { type: 'text', text: `${nowLine}\n\n${input.userMessage}` },
      ...neutralPhotoDescParts(input.photos, descById),
      ...(input.clip ? [currentClipMarkerPart(input.clip, clipRowsById.get(input.clip.id))] : []),
    ],
  };

  return [preambleMessage, ...history, finalMessage];
}
