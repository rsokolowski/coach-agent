import { test, expect, type Page } from '@playwright/test';
import { devLogin } from './helpers';

// Smoke for the /today focused-scroll feature (src/ui/today/FocusScroll.tsx). On phone
// widths (matchMedia max-width:767px) with prefers-reduced-motion not reduced, the document
// root gets inline `scroll-snap-type: y proximity` + scroll paddings, and each content unit
// (a FocusUnit div carrying inline `scroll-snap-align: center`) gets its transform/opacity
// written on scroll via rAF; focusing an input inside a unit suspends snap (root
// scroll-snap-type → none). On desktop widths none of this activates: no root snap, no inline
// transforms. Seeds a today plan item so /today renders the SessionLogger with warmup, one
// exercise ('podciąganie'), cooldown, and the wrap-up tail — four FocusUnits.
//
// NOTE on the snap assertion: the code sets `y proximity`, but Chromium drops the default
// `proximity` strictness when it serializes the value, so both the inline and computed
// `scroll-snap-type` read back as `y`. We assert the axis (`y`) is present — that is the
// meaningful signal that snapping is on (vs the inactive `none`): the effect only ever sets
// the y axis, and a computed scroll-snap-type never serializes as a bare strictness keyword.

// A FocusUnit always renders inline `scroll-snap-align` regardless of viewport (only
// transform/opacity/root-snap are viewport-gated), so this locates the units in both tests.
// Value-agnostic on purpose: the browser may serialize the value as `center` or `center
// center`.
const UNIT_SELECTOR = 'div[style*="scroll-snap-align"]';

const rootSnapType = (page: Page) =>
  page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('scroll-snap-type'),
  );

async function seedTodaySession(page: Page): Promise<void> {
  // profileNotes populates user_profile — requireOnboarded (the /today gate) redirects to
  // /chat when the profile is empty, so an active goal alone isn't enough to reach /today.
  const goal = await page.request.post('/api/dev/seed-goal', {
    data: { name: 'Cel e2e', status: 'active', profileNotes: 'p' },
  });
  expect(goal.ok()).toBeTruthy();
  const item = await page.request.post('/api/dev/seed-plan-item', { data: {} });
  expect(item.ok()).toBeTruthy();
}

test.describe('today focused scroll', () => {
  test('mobile: root snaps, units dim by distance, focusing an input suspends snap', async ({
    page,
  }) => {
    await devLogin(page, 'focus-scroll-mobile');
    await seedTodaySession(page);

    // Phone viewport BEFORE navigation so the provider's effect activates on first mount.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/today');

    // The seeded exercise renders as plain text (no video seeded) — its presence proves the
    // SessionLogger mounted.
    await expect(page.getByText('podciąganie')).toBeVisible();

    // Root gets snap once active on a phone width (see the header note on the `y` value).
    // Generous timeout to absorb next-dev's first-request cold compile.
    await expect.poll(() => rootSnapType(page), { timeout: 15_000 }).toContain('y');

    // The 'podciąganie' card sits inside a FocusUnit wrapper carrying inline snap-align.
    const exerciseUnit = page
      .getByText('podciąganie')
      .locator('xpath=ancestor-or-self::div[contains(@style,"scroll-snap-align")][1]');
    await expect(exerciseUnit).toHaveCount(1);

    // The rAF handler dims units by their distance from the visible band's center. Scroll the
    // exercise unit to the band center: it should become near-focused (opacity ≈ 1) while the
    // units farther from center stay dimmed (opacity < 1). Poll — the inline styles land a
    // frame or two after the scroll fires.
    await exerciseUnit.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await expect
      .poll(async () => {
        const focused = Number(
          await exerciseUnit.evaluate((el) => (el as HTMLElement).style.opacity),
        );
        const all = (
          await page.$$eval(UNIT_SELECTOR, (els) =>
            (els as HTMLElement[]).map((e) => e.style.opacity).filter((v) => v !== ''),
          )
        )
          .map(Number)
          .filter((n) => Number.isFinite(n));
        return {
          focusedNearOne: focused >= 0.95,
          someDimmed: all.some((n) => n < 0.9),
        };
      })
      .toMatchObject({ focusedNearOne: true, someDimmed: true });

    // Focusing a set input (a numeric <Input> → role spinbutton, inside the exercise
    // FocusUnit) suspends snap: the root scroll-snap-type flips to none while it's focused.
    await page.getByRole('spinbutton').first().focus();
    await expect.poll(() => rootSnapType(page)).toBe('none');
  });

  test('desktop: no root snap and no inline transforms after scrolling', async ({ page }) => {
    // Default (wide) viewport ⇒ matchMedia(max-width:767px) is false ⇒ feature inactive.
    await devLogin(page, 'focus-scroll-desktop');
    await seedTodaySession(page);

    await page.goto('/today');
    await expect(page.getByText('podciąganie')).toBeVisible();

    // Units exist (inline snap-align is unconditional), so the negatives below are meaningful.
    await expect(page.locator(UNIT_SELECTOR).first()).toBeVisible();

    // No snap on desktop: the root stays at the CSS default `none` (nothing is written).
    expect(await rootSnapType(page)).toBe('none');

    // Scrolling must not write any inline transform on the units (the rAF path never runs).
    await page.mouse.wheel(0, 600);
    await page.waitForTimeout(150); // settle: let any (erroneous) rAF write land before asserting
    const transforms = await page.$$eval(UNIT_SELECTOR, (els) =>
      (els as HTMLElement[]).map((e) => e.style.transform),
    );
    expect(transforms.length).toBeGreaterThan(0);
    expect(transforms.every((tr) => tr === '')).toBe(true);
  });
});
