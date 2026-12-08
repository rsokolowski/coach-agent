// Hard allowlist for exercise reference videos. Enforced in code so neither prompt
// injection nor LLM hallucination can land an off-platform or parameter-smuggled URL
// in persistent storage. Canonical watch URLs only — param-laden URLs are rejected, not stripped.
const YOUTUBE_WATCH = /^https:\/\/(www\.)?youtube\.com\/watch\?v=[A-Za-z0-9_-]{6,20}$/;
const YOUTUBE_SHORT = /^https:\/\/youtu\.be\/[A-Za-z0-9_-]{6,20}$/;

export function isAllowedVideoUrl(url: string): boolean {
  return YOUTUBE_WATCH.test(url) || YOUTUBE_SHORT.test(url);
}

// The video id of an allowlisted URL — the identity key for dedup (watch?v= and
// youtu.be forms of the same video must collapse). Lives here so URL-shape knowledge
// stays in one file with the allowlist regexes.
export function youtubeVideoId(url: string): string | null {
  return /(?:v=|youtu\.be\/)([A-Za-z0-9_-]{6,20})/.exec(url)?.[1] ?? null;
}

// Every allowlisted URL in the text, in order, deduped by video id, capped. Candidates
// are substring-matched to the next whitespace, then trimmed of trailing punctuation.
// Extraction can never be more lenient than validation (isAllowedVideoUrl gates each).
export function extractAllowedVideoUrls(text: string, max = 5): string[] {
  const candidates = text.match(/https:\/\/\S+/g) ?? [];
  const out: string[] = [];
  const ids = new Set<string>();
  for (const raw of candidates) {
    const candidate = raw.replace(/[).,;!?]+$/, '');
    if (!isAllowedVideoUrl(candidate)) continue;
    const id = youtubeVideoId(candidate) ?? candidate;
    if (!ids.has(id)) {
      ids.add(id);
      out.push(candidate);
    }
    if (out.length >= max) break;
  }
  return out;
}

export type OembedInfo = { title: string; authorName: string };

export class OembedLookupError extends Error {}

// Existence + identity check via YouTube's oEmbed endpoint (no API key needed).
// The returned title/author come from YouTube, not from the LLM; they are what
// gets stored for human review.
//
// Contract: null = the URL is definitively NOT a usable video (disallowed URL,
// non-200 — e.g. the classic fabricated-id 404, or a 200 missing a title). Throws
// OembedLookupError on an infrastructure problem (fetch rejection, timeout, or a
// non-JSON body) — the caller's reconciler owns retry; a transient blip must never
// collapse into a false, never-retried 'no_video' verdict.
export async function fetchYoutubeOembed(url: string): Promise<OembedInfo | null> {
  if (!isAllowedVideoUrl(url)) return null;
  let resp: Awaited<ReturnType<typeof fetch>>;
  try {
    resp = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`,
      { signal: AbortSignal.timeout(10_000) },
    );
  } catch (err) {
    // Timeout (TimeoutError) or DNS/network failure (TypeError): infrastructure, not
    // a verdict — throw so the row stays pending and the reconciler retries.
    throw new OembedLookupError(`oembed lookup failed for ${url}: ${String(err)}`);
  }
  if (!resp.ok) return null;
  let data: { title?: string; author_name?: string };
  try {
    data = (await resp.json()) as { title?: string; author_name?: string };
  } catch (err) {
    // A 200 with a non-JSON body is an infrastructure anomaly (proxy/captcha page,
    // truncated response), not proof the video is absent — throw and retry.
    throw new OembedLookupError(`oembed lookup failed for ${url}: ${String(err)}`);
  }
  if (!data.title) return null;
  return { title: data.title, authorName: data.author_name ?? '' };
}
