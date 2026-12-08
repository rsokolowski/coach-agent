import { auth } from '@/server/auth';
import { insertFeedback } from '@/server/feedback/store';
import { sniffImageMime } from '@/server/photos/validate';
import { jsonError } from '@/lib/api-errors';
import { rateLimit } from '@/server/ratelimit';
import { log } from '@/server/log';

export const runtime = 'nodejs';

const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;

function str(v: FormDataEntryValue | null): string {
  return typeof v === 'string' ? v : '';
}

export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const userId = session.user.id;

  // Guard before the 5 MB multipart parse: a text-plus-screenshot report is low-frequency.
  if (!rateLimit(`feedback:${userId}`, { limit: 5, windowMs: 600_000 })) {
    return jsonError(429, 'Too Many Requests', { code: 'rate_limited' });
  }

  // req.formData() buffers the whole body; reject oversized requests from the header
  // first (same pattern as /api/photos).
  const contentLength = Number(req.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_SCREENSHOT_BYTES + 64 * 1024) {
    return jsonError(413, 'payload too large', { code: 'too_large' });
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return jsonError(400, 'expected multipart form data', { code: 'bad_form' });
  }

  const text = str(form.get('text')).trim();
  if (!text) return jsonError(400, 'text is required', { code: 'missing_text' });

  // The screenshot is best-effort context — a bad image must never lose the text.
  let screenshot: Buffer | null = null;
  const shot = form.get('screenshot');
  if (shot instanceof Blob && shot.size > 0) {
    if (shot.size > MAX_SCREENSHOT_BYTES) {
      log.warn({ userId, bytes: shot.size }, 'feedback screenshot dropped: too large');
    } else {
      const data = Buffer.from(await shot.arrayBuffer());
      if (sniffImageMime(data) === 'image/png') {
        screenshot = data;
      } else {
        log.warn({ userId, bytes: data.byteLength }, 'feedback screenshot dropped: not a png');
      }
    }
  }

  const id = await insertFeedback({
    userId,
    text: text.slice(0, 10_000),
    url: str(form.get('url')).slice(0, 2000),
    viewport: str(form.get('viewport')).slice(0, 32),
    userAgent: (req.headers.get('user-agent') ?? '').slice(0, 512),
    screenshot,
  });
  return Response.json({ id }, { status: 201 });
}
