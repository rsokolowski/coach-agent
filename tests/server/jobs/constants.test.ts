import { describe, it, expect, afterEach } from 'vitest';
import { turnMaxMs, pendingMaxMs } from '@/server/jobs/constants';
import { __setConfigForTests } from '@/server/config';
import { testConfig } from '../../helpers/config';

afterEach(() => {
  __setConfigForTests(null);
});

// The durable-turn timing values are coupled: the pending-age watchdog is expressed RELATIVE
// to one turn budget. These guards keep a turnMaxMs bump from silently breaking that invariant
// (a still-claimable turn raced by the pending watchdog). The SSE-budget invariant lives in
// turn-stream.test.ts (that module pulls in the db client).
describe('durable-turn timing values', () => {
  it('gives a chat turn a 5-minute wall-clock budget by default', () => {
    __setConfigForTests(testConfig());
    expect(turnMaxMs()).toBe(5 * 60_000);
  });

  it('keeps the pending-age watchdog above one turn budget so it never races a still-claimable turn', () => {
    __setConfigForTests(testConfig({ chat: { turnMaxMs: 123_456 } }));
    expect(pendingMaxMs()).toBeGreaterThan(turnMaxMs());
  });
});
