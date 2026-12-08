import { useCallback, useEffect, useRef, type RefObject } from 'react';
import type { ChatItem } from './chatClient';

// Distance from the bottom (px) within which the user is treated as "pinned" — close enough
// that async growth (a loading image, a freshly-appeared form footer) should keep them at the
// bottom, but far enough that someone who scrolled up to read history is left alone.
const NEAR_BOTTOM_PX = 80;

function nearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.clientHeight - el.scrollTop <= NEAR_BOTTOM_PX;
}

// A single-render snapshot of the thread's last message: a stable identity (so we can tell an
// in-place text-fill of one item apart from a newly-appended item) and whether it currently
// shows real reply text. Call sites derive it from `items` via `lastMessageSignal`.
export type LastMessageSignal = { id: string; hasReply: boolean };

// The reply-arrival scroll (below) needs to recognise exactly one transition: the last assistant
// bubble filling its `text` in place at `final`. That is the same array index, same logical
// message, empty→non-empty — which `id` (stable across the fill) + `hasReply` capture. A user
// row or a proactive row arrives already-filled (hasReply true from birth), so it never reads as
// a fill; a freshly-appended empty working card gets a new id, so appending it is a pin, not a
// scroll-to-top.
export function lastMessageSignal(items: ChatItem[]): LastMessageSignal | null {
  const last = items[items.length - 1];
  if (!last) return null;
  // The `user:`/`asst:` namespaces keep the two kinds from ever sharing an id: send() stamps
  // the user row and its empty assistant bubble with the SAME createdAt, so without the prefix
  // a busy-reject (409) that drops the empty bubble would read as user(id)=asst(id) with
  // hasReply false→true — a false reply-arrival that yanks the user's own message to the top.
  if (last.kind === 'user') {
    return { id: `user:${last.createdAt ?? items.length}`, hasReply: true };
  }
  // Only one assistant bubble is ever live (unfilled) at a time; when it carries no durable
  // identity yet (OFF/SSE path, pre-`final`), the constant 'live' keeps its id stable across
  // the empty→text fill so the transition is detectable.
  return {
    id: `asst:${last.turnId ?? last.createdAt ?? 'live'}`,
    hasReply: last.text.trim().length > 0,
  };
}

// Keep a scroll container pinned to its bottom through the two ways the naive "scrollTo on every
// items change" approach silently under-scrolls:
//   1. Async content growth — an image/embed/clip whose height isn't known when the items effect
//      runs, so it grows the thread *after* the one-shot scroll already fired.
//   2. Layout shifts below the thread — a job strip / queue / pinned-form footer appearing shrinks
//      the flex-1 scroll area, pushing the previously-bottom content out of view, with no items
//      change to re-trigger a scroll.
// `resetKey` (the items array) marks an explicit new-content event: on every change we pin. A
// ResizeObserver on both the scroll container (catches its clientHeight shrinking) and the content
// wrapper (catches scrollHeight growing) re-pins through the trailing async/layout changes — but
// ONLY when the user was already at the bottom, so it never yanks a user who scrolled up. The
// near-bottom flag is sampled from scroll events (the position BEFORE the growth), not recomputed
// at resize time (by then the growth has already moved the bottom).
//
// Pins are always INSTANT, never smooth: a smooth scrollTo animates over several frames and fires
// intermediate scroll events whose mid-flight positions would flip the near-bottom flag to false
// and defeat the resize re-pin (the very under-scroll this hook fixes). An instant jump fires a
// single scroll event, at the bottom, leaving the flag consistent.
//
// ONE items change is handled differently: when the last assistant bubble fills its reply text in
// place at `final` (`lastMessage` — its identity unchanged, hasReply false→true), the reply is not
// token-streamed, so a whole long message appears at once. Pinning to the bottom would drop the
// user at the END of it. Instead we scroll so the TOP of that bubble sits at the viewport top
// (also instant, same rationale). We then resync the near-bottom flag to the real resulting
// position — for a long reply that is NOT at the bottom, which is what keeps the ResizeObserver
// from yanking the user back down when below-reply content (videos, forms, a CTA) loads. A short
// reply that can't over-scroll lands at (clamped) bottom and stays pinned, so it degrades cleanly.
export function useStickToBottom(
  scrollRef: RefObject<HTMLElement | null>,
  contentRef: RefObject<HTMLElement | null>,
  resetKey: unknown,
  lastMessage?: LastMessageSignal | null,
): void {
  const atBottomRef = useRef(true);

  // Primitives (not the object) so the decision effect below only re-fires when the signal's
  // value actually changes, never on an unrelated re-render that hands us a fresh object.
  const lastId = lastMessage?.id ?? null;
  const lastHasReply = lastMessage?.hasReply ?? false;

  const pin = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'auto' });
    atBottomRef.current = true;
  }, [scrollRef]);

  // Align the top of the last message bubble with the top of the viewport. The content wrapper's
  // last DOM child is always that bubble: ChatThread renders each row as `divider?, node`, and a
  // divider only ever precedes its node, so `lastElementChild` can never be a divider. Alignment
  // is computed against the scroll container's own client rect (+ current scrollTop) so it can
  // only ever move THIS container, never the page body.
  const alignLastMessageTop = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const target = contentRef.current?.lastElementChild as HTMLElement | null;
    if (!target) {
      pin();
      return;
    }
    const top = target.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
    el.scrollTo({ top: Math.max(0, top), behavior: 'auto' });
    // Reflect the real resulting position: a long reply lands not-at-bottom (so the RO leaves the
    // user reading its top), a short one clamps to the bottom and stays pinned.
    atBottomRef.current = nearBottom(el);
  }, [scrollRef, contentRef, pin]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      atBottomRef.current = nearBottom(el);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [scrollRef]);

  // Explicit new-content event (new message / working card / streamed delta): pin to the bottom —
  // EXCEPT the one reply-fill transition, which aligns the reply's top instead. Merged into a
  // single effect (rather than two) so the two scrolls can't race on the same commit.
  const prevIdRef = useRef<string | null>(lastId);
  const prevHasReplyRef = useRef(lastHasReply);
  useEffect(() => {
    const prevId = prevIdRef.current;
    const prevHasReply = prevHasReplyRef.current;
    prevIdRef.current = lastId;
    prevHasReplyRef.current = lastHasReply;
    const replyArrived = lastId !== null && lastId === prevId && !prevHasReply && lastHasReply;
    if (replyArrived) alignLastMessageTop();
    else pin();
  }, [resetKey, lastId, lastHasReply, pin, alignLastMessageTop]);

  // Re-pin through async growth + below-thread layout shifts, guarded on "was at the bottom".
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (atBottomRef.current) pin();
    });
    ro.observe(el);
    if (contentRef.current) ro.observe(contentRef.current);
    return () => ro.disconnect();
  }, [scrollRef, contentRef, pin]);
}
