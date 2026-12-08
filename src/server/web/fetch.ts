import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';
import { assertPublicUrl } from '@/server/web/ssrf';

const MAX_MARKDOWN_CHARS = 20_000;
const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 15_000;

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
});

export type FetchResult = {
  url: string;
  title: string;
  markdown: string;
  fetchedAt: Date;
};

// Fetch with manual redirect handling so the SSRF guard runs on EVERY hop — a public
// URL can 30x-redirect into an internal host, so checking only the first URL is not
// enough. Each hop is validated by assertPublicUrl before the request goes out.
async function safeFetch(rawUrl: string): Promise<{ resp: Response; finalUrl: string }> {
  let url = rawUrl.replace(/^http:\/\//, 'https://');
  for (let hop = 0; ; hop++) {
    await assertPublicUrl(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    timer.unref?.();
    let resp: Response;
    try {
      resp = await fetch(url, {
        headers: { 'User-Agent': 'fitness-ai/1.0 (+research tool)' },
        redirect: 'manual',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location');
      if (!location) return { resp, finalUrl: url };
      if (hop >= MAX_REDIRECTS) {
        throw new Error(`too many redirects fetching ${rawUrl}`);
      }
      url = new URL(location, url).toString();
      continue;
    }
    return { resp, finalUrl: url };
  }
}

export async function fetchAndExtract(rawUrl: string): Promise<FetchResult> {
  const { resp, finalUrl: url } = await safeFetch(rawUrl);
  if (!resp.ok) {
    throw new Error(`fetch failed: ${resp.status} ${resp.statusText} for ${url}`);
  }
  const html = await resp.text();
  const dom = new JSDOM(html, { url });
  // Prefer an article-level H1 over the document <title>: pages frequently put a
  // site/category name in <title> ("Page Name | My Site") and the real headline
  // in the article body. Falls back to Readability's title (which uses <title>)
  // when no article H1 is present.
  const articleH1 = dom.window.document.querySelector('article h1, main h1, h1');
  const articleH1Text = articleH1?.textContent?.trim();
  const reader = new Readability(dom.window.document);
  const article = reader.parse();

  const title = articleH1Text || article?.title || '(no title)';
  const htmlBody = article?.content ?? dom.window.document.body?.innerHTML ?? '';
  let markdown = turndown.turndown(htmlBody);
  if (markdown.length > MAX_MARKDOWN_CHARS) {
    markdown = markdown.slice(0, MAX_MARKDOWN_CHARS) + '\n\n[truncated]';
  }
  return { url, title, markdown, fetchedAt: new Date() };
}
