import { log } from '@/server/log';

// Both an empty and a malformed arguments string collapse to args {}, but they are DIFFERENT
// upstream defects and each is logged: raw '' is the known argless-call quirk (the loop's
// empty-args caps bound it); a parse failure is a REAL call whose payload was lost
// (truncated stream / accumulation bug) and is flagged `malformed` so the loop never treats
// it as a skippable duplicate. Only the length of malformed args is logged — the content is
// user personal data (plan/training details) and must stay out of the log sink.
export function parseToolArgs(
  raw: string,
  tool: string,
  model: string,
): { args: Record<string, unknown>; malformed: boolean } {
  if (!raw) {
    log.warn({ model, tool }, 'tool call streamed with no arguments');
    return { args: {}, malformed: false };
  }
  try {
    const parsed = JSON.parse(raw);
    return { args: parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}, malformed: false };
  } catch {
    log.warn({ model, tool, rawLength: raw.length }, 'tool call arguments are not valid JSON; treating as empty');
    return { args: {}, malformed: true };
  }
}
