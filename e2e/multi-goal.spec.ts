import { test, expect } from '@playwright/test';
import { devLogin, chatSendButton, chatInput } from './helpers';

// Multi-goal draft lifecycle. The chat route bootstraps a draft goals row on a brand-new
// user's first message (api/chat/route.ts → startNewGoalDraft), so onboarding chat attaches
// to a real goal id instead of NULL. This proves that draft chat survives a reload — i.e.
// the message is stamped with the draft's goal_id and the goal-scoped read finds it again,
// not stranded on a NULL goal that the read would drop.
test.describe('multi-goal lifecycle', () => {
  test('first message bootstraps a draft; the chat persists across a reload', async ({ page }) => {
    await devLogin(page, 'mg-draft');

    // First onboarding message → the route bootstraps a draft and stamps this message with
    // the draft's goal_id. The text is deliberately keyword-free so the LLM mock takes its
    // default reply branch (a "[MOCK] Cześć." ack) — any of "cel"/"profil"/"echo"/etc. would
    // fire a tool-call branch (e.g. create_goal would promote the draft to active), which
    // would mask the draft-only path this test is meant to exercise.
    // `.first()` pins the user bubble: the mock's default reply echoes the input back
    // verbatim, so the text also appears inside the assistant message (two matches).
    const userMsg = 'Cześć, mam pewien pomysł na początek';
    await chatInput(page).fill(userMsg);
    await chatSendButton(page).click();
    await expect(page.getByText(userMsg).first()).toBeVisible();
    await expect(page.getByText(/\[MOCK\]/).first()).toBeVisible({ timeout: 15_000 });

    // Reload: the draft chat persists (server-renders from the goal-scoped read), proving the
    // message isn't NULL-stranded. Without the draft bootstrap the goal-scoped read would
    // drop it after the next create_goal and the chat would go blank here.
    await page.reload();
    await expect(page.getByText(userMsg).first()).toBeVisible();
  });

  // The switcher trigger carries aria-label "Zmień cel" (GoalSwitcher.open), so its
  // accessible name is ALWAYS "Zmień cel" regardless of the selected goal — open it by that
  // name. The visible label (the selected goal's name) lives in a child <span>, so assert it
  // with toContainText on the trigger, not via the button's accessible name.
  test('switcher lists goals and switching changes the active view', async ({ page }) => {
    await devLogin(page, 'mg-switch');
    // 'Cel aktywny' is created active+selected; seeding 'Cel wstrzymany' as paused leaves the
    // active one selected (seed-goal only re-selects active/draft goals).
    await page.request.post('/api/dev/seed-goal', {
      data: { name: 'Cel aktywny', status: 'active', profileNotes: 'p' },
    });
    await page.request.post('/api/dev/seed-goal', {
      data: { name: 'Cel wstrzymany', status: 'paused', lastActivityDaysAgo: 10 },
    });

    await page.goto('/today');
    const trigger = page.getByRole('button', { name: 'Zmień cel' });
    await expect(trigger).toContainText('Cel aktywny'); // selected = the active goal
    await trigger.click();

    // Both goals show as menu items (scoped to the open role="menu" of menuitems).
    await expect(page.getByRole('menuitem', { name: /Cel aktywny/ })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: /Cel wstrzymany/ })).toBeVisible();

    // Switching to the paused goal makes it active+selected and redirects back to /today.
    await page.getByRole('menuitem', { name: /Cel wstrzymany/ }).click();
    await expect(page).toHaveURL(/\/today(\?|$)/);
    await expect(trigger).toContainText('Cel wstrzymany'); // the trigger label updated
  });

  // Resuming a long-dormant goal that has past, unclosed planned days surfaces the close-day
  // banner. The banner appears ONLY after the resume: the goal that's active before the switch
  // ('Inny cel') has no plan items, so /today shows no banner first.
  //
  // NOTE ON THE TITLE: switchGoalAction redirects to /today?resumed=1, which routes the banner
  // to its RESUME variant — title "Wracamy do celu" (Today.resumeTitle), not "Domknijmy
  // ostatnie dni" (Today.unclosedTitle). That relabel is the Task 3.3 resume opener's designed
  // behavior (see UnclosedDaysBanner: resumed ? resumeTitle : unclosedTitle), so the brief's
  // reference to unclosedTitle is stale. We assert the actual resume title and that the generic
  // unclosed title is NOT shown, which is the honest assertion for the resume path.
  test('resuming a dormant goal shows the unclosed-days (resume) banner', async ({ page }) => {
    await devLogin(page, 'mg-resume');
    // 'Cel do wznowienia' is active+selected here, so the plan item seeds onto it (seed-plan-item
    // targets the ACTIVE goal). A 30-days-ago planned item with no day-summary => an unclosed day.
    await page.request.post('/api/dev/seed-goal', {
      data: { name: 'Cel do wznowienia', status: 'active', profileNotes: 'p' },
    });
    await page.request.post('/api/dev/seed-plan-item', { data: { daysAgo: 30 } });
    // Seeding 'Inny cel' active demotes 'Cel do wznowienia' to paused and selects 'Inny cel'.
    await page.request.post('/api/dev/seed-goal', { data: { name: 'Inny cel', status: 'active' } });

    await page.goto('/today');
    // Active goal ('Inny cel') has no plan items → no unclosed banner before the resume.
    await expect(page.getByText('Wracamy do celu')).toHaveCount(0);
    await expect(page.getByText('Domknijmy ostatnie dni')).toHaveCount(0);

    const trigger = page.getByRole('button', { name: 'Zmień cel' });
    await trigger.click();
    await page.getByRole('menuitem', { name: /Cel do wznowienia/ }).click();

    // Back on /today for the resumed goal: the banner now appears (resume variant).
    await expect(page).toHaveURL(/\/today(\?|$)/);
    await expect(page.getByText('Wracamy do celu')).toBeVisible();
    // ...and it's the resume variant, not the generic comeback title.
    await expect(page.getByText('Domknijmy ostatnie dni')).toHaveCount(0);
  });

  // Switching to an EXISTING goal abandons an open draft: switchToGoal deletes the draft's
  // goals row and its chat_messages (no FK), so the draft's chat is gone for good. Completes the
  // Task 2.5 deferral.
  test('switching to an existing goal abandons an open draft', async ({ page }) => {
    await devLogin(page, 'mg-abandon');
    await page.request.post('/api/dev/seed-goal', {
      data: { name: 'Cel bazowy', status: 'active', profileNotes: 'p' },
    });

    // "Nowy cel" opens a fresh draft and lands on /chat.
    await page.goto('/today');
    await page.getByRole('button', { name: 'Zmień cel' }).click();
    await page.getByRole('menuitem', { name: 'Nowy cel' }).click();
    await expect(page).toHaveURL(/\/chat$/);

    // A keyword-free message so the LLM mock takes its default-ack branch — anything matching a
    // tool keyword (cel/goal/profil/echo/form/kb/zbadaj/thinking/...) would fire a tool-call and
    // could promote the draft, which would defeat the abandon path under test. The mock's ack
    // echoes the input, so .first() pins the user bubble.
    const draftMsg = 'Notatka robocza do skasowania';
    await chatInput(page).fill(draftMsg);
    await chatSendButton(page).click();
    await expect(page.getByText(draftMsg).first()).toBeVisible();
    await expect(page.getByText(/\[MOCK\]/).first()).toBeVisible({ timeout: 15_000 });

    // F9: switching away from a draft-with-chat first raises a confirm dialog (the switch
    // would destroy the draft + its chat). Cancel must abort with no state change.
    await page.getByRole('button', { name: 'Zmień cel' }).click();
    await page.getByRole('menuitem', { name: /Cel bazowy/ }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await page.getByRole('button', { name: 'Anuluj' }).click();
    await expect(dialog).toHaveCount(0);
    // Still on the draft, chat intact (no navigation away from /chat).
    await expect(page).toHaveURL(/\/chat$/);
    await expect(page.getByText(draftMsg).first()).toBeVisible();

    // Re-open and confirm → switchToGoal abandons (deletes) the draft + its chat.
    await page.getByRole('button', { name: 'Zmień cel' }).click();
    await page.getByRole('menuitem', { name: /Cel bazowy/ }).click();
    await page.getByRole('button', { name: 'Porzuć' }).click();
    await expect(page).toHaveURL(/\/today(\?|$)/);

    // The draft is gone: /chat now renders 'Cel bazowy' (which has no chat history), and the
    // abandoned draft's message is nowhere — it was deleted with the draft row.
    await page.goto('/chat');
    await expect(page.getByRole('button', { name: 'Zmień cel' })).toContainText('Cel bazowy');
    await expect(page.getByText(draftMsg)).toHaveCount(0);
  });

  // Cross-goal knowledge: with an active goal + two paused goals, the agent preamble must
  // carry an [OTHER_GOALS] index listing the paused goals (so the trainer knows they exist),
  // while the active goal is NOT listed there (listOtherGoalsWithOutcome excludes active/draft).
  // The LLM mock never echoes [OTHER_GOALS], so we assert against the dev /api/dev/preamble
  // probe (returns buildInitialMessages text) for a deterministic context check.
  test('preamble surfaces [OTHER_GOALS] with paused goals when the user has multiple', async ({ page }) => {
    await devLogin(page, 'mg-other');
    // 'Cel aktywny' is created active+selected; the two paused goals fall into [OTHER_GOALS].
    await page.request.post('/api/dev/seed-goal', {
      data: { name: 'Cel aktywny', status: 'active', profileNotes: 'p' },
    });
    await page.request.post('/api/dev/seed-goal', {
      data: { name: 'Cel beta', status: 'paused', lastActivityDaysAgo: 5 },
    });
    await page.request.post('/api/dev/seed-goal', {
      data: { name: 'Cel gamma', status: 'paused', lastActivityDaysAgo: 10 },
    });

    const res = await page.request.get('/api/dev/preamble');
    expect(res.ok()).toBeTruthy();
    const body = await res.text();

    // The [OTHER_GOALS] index is present and lists BOTH paused goals.
    expect(body).toContain('[OTHER_GOALS]');
    expect(body).toContain('Cel beta');
    expect(body).toContain('Cel gamma');

    // The active goal does NOT appear inside the [OTHER_GOALS] section. Slice from
    // [OTHER_GOALS] to the next bracketed section header and assert it omits the active name.
    const start = body.indexOf('[OTHER_GOALS]');
    const after = body.slice(start + '[OTHER_GOALS]'.length);
    const nextHeader = after.search(/\n\[[A-Z_]+\]/);
    const otherGoalsSection = nextHeader === -1 ? after : after.slice(0, nextHeader);
    expect(otherGoalsSection).not.toContain('Cel aktywny');
    // (It does appear elsewhere — in [ACTIVE_GOAL] — confirming the split is real.)
    expect(body).toContain('Cel aktywny');

    // Smoke: a multi-goal context doesn't break a normal chat turn. Keyword-free message →
    // the mock's default-ack [MOCK] branch; .first() pins the bubble since the ack echoes input.
    await page.goto('/chat');
    const userMsg = 'Krótka wiadomość na rozgrzewkę';
    await chatInput(page).fill(userMsg);
    await chatSendButton(page).click();
    await expect(page.getByText(/\[MOCK\]/).first()).toBeVisible({ timeout: 15_000 });
  });
});
