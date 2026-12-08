import { test, expect } from '@playwright/test';
import { devLogin } from './helpers';

// Push-notifications settings flow. /notifications is behind requireOnboarded, which redirects
// a fresh dev-login user (empty profile, no active goal) to /chat — so we first onboard via the
// dev seeder (active goal + profileNotes populates user_profile.data, the second half of the
// onboarding gate). All authenticated calls go through page.request so they carry the dev-login
// session cookie (the bare `request` fixture does not).
test('notifications settings page renders and subscribe + dev-trigger work', async ({ page }) => {
  await devLogin(page, 'notif');
  // Onboard so requireOnboarded passes (active goal + populated profile).
  const seed = await page.request.post('/api/dev/seed-goal', {
    data: { name: 'Cel', status: 'active', profileNotes: 'e2e' },
  });
  expect(seed.ok()).toBeTruthy();

  // Page renders (VAPID is unset in the e2e stack → the page shows the not-configured
  // message; the heading is always present regardless of config state).
  await page.goto('/notifications');
  await expect(page.getByRole('heading', { name: 'Powiadomienia' })).toBeVisible();

  // Subscribe API stores a subscription (real route → real query → ephemeral Postgres).
  const sub = await page.request.post('/api/push/subscribe', {
    data: { endpoint: 'https://push.example/e2e-endpoint', keys: { p256dh: 'BPe2e', auth: 'AUTHe2e' } },
  });
  expect(sub.ok()).toBeTruthy();
  // Idempotent upsert on re-subscribe.
  const sub2 = await page.request.post('/api/push/subscribe', {
    data: { endpoint: 'https://push.example/e2e-endpoint', keys: { p256dh: 'BPe2e', auth: 'AUTHe2e' } },
  });
  expect(sub2.ok()).toBeTruthy();

  // Dev trigger runs a sweep without error (ancient date → no unreported training → no
  // actual push send to the fake endpoint; real device delivery is a manual acceptance check).
  const trig = await page.request.post('/api/dev/notify', {
    data: { kind: 'missed_report_evening', missedDate: '2020-01-01' },
  });
  expect(trig.ok()).toBeTruthy();
});
