// Seed data for the landing's real-component renders. No DB, no auth — these plain
// objects stand in for DB rows and are passed as props exactly as the real pages do.
// Polish text here is *content* (plan-item titles, chat messages), so it lives inline
// rather than in messages/pl.json (same category as DB-sourced plan/workbook text).
import type { PlanGridItem } from '@/ui/plan/PlanWeekGrid';
import type { PlanItemReadonlyRow } from '@/ui/plan/PlanItemReadonly';
import type { ExerciseVideoInfo } from '@/ui/today';
import type { ChartPoint } from '@/ui/charts/ChartLine';
import type { StructuredForm } from '@/server/agent/types';
import type { PlannedPayload, ActualPayload } from '@/server/agent/shapes';

// A fixed "today" (a Monday) keeps the landing deterministic — no Date.now().
export const DEMO_TODAY = '2026-06-15';

// ---- Planned sessions ----

const pullPlanned: PlannedPayload = {
  title: 'Podciągnięcia — siła',
  blocks: [
    {
      name: 'Seria główna',
      exercises: [
        { exercise_name: 'Podciągnięcia nachwytem', target: { sets: 4, reps: { min: 4, max: 6 }, weight_kg: 'BW', rest_sec: 180 } },
        { exercise_name: 'Negatywy jednorącz', target: { sets: 3, reps: 3, rest_sec: 180, notes: 'Opuszczaj się ok. 5 sekund.' } },
        { exercise_name: 'Martwy zwis', target: { sets: 3, duration_sec: 30, rest_sec: 90 } },
      ],
    },
  ],
  estimated_duration_min: 45,
  warmup: { duration_min: 8, notes: 'Krążenia ramion, aktywacja łopatek, lekkie zwisy.' },
  coach_notes: 'Pełny zakres ruchu i ściąganie łopatek w dół. Jakość ponad ilość.',
};

const pushPlanned: PlannedPayload = {
  title: 'Push — klatka i triceps',
  blocks: [
    {
      name: 'Seria główna',
      exercises: [
        { exercise_name: 'Pompki na poręczach (dipy)', target: { sets: 4, reps: { min: 6, max: 10 }, weight_kg: 'BW', rest_sec: 150 } },
        { exercise_name: 'Pompki klasyczne', target: { sets: 3, reps: 15, rest_sec: 90 } },
      ],
    },
  ],
  estimated_duration_min: 40,
};

const mobilityPlanned: PlannedPayload = {
  title: 'Mobilność i skill',
  blocks: [
    {
      name: 'Skill',
      exercises: [
        { exercise_name: 'Scapular pulls', target: { sets: 4, reps: 8, rest_sec: 60 } },
        { exercise_name: 'Mobilność nadgarstków', target: { sets: 2, duration_sec: 60 } },
      ],
    },
  ],
  estimated_duration_min: 25,
};

// ---- Logged (actual) sessions ----

const pullActual: ActualPayload = {
  blocks: [
    {
      name: 'Seria główna',
      exercises: [
        { exercise_name: 'Podciągnięcia nachwytem', sets: [{ reps: 6 }, { reps: 5 }, { reps: 5 }, { reps: 4 }] },
        { exercise_name: 'Negatywy jednorącz', sets: [{ reps: 3 }, { reps: 3 }, { reps: 2 }] },
        { exercise_name: 'Martwy zwis', sets: [{ duration_sec: 35 }, { duration_sec: 30 }, { duration_sec: 28 }] },
      ],
    },
  ],
  felt: 'good',
  duration_min: 47,
};

const pushActual: ActualPayload = {
  blocks: [
    {
      name: 'Seria główna',
      exercises: [
        { exercise_name: 'Pompki na poręczach (dipy)', sets: [{ reps: 10 }, { reps: 9 }, { reps: 8 }, { reps: 7 }] },
        { exercise_name: 'Pompki klasyczne', sets: [{ reps: 15 }, { reps: 14 }, { reps: 12 }] },
      ],
    },
  ],
  felt: 'great',
  duration_min: 38,
};

const mobilityActual: ActualPayload = {
  blocks: [
    { name: 'Skill', exercises: [{ exercise_name: 'Scapular pulls', sets: [{ reps: 8 }, { reps: 8 }, { reps: 8 }, { reps: 8 }] }] },
  ],
  felt: 'good',
};

// ---- Today screen (PlanItemReadonly, done session with results) ----

export const TODAY_ITEM: PlanItemReadonlyRow = {
  id: 'today',
  type: 'strength',
  status: 'done',
  planned: pullPlanned,
  actual: pullActual,
};

// ---- Video screen (PlanItemReadonly, planned + technique links) ----

// Full pullPlanned (all three exercises + warmup + coach notes): now that the frame renders
// a true-scale ~793px logical viewport, the expanded embed player plus all three rows,
// the warmup line, coach notes and the "Otwórz na YouTube" link all fit — matching the
// density of the real app rather than a sparse single-row mock.
const videoPlanned: PlannedPayload = { ...pullPlanned };

export const VIDEO_ITEM: PlanItemReadonlyRow = {
  id: 'video',
  type: 'strength',
  status: 'planned',
  planned: videoPlanned,
};

// The exercise whose technique video renders already expanded.
export const VIDEO_OPEN_EXERCISE = 'Podciągnięcia nachwytem';

