import { describe, it, expect, vi } from 'vitest';

// The export script imports `@/server/db/client` (which throws at import time without
// DATABASE_URL) and `@/server/kb/fs` (DATA_ROOT). Mock the module boundaries so we can
// import the PURE helpers (assembleBundle / redactFeedbackRows / redactAccountRows /
// redactClipRows) with no DB and no fs. Project convention: no real DB, no network in tests.
vi.mock('@/server/db/client', () => ({ db: {}, pool: {} }));
vi.mock('dotenv/config', () => ({}));

import {
  assembleBundle,
  redactFeedbackRows,
  redactAccountRows,
  redactClipRows,
  type UserDataRows,
} from '../../../scripts/export-user-data';

// A representative `account` row with all four OAuth bearer secrets set, plus the
// non-secret link-existence metadata. Typed as a loose record so passing it to the
// narrow redact-helper param doesn't trip excess-property checks.
function sampleAccountRow(): Record<string, unknown> {
  return {
    userId: 'u1',
    provider: 'google',
    providerAccountId: 'g-123',
    type: 'oauth',
    scope: 'openid email',
    token_type: 'bearer',
    expires_at: 123,
    refresh_token: 'SECRET-refresh',
    access_token: 'SECRET-access',
    id_token: 'SECRET-id',
    session_state: 'SECRET-session',
  };
}

function emptyRows(): UserDataRows {
  return {
    user: [],
    accounts: [],
    userProfile: [],
    userState: [],
    goals: [],
    goalProfiles: [],
    goalWorkbooks: [],
    workbookNotes: [],
    planItems: [],
    charts: [],
    daySummaries: [],
    chatMessages: [],
    photos: [],
    photoAnalysis: [],
    clips: [],
    clipAnalysis: [],
    legalAcceptances: [],
    feedback: [],
    agentJobs: [],
    agentJobEvents: [],
    pushSubscriptions: [],
    sentNotifications: [],
  };
}

describe('assembleBundle', () => {
  it('includes every expected personal section and excludes the de-identified ledger', () => {
    const rows = emptyRows();
    rows.user = [{ id: 'u1', email: 'a@b.test' }];
    rows.goals = [{ id: 'g1', name: 'jednoręczne podciągnięcie' }];
    rows.chatMessages = [{ id: 'm1', content: 'cześć' }];
    // Accounts are redacted before assembly; assert no OAuth secret survives the bundle.
    rows.accounts = redactAccountRows([sampleAccountRow()]);

    const bundle = assembleBundle({
      userId: 'u1',
      email: 'a@b.test',
      rows,
      files: [{ category: 'photo', relPath: 'files/photos/p1.jpg', bytes: 1234 }],
      now: new Date('2026-06-23T10:00:00Z'),
    });

    // Subject + metadata.
    expect(bundle.subject).toEqual({ userId: 'u1', email: 'a@b.test' });
    expect(bundle.exportedAt).toBe('2026-06-23T10:00:00.000Z');
    expect(bundle.schemaVersion).toBe(1);

    // Each personal table is a present section (symmetric with account deletion).
    const expectedSections = [
      'user',
      'accounts',
      'userProfile',
      'userState',
      'goals',
      'goalProfiles',
      'goalWorkbooks',
      'workbookNotes',
      'planItems',
      'charts',
      'daySummaries',
      'chatMessages',
      'photos',
      'photoAnalysis',
      'clips',
      'clipAnalysis',
      'legalAcceptances',
      'feedback',
      'agentJobs',
      'agentJobEvents',
      'pushSubscriptions',
      'sentNotifications',
    ];
    for (const section of expectedSections) {
      expect(bundle.tables).toHaveProperty(section);
    }

    // The de-identified ledger is OUT of scope and must never appear.
    expect(bundle.tables).not.toHaveProperty('llmCalls');
    expect(bundle.tables).not.toHaveProperty('agentAudit');
    expect(JSON.stringify(bundle.tables)).not.toContain('llmCalls');

    // No OAuth bearer secret leaks into the assembled bundle.
    const serialized = JSON.stringify(bundle.tables);
    expect(serialized).not.toContain('refresh_token');
    expect(serialized).not.toContain('access_token');
    expect(serialized).not.toContain('id_token');
    expect(serialized).not.toContain('SECRET-');
    // ...but the link-existence metadata is disclosed.
    expect(serialized).toContain('providerAccountId');

    // Content carried through.
    expect(bundle.tables.goals).toHaveLength(1);
    expect(bundle.files).toHaveLength(1);
    expect(bundle.notice).toContain('llm_calls');
    expect(bundle.notice).toContain('agent_audit');
  });
});

describe('redactFeedbackRows', () => {
  it('replaces the screenshot blob with a presence flag, keeping other fields', () => {
    const out = redactFeedbackRows([
      { id: 'f1', text: 'bug', screenshot: Buffer.from([1, 2, 3]) } as {
        screenshot?: unknown;
      },
      { id: 'f2', text: 'ok', screenshot: null } as { screenshot?: unknown },
    ]) as { id: string; text: string; hasScreenshot: boolean; screenshot?: unknown }[];

    expect(out[0]).toMatchObject({ id: 'f1', text: 'bug', hasScreenshot: true });
    expect(out[1]).toMatchObject({ id: 'f2', text: 'ok', hasScreenshot: false });
    // The raw blob is gone from every row.
    expect(out[0]).not.toHaveProperty('screenshot');
    expect(out[1]).not.toHaveProperty('screenshot');
  });
});

describe('redactAccountRows', () => {
  it('strips OAuth bearer secrets but keeps link-existence metadata', () => {
    const out = redactAccountRows([sampleAccountRow()]) as Record<string, unknown>[];

    // The four bearer secrets are gone.
    expect(out[0]).not.toHaveProperty('refresh_token');
    expect(out[0]).not.toHaveProperty('access_token');
    expect(out[0]).not.toHaveProperty('id_token');
    expect(out[0]).not.toHaveProperty('session_state');
    // Non-secret metadata is preserved (Art. 15(4): disclose THAT the link exists).
    expect(out[0]).toMatchObject({
      userId: 'u1',
      provider: 'google',
      providerAccountId: 'g-123',
      type: 'oauth',
      scope: 'openid email',
      token_type: 'bearer',
      expires_at: 123,
    });
  });
});

describe('redactClipRows', () => {
  it('drops the Gemini Files-API handles but keeps other clip columns', () => {
    const clipRow: Record<string, unknown> = {
      id: 'c1',
      userId: 'u1',
      mime: 'video/mp4',
      geminiFileName: 'files/abc',
      geminiFileUri: 'https://generativelanguage.googleapis.com/v1/files/abc',
      geminiFileExpiresAt: new Date('2026-06-25T10:00:00Z'),
    };
    const out = redactClipRows([clipRow]) as Record<string, unknown>[];

    expect(out[0]).not.toHaveProperty('geminiFileName');
    expect(out[0]).not.toHaveProperty('geminiFileUri');
    expect(out[0]).not.toHaveProperty('geminiFileExpiresAt');
    expect(out[0]).toMatchObject({ id: 'c1', userId: 'u1', mime: 'video/mp4' });
  });
});
