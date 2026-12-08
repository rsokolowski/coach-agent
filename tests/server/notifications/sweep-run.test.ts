import { describe, it, expect, vi, beforeEach } from 'vitest';

const q = {
  listUsersWithPushSubscriptions: vi.fn(),
  getActiveGoal: vi.fn(),
  findUnreportedTraining: vi.fn(),
  wasNotificationSent: vi.fn(),
  listPushSubscriptions: vi.fn(),
  touchPushSubscription: vi.fn(),
  deletePushSubscriptionByEndpoint: vi.fn(),
  recordSentNotification: vi.fn(),
};
const generateNagCopy = vi.fn();
const sendPush = vi.fn();

vi.mock('@/server/db/queries', () => q);
vi.mock('@/server/notifications/copy', () => ({ generateNagCopy: (...a: unknown[]) => generateNagCopy(...a) }));
vi.mock('@/server/notifications/webpush', () => ({ sendPush: (...a: unknown[]) => sendPush(...a) }));
vi.mock('@/server/log', () => ({ log: { warn: vi.fn(), error: vi.fn() } }));

const RUN = { kind: 'missed_report_evening' as const, missedDate: '2026-06-19' };
const SUB = { endpoint: 'https://push/abc', p256dh: 'p', auth: 'a' };

beforeEach(() => {
  Object.values(q).forEach((f) => f.mockReset());
  generateNagCopy.mockReset();
  sendPush.mockReset();
  generateNagCopy.mockResolvedValue({ title: 'T', body: 'B' });
});

describe('runMissedReportSweep', () => {
  it('sends and records when a user has an unreported training', async () => {
    q.listUsersWithPushSubscriptions.mockResolvedValue(['u1']);
    q.getActiveGoal.mockResolvedValue({ id: 'g1', name: 'Cel' });
    q.findUnreportedTraining.mockResolvedValue({ id: 'p1', planned: { title: 'Pull A' } });
    q.wasNotificationSent.mockResolvedValue(false);
    q.listPushSubscriptions.mockResolvedValue([SUB]);
    sendPush.mockResolvedValue('ok');

    const { runMissedReportSweep } = await import('@/server/notifications/sweep');
    await runMissedReportSweep(RUN);

    expect(sendPush).toHaveBeenCalledOnce();
    expect(q.touchPushSubscription).toHaveBeenCalledWith(SUB.endpoint);
    expect(q.recordSentNotification).toHaveBeenCalledWith({
      userId: 'u1',
      goalId: 'g1',
      missedDate: '2026-06-19',
      kind: 'missed_report_evening',
    });
  });

  it('skips a user with no active goal', async () => {
    q.listUsersWithPushSubscriptions.mockResolvedValue(['u1']);
    q.getActiveGoal.mockResolvedValue(null);
    const { runMissedReportSweep } = await import('@/server/notifications/sweep');
    await runMissedReportSweep(RUN);
    expect(sendPush).not.toHaveBeenCalled();
    expect(q.recordSentNotification).not.toHaveBeenCalled();
  });

  it('skips when already sent (dedup)', async () => {
    q.listUsersWithPushSubscriptions.mockResolvedValue(['u1']);
    q.getActiveGoal.mockResolvedValue({ id: 'g1', name: 'Cel' });
    q.findUnreportedTraining.mockResolvedValue({ id: 'p1', planned: { title: 'Pull A' } });
    q.wasNotificationSent.mockResolvedValue(true);
    const { runMissedReportSweep } = await import('@/server/notifications/sweep');
    await runMissedReportSweep(RUN);
    expect(sendPush).not.toHaveBeenCalled();
  });

  it('prunes a dead subscription and does not record when no send succeeds', async () => {
    q.listUsersWithPushSubscriptions.mockResolvedValue(['u1']);
    q.getActiveGoal.mockResolvedValue({ id: 'g1', name: 'Cel' });
    q.findUnreportedTraining.mockResolvedValue({ id: 'p1', planned: { title: 'Pull A' } });
    q.wasNotificationSent.mockResolvedValue(false);
    q.listPushSubscriptions.mockResolvedValue([SUB]);
    sendPush.mockResolvedValue('gone');
    const { runMissedReportSweep } = await import('@/server/notifications/sweep');
    await runMissedReportSweep(RUN);
    expect(q.deletePushSubscriptionByEndpoint).toHaveBeenCalledWith(SUB.endpoint);
    expect(q.recordSentNotification).not.toHaveBeenCalled();
  });
});

describe('maybeRunMissedReportSweep', () => {
  it('runs due slots then advances state', async () => {
    q.listUsersWithPushSubscriptions.mockResolvedValue([]); // nothing to do, just exercise wiring
    const { maybeRunMissedReportSweep, __resetSweepState } = await import('@/server/notifications/sweep');
    __resetSweepState();
    // 08:00 Warsaw → only the morning slot is due (evening needs >=20:00), so exactly one sweep.
    // (At 20:30 from a fresh state BOTH slots fire, since 20 >= the 08:00 morning threshold too.)
    const now = new Date('2026-06-20T06:00:00Z'); // 08:00 Warsaw → morning due
    await maybeRunMissedReportSweep(now);
    expect(q.listUsersWithPushSubscriptions).toHaveBeenCalledTimes(1);
    await maybeRunMissedReportSweep(now); // same instant → already ran → no second sweep
    expect(q.listUsersWithPushSubscriptions).toHaveBeenCalledTimes(1);
  });
});
