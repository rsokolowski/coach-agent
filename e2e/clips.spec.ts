import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { devLogin, chatSendButton } from './helpers';

// Full clip turn under LLM_MOCK=true (scripts/e2e.ts harness): upload a tiny REAL mp4 →
// user video bubble → synchronous watch (Files-API short-circuited to a fake handle, so
// the clip stays analyzable) → mock trainer calls analyze_clip → REAL host ffmpeg cuts
// frames + REAL photos inserts → the reply embeds an inline #frame toggle (real photo id)
// that EXPANDS IN PLACE → a second, unlinked frame lands in the "Klatki z nagrania"
// fallback → both survive a reload (rehydrated from metadata.frames + metadata.clip).
//
// The fixture is a 9s testsrc mp4 (the mock overview's segment ends at 8s and its
// highlight timestamps are t=1/t=4), so both ffmpeg frame cuts land in-bounds and mint
// real photo ids. Regenerate with:
//   ffmpeg -y -f lavfi -i testsrc=duration=9:size=320x240:rate=10 -pix_fmt yuv420p \
//     tests/fixtures/sample-clip.mp4

const CLIP = readFileSync(path.join(process.cwd(), 'tests/fixtures/sample-clip.mp4'));

test.describe('clip analysis', () => {
  test('upload → video bubble → watch → analyze_clip → inline #frame + fallback, survive reload', async ({
    page,
  }) => {
    await devLogin(page, 'clip');

    // The composer's clip input is the hidden accept="video/*" file input (the Film button);
    // distinct from the photo gallery input ([multiple]).
    await page.locator('input[type="file"][accept="video/*"]').setInputFiles({
      name: 'sample-clip.mp4',
      mimeType: 'video/mp4',
      buffer: CLIP,
    });

    // Upload finishes (real server-side ffprobe duration cap) → send enables.
    await expect(chatSendButton(page)).toBeEnabled({ timeout: 30_000 });
    await chatSendButton(page).click();

    // User bubble renders a <video> for the clip (served from /api/clips/<id>).
    await expect(page.locator('video')).toBeVisible({ timeout: 20_000 });

    // The analyze pass surfaces its tool chip ("Analizuję nagranie").
    await expect(page.getByText('Analizuję nagranie')).toBeVisible({ timeout: 30_000 });

    // Trainer reply embeds an INLINE #frame toggle in its prose (a collapsed disclosure button).
    // Scope to the exact inline link text ("łokcie na bok", the mock's [label](#frame:…) text) so
    // we deterministically grab the inline toggle, not the "Klatki z nagrania" fallback one.
    // Collapsed mounts no <img> (the toggle fetches /api/photos/<id> only when expanded).
    const inlineFrameBtn = page.getByRole('button', { name: 'łokcie na bok', exact: true });
    // Settle the streamed reply before clicking: the working/loading card ("Trener pracuje nad
    // wiadomością...") must be gone and the toggle visible+enabled, so the click lands on a settled
    // DOM node, not one mid-rerender.
    await expect(page.getByText('Trener pracuje nad wiadomością...')).toHaveCount(0, {
      timeout: 30_000,
    });
    await expect(inlineFrameBtn).toBeEnabled({ timeout: 30_000 });
    expect(await page.locator('img[src^="/api/photos/"]').count()).toBe(0);

    // Expand in place → the highlight frame <img> mounts (a REAL ffmpeg-cut photo). Assert the
    // expanded img is ATTACHED — that proves expand-in-place mounted the frame img (the real
    // contract) without waiting on /api/photos bytes + layout, which is the cold-compile flake.
    await inlineFrameBtn.click();
    const expandedImg = page.locator('img[src^="/api/photos/"]').first();
    await expect(expandedImg).toBeAttached({ timeout: 15_000 });
    // Best-effort visibility, generously timed and gated behind attachment so it isn't the sole
    // (flaky) gate — the load-bearing assertion above is attachment.
    await expect(expandedImg).toBeVisible({ timeout: 30_000 });

    // The second, un-inlined highlight frame surfaces in the "Klatki z nagrania" fallback group.
    await expect(page.getByText('Klatki z nagrania')).toBeVisible();

    // Survive a reload — rehydrated from metadata.frames + metadata.clip, not re-run.
    await page.reload();
    await expect(page.locator('video')).toBeVisible({ timeout: 20_000 });
    await expect(
      page.getByRole('button', { name: /łokcie na bok|klatk/i }).first(),
    ).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('Klatki z nagrania')).toBeVisible();
  });
});
