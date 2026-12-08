import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { __setConfigForTests } from '@/server/config';
import { testConfig } from '../helpers/config';

const runMissedReportSweep = vi.fn();
vi.mock('@/server/notifications/sweep', () => ({
  runMissedReportSweep: (...a: unknown[]) => runMissedReportSweep(...a),
}));

function req(body: unknown) {
  return new Request('http://localhost/api/dev/notify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  runMissedReportSweep.mockReset();
  __setConfigForTests(testConfig({ auth: { devLogin: false } }));
});

afterEach(() => {
  __setConfigForTests(null);
});

it('404s when dev login is off', async () => {
  const { POST } = await import('@/app/api/dev/notify/route');
  const res = await POST(req({ kind: 'missed_report_evening', missedDate: '2026-06-19' }) as never);
  expect(res.status).toBe(404);
  expect(runMissedReportSweep).not.toHaveBeenCalled();
});

it('triggers a sweep when dev login is on', async () => {
  __setConfigForTests(testConfig({ auth: { devLogin: true } }));
  const { POST } = await import('@/app/api/dev/notify/route');
  const res = await POST(req({ kind: 'missed_report_evening', missedDate: '2026-06-19' }) as never);
  expect(res.status).toBe(200);
  expect(runMissedReportSweep).toHaveBeenCalledWith({
    kind: 'missed_report_evening',
    missedDate: '2026-06-19',
  });
});
