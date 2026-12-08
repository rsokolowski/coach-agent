import type { planItems } from '@/server/db/schema';

// Builds the system-generated "user message" the agent sees when a close-day job runs.
// The agent already has the structured preamble (USER_PROFILE, GOAL_WORKBOOK,
// PLAN, RECENT_SESSIONS, etc.) — this prompt focuses it on the day to close
// and lists each plan_item's planned + actual.
export function buildCloseDayPrompt(args: {
  date: string;
  items: ReadonlyArray<typeof planItems.$inferSelect>;
  // The next few already-scheduled days (one entry per date; item is null when the
  // day has no plan yet). Lets close_day validate/adjust the existing plan instead
  // of regenerating it blind.
  upcoming?: ReadonlyArray<{ date: string; item: typeof planItems.$inferSelect | null }>;
}): string {
  const { date, items, upcoming = [] } = args;

  const upcomingBlock = upcoming.length === 0
    ? '(brak)'
    : upcoming
        .map((u) =>
          u.item === null
            ? `[${u.date}] (brak — niezaplanowane)`
            : [
                `[${u.date}] ${u.item.type} "${(u.item.planned as { title?: string }).title ?? '(bez tytułu)'}"`,
                '```json',
                JSON.stringify(u.item.planned, null, 2),
                '```',
              ].join('\n'),
        )
        .join('\n\n');
  const itemBlocks = items.length === 0
    ? '(brak)'
    : items
        .map((it) => {
          const planned = JSON.stringify(it.planned, null, 2);
          // Only status='done' items hold a finalized `actual`. A draft on a still-planned
          // item must NOT read as completed work — label it explicitly.
          const actual =
            it.status === 'done' && it.actual
              ? JSON.stringify(it.actual, null, 2)
              : it.actual
                ? `(szkic — sesja NIE została ukończona; częściowe dane)\n${JSON.stringify(it.actual, null, 2)}`
                : '(brak — niewykonane)';
          return [
            `### ${it.type} — ${it.id} (status: ${it.status})`,
            'Planowane:',
            '```json',
            planned,
            '```',
            'Wykonane:',
            '```json',
            actual,
            '```',
            `Notatki: ${it.userNotes ?? '(brak)'}`,
          ].join('\n');
        })
        .join('\n\n');

  return [
    `Zamykasz dzień ${date}. Użytkownika tutaj nie ma — to job działa w tle.`,
    '',
    'Plan dnia (jeden element planu na dzień):',
    '',
    itemBlocks,
    '',
    '[UPCOMING_PLAN] — kolejne, już zaplanowane dni (zweryfikuj i ewentualnie dostosuj; NIE planuj na nowo na ślepo):',
    '',
    upcomingBlock,
    '',
    'Twoje zadanie:',
    '1. **Uzgodnij historię dnia.** Porównaj zapisane `actual` i status każdego elementu z tym, co użytkownik faktycznie napisał (notatki!). Jeśli użytkownik NIE trenował — wywołaj `update_past_session` ze statusem `skipped` (to czyści sfabrykowany log). Jeśli zrobił mniej/inaczej — popraw `actual` tym samym narzędziem. Historia ma mówić prawdę.',
    '2. Podsumuj dzień — co poszło zgodnie z planem, co nie, jakie były niespodzianki. Zapisz to podsumowanie w notatniku przez append_note (data zostanie dodana automatycznie).',
    '3. **Zaktualizuj dossier sportowca (`update_user_profile`).** Jeśli dziś wyszedł trwały, niezależny od celu fakt o użytkowniku (kontuzja/ograniczenie, dostępny sprzęt, realna pojemność/grafik treningowy, co u niego działa metodycznie) — przepisz `notes` w zwięzłe, uporządkowane podsumowanie (limit miękki, konsoliduj — NIE dopisuj kolejnych linijek na końcu). Taktyki specyficzne dla tego celu zostają w notatniku, nie w dossier. Jeśli nic trwałego nie wyszło — pomiń ten krok.',
    '4. **Odśwież linijkę postępu celu (`update_goal_profile`, pole `outcome`).** Ustaw krótkie, aktualne `outcome` (gdzie użytkownik jest TERAZ w tym celu) — to ono trafia do indeksu `[OTHER_GOALS]`, więc ma odzwierciedlać realny postęp, a nie samą definicję celu (`statement`).',
    '5. Zapisz krótki komentarz dla użytkownika przez `write_day_summary` (date: ' + date + '). Zobaczy go w widoku dnia i w kalendarzu — 2-4 zdania, konkretnie.',
    '6. Jeśli warto — zdefiniuj lub zaktualizuj wykres (chart_define; ta sama nazwa nadpisuje istniejący).',
    '7. **Zaplanuj lub dostosuj jutro.** Jutro (i kolejne dni) możesz już mieć zaplanowane — patrz blok `[UPCOMING_PLAN]` powyżej. Najpierw oceń, czy istniejący plan nadal ma sens w świetle dzisiejszej sesji (`actual`) i tego, co użytkownik napisał na czacie. Jeśli jest OK — zostaw go bez zmian. Jeśli dzisiejsze wyniki lub uwagi tego wymagają (za trudno, za łatwo, pominięte, kontuzja, zmiana grafiku) — dostosuj przez `set_plan_day` (zastępuje plan danego dnia, więc nie powstaną duplikaty). Jeśli nic nie jest jeszcze zaplanowane — utwórz plan. Filozofia: szczegółowy plan na jutro, ogólny zarys na kolejne dni; dni 7+ do przodu zostaw niezaplanowane. Gdy zmienisz lub utworzysz plan, krótko o tym wspomnij w wiadomości proaktywnej, żeby użytkownik nie był zaskoczony zmianą.',
    '8. **Sprawdź, czy cel został osiągnięty.** Jeśli dzisiejszy wykonany trening pokazuje, że użytkownik trafił w mierzalny cel (`[ACTIVE_GOAL_PROFILE]` → `target`) — np. zrobił docelowe podciągnięcie/dystans/ciężar — wywołaj `complete_goal` (świętuje kamień milowy; NIE wyłącza ani nie przełącza celu). W takim przypadku wiadomość proaktywna z kroku 9 ma być świętująca. Jeśli cel jeszcze nie osiągnięty — pomiń ten krok.',
    '9. Na koniec wywołaj `proactive_chat_message` z krótkim podsumowaniem dnia + zapowiedzią jutra. To jest jedyny sposób żebyś dotarł do użytkownika z tego kontekstu.',
    '10. Nie zadawaj pytań przez formularz. Jeśli musisz coś dopytać — zrób to przez proactive_chat_message.',
  ].join('\n');
}