export const VIDEO_MAP: Record<string, ExerciseVideoInfo> = {
  'Podciągnięcia nachwytem': { id: 'vid-pull', url: 'https://www.youtube.com/watch?v=rmdn5X_KLkY', videoId: 'rmdn5X_KLkY', demoStartSec: 0 },
  'Negatywy jednorącz': { id: 'vid-neg', url: 'https://www.youtube.com/watch?v=eGo4IYlbE5g', videoId: 'eGo4IYlbE5g', demoStartSec: 0 },
  'Martwy zwis': { id: 'vid-hang', url: 'https://www.youtube.com/watch?v=J4Sb-iQedCI', videoId: 'J4Sb-iQedCI', demoStartSec: 0 },
};

// ---- Week grid (PlanWeekGrid, 2 weeks: a done past week + the current week) ----

export const WEEK_ITEMS: PlanGridItem[] = [
  // Past week (06-08 .. 06-14): completed.
  { id: 'w-0608', plannedDate: '2026-06-08', type: 'strength', status: 'done', planned: pullPlanned, actual: pullActual },
  { id: 'w-0610', plannedDate: '2026-06-10', type: 'strength', status: 'done', planned: pushPlanned, actual: pushActual },
  { id: 'w-0612', plannedDate: '2026-06-12', type: 'strength', status: 'done', planned: pullPlanned, actual: pullActual },
  { id: 'w-0613', plannedDate: '2026-06-13', type: 'mobility', status: 'done', planned: mobilityPlanned, actual: mobilityActual },
  // Current week (06-15 = today .. 06-21): today done, the rest planned.
  { id: 'w-0615', plannedDate: '2026-06-15', type: 'strength', status: 'done', planned: pullPlanned, actual: pullActual },
  { id: 'w-0617', plannedDate: '2026-06-17', type: 'strength', status: 'planned', planned: pushPlanned },
  { id: 'w-0619', plannedDate: '2026-06-19', type: 'strength', status: 'planned', planned: pullPlanned },
  { id: 'w-0620', plannedDate: '2026-06-20', type: 'mobility', status: 'planned', planned: mobilityPlanned },
];

// ---- Progress chart ----

export const CHART_NAME = 'Maks. powtórzenia — podciągnięcia';
export const CHART_POINTS: ChartPoint[] = [
  { t: 'Lut', val: 5 },
  { t: 'Mar', val: 6 },
  { t: 'Kwi', val: 8 },
  { t: 'Maj', val: 9 },
  { t: 'Cze', val: 11 },
];

// ---- Daily questionnaire (real StructuredForm) ----

// Single-question form: the phone-frame screen is fixed-height + overflow-hidden,
// so one tap-question fully shows the interaction without clipping the submit button.
export const DAILY_FORM: StructuredForm = {
  prompt: 'Krótki check-in przed treningiem.',
  questions: [
    {
      type: 'single_select',
      key: 'feel',
      question: 'Jak się dziś czujesz?',
      options: [
        { value: 'great', label: 'Świetnie 💪' },
        { value: 'ok', label: 'Nieźle 🙂' },
        { value: 'tired', label: 'Zmęczony 😴' },
      ],
    },
  ],
};

// ---- Chat scenes (real <Message> bubbles) ----
// Illustrative coach-voice copy written in the product's real tone: concrete numbers,
// memory of past sessions, and the "why" — not generic chatbot filler.

export const HERO_USER_MSG = 'Zrobione! Ostatnia seria była ciężka.';
export const HERO_AI_MSG =
  'Widzę — 5 powtórzeń z **6 kg**. Tydzień temu ta sama seria była na granicy, a dziś miałeś zapas. W piątek spróbujemy 7 kg. Lewy łokieć bez sygnałów?';

export const CONTEXT_USER_MSG = 'Boli mnie nadgarstek przy podciąganiu — co robić?';
export const CONTEXT_AI_MSG =
  'Spróbuj chwytu neutralnego (dłonie do siebie) i rozgrzej nadgarstki krążeniami. Jeśli ból nie ustąpi, dziś zrób negatywy zamiast pełnych powtórzeń — zapiszę to w planie.';

// Illustrative equipment-photo exchange: the user sends one photo of the wall bars and
// the trainer inventories everything on it.
export const EQUIPMENT_CAPTION = 'Mam takie rzeczy na drabince.';
export const EQUIPMENT_REPLY =
  'Idealne warunki! **Drewniana drabinka z drążkiem**, kółka i pełen zestaw gum — masz wszystko na rok pracy, nic nie musisz dokupywać.';
export const EQUIPMENT_SRC = '/landing/equipment.jpg';

// Clip-analysis scene: a mock video bubble (poster + play chrome) + the coach's
// frame-by-frame verdict (illustrative copy).
export const CLIP_CAPTION = 'Ostatnia seria podciągnięć — sprawdzisz technikę?';
export const CLIP_REPLY =
  'Obejrzałem klatka po klatce: pełny zakres, broda pewnie nad drążkiem, łopatki pracują. W dwóch ostatnich powtórzeniach pojawia się bujanie nóg — na dole zatrzymaj się na sekundę.';
export const CLIP_POSTER_SRC = '/landing/form-check.jpg';
// A 16:9 highlight frame cropped from CLIP_POSTER_SRC's bar/upper-body region, mirroring
// the real clip-analysis reply (which renders extracted highlight frames inline).
export const CLIP_FRAME_SRC = '/landing/form-check-frame.jpg';
export const CLIP_FRAME_LABEL = 'Klatka: góra ruchu';
export const CLIP_DURATION = '0:14';
