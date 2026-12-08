import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/server/db/queries', () => ({
  getUserLlmSpendSince: vi.fn(),
  getTotalLlmSpendSince: vi.fn(),
}));
vi.mock('@/server/llm/killswitch', () => ({ isLlmKilled: vi.fn() }));

import { assertLlmAllowed, isTrainerOverBudget, trainerDailyBudgetUsd } from '@/server/llm/budget';
import { getUserLlmSpendSince, getTotalLlmSpendSince } from '@/server/db/queries';
import { isLlmKilled } from '@/server/llm/killswitch';
import { __setConfigForTests } from '@/server/config';
import { testConfig } from '../../helpers/config';

const mockSpend = vi.mocked(getUserLlmSpendSince);

beforeEach(() => {
  mockSpend.mockReset();
  __setConfigForTests(testConfig());
});
afterEach(() => {
  __setConfigForTests(null);
});

describe('trainerDailyBudgetUsd', () => {
  it('defaults to 3', () => {
    expect(trainerDailyBudgetUsd()).toBe(3);
  });

  it('reads a positive override from config', () => {
    __setConfigForTests(testConfig({ budgets: { trainerDailyUsdPerUser: 5 } }));
    expect(trainerDailyBudgetUsd()).toBe(5);
  });

  it('allows 0 as an explicit disable', () => {
    __setConfigForTests(testConfig({ budgets: { trainerDailyUsdPerUser: 0 } }));
    expect(trainerDailyBudgetUsd()).toBe(0);
  });
});

describe('isTrainerOverBudget', () => {
  it('is true when trailing-24h spend has reached the budget', async () => {
    __setConfigForTests(testConfig({ budgets: { trainerDailyUsdPerUser: 3 } }));
    mockSpend.mockResolvedValue(3); // exactly at the cap counts as over
    expect(await isTrainerOverBudget('u1')).toBe(true);
  });

  it('is false when spend is below the budget', async () => {
    __setConfigForTests(testConfig({ budgets: { trainerDailyUsdPerUser: 3 } }));
    mockSpend.mockResolvedValue(2.99);
    expect(await isTrainerOverBudget('u1')).toBe(false);
  });

  it('is false and skips the DB query when the gate is disabled (0)', async () => {
    __setConfigForTests(testConfig({ budgets: { trainerDailyUsdPerUser: 0 } }));
    expect(await isTrainerOverBudget('u1')).toBe(false);
    expect(mockSpend).not.toHaveBeenCalled();
  });

  it('measures spend over the trailing 24h from now', async () => {
    __setConfigForTests(testConfig({ budgets: { trainerDailyUsdPerUser: 3 } }));
    mockSpend.mockResolvedValue(0);
    const now = new Date('2026-06-16T12:00:00Z');
    await isTrainerOverBudget('u1', now);
    expect(mockSpend).toHaveBeenCalledWith('u1', new Date('2026-06-15T12:00:00Z'));
  });
});

describe('assertLlmAllowed', () => {
  beforeEach(() => {
    vi.mocked(getTotalLlmSpendSince).mockReset();
    vi.mocked(isLlmKilled).mockReset();
  });

  it('returns null when under all limits', async () => {
    vi.mocked(isLlmKilled).mockReturnValue(false);
    vi.mocked(getTotalLlmSpendSince).mockResolvedValue(1);
    vi.mocked(getUserLlmSpendSince).mockResolvedValue(0.5);
    __setConfigForTests(testConfig({ budgets: { globalDailyUsd: 30, trainerDailyUsdPerUser: 3 } }));
    expect(await assertLlmAllowed('u1')).toBeNull();
  });

  it('precedence: kill > global > user', async () => {
    vi.mocked(isLlmKilled).mockReturnValue(true);
    vi.mocked(getTotalLlmSpendSince).mockResolvedValue(999);
    vi.mocked(getUserLlmSpendSince).mockResolvedValue(999);
    expect(await assertLlmAllowed('u1')).toBe('kill');
  });

  it('blocks on global ceiling before checking the user', async () => {
    vi.mocked(isLlmKilled).mockReturnValue(false);
    __setConfigForTests(testConfig({ budgets: { globalDailyUsd: 30 } }));
    vi.mocked(getTotalLlmSpendSince).mockResolvedValue(30);
    expect(await assertLlmAllowed('u1')).toBe('global');
    expect(getUserLlmSpendSince).not.toHaveBeenCalled();
  });

  it('global cap disabled when globalDailyUsd=0', async () => {
    vi.mocked(isLlmKilled).mockReturnValue(false);
    __setConfigForTests(testConfig({ budgets: { globalDailyUsd: 0, trainerDailyUsdPerUser: 3 } }));
    vi.mocked(getUserLlmSpendSince).mockResolvedValue(0);
    expect(await assertLlmAllowed('u1')).toBeNull();
    expect(getTotalLlmSpendSince).not.toHaveBeenCalled();
  });
});
