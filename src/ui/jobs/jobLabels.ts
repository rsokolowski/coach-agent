import { formatDayMonth } from '@/lib/format';

// A next-intl-style translator scoped to the `Chat` namespace. Passed in so this stays a
// pure, server/client-agnostic mapping (the caller owns the `useTranslations('Chat')` hook).
type Translate = (key: string, values?: Record<string, string>) => string;

// Neutral Polish label for a background/agent job, for the chat surface.
//
// NEUTRAL by design: an overdue/unclosed day does NOT imply the user took a break — they may
// simply have forgotten to log a session. So the comeback opener reads "uzupełnia zaległe dni"
// ("catching up on overdue days"), never "po przerwie"/"powrót"/"comeback".
//
// `close_day` carries the day it closes; with no date (shouldn't happen, but the type allows
// null) it falls back to a date-less phrase. `chat_turn` is the live chat reply — used only by
// the in-bubble working card, never the bottom strip.
export function jobLabel(job: { type: string; date: string | null }, t: Translate): string {
  switch (job.type) {
    case 'comeback_turn':
      return t('workingComeback');
    case 'close_day':
      return job.date
        ? t('workingCloseDay', { date: formatDayMonth(job.date) })
        : t('workingCloseDayNoDate');
    case 'chat_turn':
      return t('workingChat');
    default:
      return t('trainerWorking');
  }
}

// Neutral NOUN-style label for a QUEUED (pending) background job, for the "W kolejce:" list above
// the composer. Distinct from `jobLabel`'s sentence-style working phrases ("Trener zamyka dzień…")
// which read awkwardly stacked under a heading — here we want bare noun phrases
// ("zamknięcie dnia 26.06", "uzupełnienie zaległych dni").
//
// NEUTRAL by design (same rule as `jobLabel`): an overdue day may just be a forgotten log, not a
// break — never "po przerwie"/"powrót"/"comeback". Only `close_day`/`comeback_turn` queue here;
// anything else falls back to the date-less generic.
export function queueLabel(job: { type: string; date: string | null }, t: Translate): string {
  switch (job.type) {
    case 'comeback_turn':
      return t('queueComeback');
    case 'close_day':
      return job.date
        ? t('queueCloseDay', { date: formatDayMonth(job.date) })
        : t('queueCloseDayNoDate');
    default:
      return t('queueCloseDayNoDate');
  }
}
