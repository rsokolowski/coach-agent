import { genai } from '@/server/llm/gemini';
import { getConfig } from '@/server/config';
import { log } from '@/server/log';

export type GeminiFileHandle = {
  fileName: string;
  fileUri: string;
  mimeType: string;
  expiresAt: Date;
};

const POLL_INTERVAL_MS = 1500;
const POLL_DEADLINE_MS = 5 * 60 * 1000;
// Files auto-expire ~48h; cache a conservative 47h when the SDK doesn't report expirationTime.
const FALLBACK_TTL_MS = 47 * 60 * 60 * 1000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function uploadClipToFilesApi(
  absPath: string,
  mimeType: string,
): Promise<GeminiFileHandle> {
  // LLM_MOCK short-circuit (mirrors generateAgentStream in gemini.ts): the e2e harness has
  // no GEMINI_API_KEY, so a real Files-API upload would throw and degrade the clip to
  // unanalyzable. Return a deterministic fake handle (no network) so watch/analyze run the
  // REAL host ffmpeg + photos inserts against the ephemeral DB.
  if (getConfig().llm.mock.enabled) {
    return {
      fileName: 'files/mock-clip',
      fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/mock-clip',
      mimeType,
      expiresAt: new Date(Date.now() + FALLBACK_TTL_MS),
    };
  }
  let file = await genai.files.upload({ file: absPath, config: { mimeType } });
  const deadline = Date.now() + POLL_DEADLINE_MS;
  while (file.state === 'PROCESSING') {
    if (Date.now() > deadline) {
      throw new Error('Files API: clip not ACTIVE within deadline');
    }
    await sleep(POLL_INTERVAL_MS);
    if (!file.name) throw new Error('Files API: uploaded file is missing a name');
    file = await genai.files.get({ name: file.name });
  }
  if (file.state !== 'ACTIVE') {
    throw new Error(`Files API: clip not active (state=${file.state})`);
  }
  if (!file.name || !file.uri) {
    throw new Error('Files API: ACTIVE file missing name/uri');
  }
  // Prefer the SDK-reported expiry, but fall back to a conservative TTL when it's
  // absent OR unparseable (don't return an Invalid Date that reads as already-expired).
  const reported = file.expirationTime ? new Date(file.expirationTime) : null;
  const expiresAt =
    reported && !Number.isNaN(reported.getTime())
      ? reported
      : new Date(Date.now() + FALLBACK_TTL_MS);
  log.info({ fileName: file.name, expiresAt }, 'clip uploaded to Files API');
  return { fileName: file.name, fileUri: file.uri, mimeType: file.mimeType ?? mimeType, expiresAt };
}

export async function deleteGeminiFile(fileName: string): Promise<void> {
  // Under LLM_MOCK the handle is fake (no real file to delete) — no-op, mirroring upload.
  if (getConfig().llm.mock.enabled) return;
  try {
    await genai.files.delete({ name: fileName });
  } catch (err) {
    log.warn({ err, fileName }, 'Files API: delete failed (best effort)');
  }
}
