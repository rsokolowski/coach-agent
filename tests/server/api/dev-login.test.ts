import { describe, it, expect, vi, afterEach } from 'vitest';
import type { NextRequest } from 'next/server';
import { __setConfigForTests } from '@/server/config';
import { testConfig } from '../../helpers/config';

// The route imports the db client at module load; stub it so importing the route
// never opens a pg pool. The gating we test returns before any db access anyway.
vi.mock('@/server/db/client', () => ({ db: {} }));

import { GET } from '@/app/api/dev/login/route';

const stubReq = {} as unknown as NextRequest;

describe('GET /api/dev/login gating', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    __setConfigForTests(null);
  });

  it('404s when dev login is off', async () => {
    __setConfigForTests(testConfig({ auth: { devLogin: false } }));
    const res = await GET(stubReq);
    expect(res.status).toBe(404);
  });

  it('404s in production even when devLogin=true (drift insurance)', async () => {
    __setConfigForTests(testConfig({ auth: { devLogin: true } }));
    vi.stubEnv('NODE_ENV', 'production');
    const res = await GET(stubReq);
    expect(res.status).toBe(404);
  });
});