// Builds the system-generated synthetic "user message" for the comeback opener turn.
// The user has NOT typed anything — the coach speaks first. Per-day detail is in the
// [UNCLOSED_DAYS] context block; this prompt just frames the opener and forbids acting
// before the user answers.
export function buildComebackOpenerPrompt(args: {
  unclosedDateCount: number;
  earliestDate: string;
}): string {
  const { unclosedDateCount, earliestDate } = args;
  return [
    'Użytkownik właśnie wrócił do aplikacji i otworzył rozmowę. To Ty zaczynasz — użytkownik jeszcze nic nie napisał.',
    `Macie ${unclosedDateCount} niezamkniętych dni (najwcześniejszy: ${earliestDate}). Szczegóły każdego dnia masz w bloku [UNCLOSED_DAYS] w kontekście.`,
    '',
    'Twoje zadanie TERAZ:',
    '1. Przywitaj się ciepło, bez oceniania. Dostosuj ton do długości przerwy — jeden dzień to drobiazg ("widzę, że wczorajszy dzień został otwarty — domkniemy go?"), kilka dni to spokojne "co się działo?".',
    '2. Zapytaj, co faktycznie działo się w te dni (trening? przerwa? choroba? coś innego?).',
    '3. Możesz dołączyć krótki formularz (send_user_message z has_form=true) z szybkimi opcjami dopasowanymi do sytuacji — np. dla jednego dnia: "zrobione jak w planie / nie trenowałem / inaczej (napiszę)"; dla wielu dni: "nie trenowałem przez te dni / opowiem, co robiłem".',
    '',
    'NIE rób na razie nic więcej. NIE wywołuj teraz update_past_session, write_day_summary ani set_plan_day — najpierw poczekaj na odpowiedź. Uzgodnienie historii i przeplanowanie zrobisz w kolejnej turze, gdy użytkownik odpowie.',
  ].join('\n');
}

// Variant of the comeback opener fired when the user explicitly RESUMES a specific,
// long-paused goal (switched back to it). Same shape and same don't-act-yet guardrails
// as buildComebackOpenerPrompt, but it greets back into the NAMED goal so the opener
// reads "wróćmy do celu: <name>" rather than a generic comeback. Per-day detail still
// comes from the [UNCLOSED_DAYS] context block.
export function buildResumeOpenerPrompt(args: {
  goalName: string;
  unclosedDateCount: number;
  earliestDate: string;
}): string {
  const { goalName, unclosedDateCount, earliestDate } = args;
  return [
    `Użytkownik właśnie wrócił do celu: „${goalName}" i otworzył rozmowę. To Ty zaczynasz — użytkownik jeszcze nic nie napisał.`,
    `Cel był wstrzymany przez dłuższy czas. Macie ${unclosedDateCount} niezamkniętych dni (najwcześniejszy: ${earliestDate}). Szczegóły każdego dnia masz w bloku [UNCLOSED_DAYS] w kontekście.`,
    '',
    'Twoje zadanie TERAZ:',
    `1. Przywitaj się ciepło, bez oceniania, i wyraźnie zaznacz powrót do tego konkretnego celu — np. "Wróćmy do celu: ${goalName}". Po dłuższej przerwie spokojnie nawiąż do tego, że minęło trochę czasu, ale bez presji.`,
    '2. Zapytaj, co działo się przez ten czas (trening na własną rękę? całkowita przerwa? kontuzja? zmiana priorytetów?) i czy cel oraz jego ramy czasowe nadal są aktualne.',
    '3. Możesz dołączyć krótki formularz (send_user_message z has_form=true) z szybkimi opcjami dopasowanymi do sytuacji — np. "trenowałem dalej sam / była przerwa / opowiem, co się działo" oraz pytanie czy kontynuujemy plan bez zmian czy go odświeżamy.',
    '',
    'NIE rób na razie nic więcej. NIE wywołuj teraz update_past_session, write_day_summary ani set_plan_day — najpierw poczekaj na odpowiedź. Uzgodnienie historii i przeplanowanie zrobisz w kolejnej turze, gdy użytkownik odpowie.',
  ].join('\n');
}
