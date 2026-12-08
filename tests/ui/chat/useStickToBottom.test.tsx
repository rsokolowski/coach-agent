import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useStickToBottom, type LastMessageSignal } from '@/ui/chat/useStickToBottom';

// jsdom has no layout (scrollHeight/clientHeight/scrollTop are always 0) and no ResizeObserver,
// so we drive both by hand: define the element geometry and capture the RO callback so a test
// can fire a "resize" on demand. This lets us assert the pin DECISION (the actual fix) without
// a real layout engine.

let roCallback: ResizeObserverCallback | undefined;

beforeEach(() => {
  roCallback = undefined;
  globalThis.ResizeObserver = class {
    constructor(cb: ResizeObserverCallback) {
      roCallback = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

afterEach(() => {
  // @ts-expect-error -- tear down the per-test polyfill
  delete globalThis.ResizeObserver;
});

function setGeom(
  el: HTMLElement,
  geom: { scrollHeight: number; clientHeight: number; scrollTop: number },
) {
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: geom.scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: geom.clientHeight });
  Object.defineProperty(el, 'scrollTop', { configurable: true, writable: true, value: geom.scrollTop });
}

function fireResize() {
  act(() => {
    roCallback?.([], {} as ResizeObserver);
  });
}

function mountHook(scrollEl: HTMLElement, contentEl: HTMLElement, initialKey: unknown) {
  const scrollRef = { current: scrollEl };
  const contentRef = { current: contentEl };
  return renderHook(({ k }) => useStickToBottom(scrollRef, contentRef, k), {
    initialProps: { k: initialKey },
  });
}

// A scrollTo stub that emulates the browser: it also moves scrollTop, so nearBottom() reads the
// real resulting position after the hook scrolls (jsdom's scrollTo is a no-op otherwise).
function scrollingStub(el: HTMLElement) {
  const fn = vi.fn((opts: ScrollToOptions) => {
    if (typeof opts?.top === 'number') el.scrollTop = opts.top;
  });
  el.scrollTo = fn as unknown as typeof el.scrollTo;
  return fn;
}

function stubRectTop(el: HTMLElement, top: number) {
  el.getBoundingClientRect = () => ({ top }) as DOMRect;
}

function mountReplyHook(
  scrollEl: HTMLElement,
  contentEl: HTMLElement,
  initial: { k: unknown; last: LastMessageSignal | null },
) {
  const scrollRef = { current: scrollEl };
  const contentRef = { current: contentEl };
  return renderHook(({ k, last }) => useStickToBottom(scrollRef, contentRef, k, last), {
    initialProps: initial,
  });
}

describe('useStickToBottom', () => {
  it('pins to the bottom when the reset key changes (a new message arrives)', () => {
    const scrollEl = document.createElement('div');
    const contentEl = document.createElement('div');
    scrollEl.appendChild(contentEl);
    setGeom(scrollEl, { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });
    const scrollTo = vi.fn();
    scrollEl.scrollTo = scrollTo as unknown as typeof scrollEl.scrollTo;

    const { rerender } = mountHook(scrollEl, contentEl, 0);
    scrollTo.mockClear(); // ignore the initial mount pin

    setGeom(scrollEl, { scrollHeight: 1400, clientHeight: 400, scrollTop: 600 });
    act(() => rerender({ k: 1 }));

    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1400 }));
  });

  it('re-pins on a resize (async media / footer shift) while the user is at the bottom', () => {
    const scrollEl = document.createElement('div');
    const contentEl = document.createElement('div');
    scrollEl.appendChild(contentEl);
    // User sitting at the bottom: scrollHeight - clientHeight - scrollTop = 0.
    setGeom(scrollEl, { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });
    const scrollTo = vi.fn();
    scrollEl.scrollTo = scrollTo as unknown as typeof scrollEl.scrollTo;

    mountHook(scrollEl, contentEl, 0);
    // The scroll listener latches "at bottom" from the current geometry.
    act(() => scrollEl.dispatchEvent(new Event('scroll')));
    scrollTo.mockClear();

    // An image finishes loading: content grew, the viewport is no longer pinned.
    setGeom(scrollEl, { scrollHeight: 1240, clientHeight: 400, scrollTop: 600 });
    fireResize();

    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1240 }));
  });

  it('pins instantly even for a later message, so a smooth animation cannot corrupt the guard', () => {
    // A smooth scrollTo animates over several frames and fires intermediate 'scroll' events whose
    // mid-flight positions would flip atBottomRef to false and defeat the resize re-pin. So the
    // pin must always be instant ('auto'), including for messages after the first.
    const scrollEl = document.createElement('div');
    const contentEl = document.createElement('div');
    scrollEl.appendChild(contentEl);
    setGeom(scrollEl, { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });
    const scrollTo = vi.fn();
    scrollEl.scrollTo = scrollTo as unknown as typeof scrollEl.scrollTo;

    const { rerender } = mountHook(scrollEl, contentEl, 0);
    scrollTo.mockClear(); // ignore the initial mount pin

    act(() => rerender({ k: 1 }));

    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'auto' }));
  });

  it('does NOT re-pin on a resize while the user has scrolled up to read history', () => {
    const scrollEl = document.createElement('div');
    const contentEl = document.createElement('div');
    scrollEl.appendChild(contentEl);
    // User scrolled up: far from the bottom.
    setGeom(scrollEl, { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 });
    const scrollTo = vi.fn();
    scrollEl.scrollTo = scrollTo as unknown as typeof scrollEl.scrollTo;

    mountHook(scrollEl, contentEl, 0);
    act(() => scrollEl.dispatchEvent(new Event('scroll')));
    scrollTo.mockClear();

    // A background-job strip appears (content/layout shifts) — but the user is reading history.
    setGeom(scrollEl, { scrollHeight: 1000, clientHeight: 360, scrollTop: 0 });
    fireResize();

    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('aligns the last message top (not the bottom) when the reply lands in place', () => {
    const scrollEl = document.createElement('div');
    const contentEl = document.createElement('div');
    const bubble = document.createElement('div');
    contentEl.appendChild(bubble); // the last message row — content wrapper's lastElementChild
    scrollEl.appendChild(contentEl);
    // Working card showing, pinned at the bottom.
    setGeom(scrollEl, { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });
    const scrollTo = scrollingStub(scrollEl);
    stubRectTop(scrollEl, 100);
    stubRectTop(bubble, 700); // 700 - 100 + scrollTop(600) => target top 1200

    const { rerender } = mountReplyHook(scrollEl, contentEl, {
      k: 0,
      last: { id: 'live', hasReply: false },
    });
    scrollTo.mockClear(); // ignore the initial mount pin

    // The reply lands: same bubble id, empty→text, and the thread grew tall.
    setGeom(scrollEl, { scrollHeight: 3000, clientHeight: 400, scrollTop: 600 });
    act(() => rerender({ k: 1, last: { id: 'live', hasReply: true } }));

    // Scrolled to the bubble's top, instantly — NOT to the (grown) bottom of 3000.
    expect(scrollTo).toHaveBeenCalledWith({ top: 1200, behavior: 'auto' });
    expect(scrollTo).not.toHaveBeenCalledWith(expect.objectContaining({ top: 3000 }));
  });

  it('does NOT re-pin on later async growth after a reply-top align (user not at bottom)', () => {
    const scrollEl = document.createElement('div');
    const contentEl = document.createElement('div');
    const bubble = document.createElement('div');
    contentEl.appendChild(bubble);
    scrollEl.appendChild(contentEl);
    setGeom(scrollEl, { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });
    const scrollTo = scrollingStub(scrollEl);
    stubRectTop(scrollEl, 100);
    stubRectTop(bubble, 700);

    const { rerender } = mountReplyHook(scrollEl, contentEl, {
      k: 0,
      last: { id: 'live', hasReply: false },
    });

    setGeom(scrollEl, { scrollHeight: 3000, clientHeight: 400, scrollTop: 600 });
    act(() => rerender({ k: 1, last: { id: 'live', hasReply: true } }));
    // The align left scrollTop at 1200; nearBottom(3000-400-1200=1400) is false → not pinned.
    scrollTo.mockClear();

    // Below-reply media (a video/form) finishes loading and grows the thread further.
    setGeom(scrollEl, { scrollHeight: 3400, clientHeight: 400, scrollTop: 1200 });
    fireResize();

    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('pins to the bottom again on the next user message after a reply-top align', () => {
    const scrollEl = document.createElement('div');
    const contentEl = document.createElement('div');
    const bubble = document.createElement('div');
    contentEl.appendChild(bubble);
    scrollEl.appendChild(contentEl);
    setGeom(scrollEl, { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });
    const scrollTo = scrollingStub(scrollEl);
    stubRectTop(scrollEl, 100);
    stubRectTop(bubble, 700);

    const { rerender } = mountReplyHook(scrollEl, contentEl, {
      k: 0,
      last: { id: 'live', hasReply: false },
    });
    setGeom(scrollEl, { scrollHeight: 3000, clientHeight: 400, scrollTop: 600 });
    act(() => rerender({ k: 1, last: { id: 'live', hasReply: true } }));
    scrollTo.mockClear();

    // User sends a new message: a distinct last-row id, already "filled" — this is a plain pin.
    setGeom(scrollEl, { scrollHeight: 3200, clientHeight: 400, scrollTop: 1200 });
    act(() => rerender({ k: 2, last: { id: 'user:2', hasReply: true } }));

    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 3200 }));
  });

  it('pins (never aligns) when a busy-reject drops the empty bubble and the user row becomes last', () => {
    // send() stamps the user row and its empty assistant bubble with the SAME createdAt; on a
    // 409 the bubble is dropped and the user row becomes last. Without namespaced ids the two
    // read as one message whose hasReply flipped false→true — a false reply-arrival that would
    // yank the user's own message to the viewport top instead of staying pinned.
    const scrollEl = document.createElement('div');
    const contentEl = document.createElement('div');
    const bubble = document.createElement('div');
    contentEl.appendChild(bubble);
    scrollEl.appendChild(contentEl);
    setGeom(scrollEl, { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });
    const scrollTo = scrollingStub(scrollEl);
    stubRectTop(scrollEl, 100);
    stubRectTop(bubble, 700);

    const ts = '2026-07-11T20:00:00.000Z';
    const { rerender } = mountReplyHook(scrollEl, contentEl, {
      k: 0,
      last: { id: `asst:${ts}`, hasReply: false },
    });
    scrollTo.mockClear();

    // Busy-reject: empty bubble dropped, the user row (same createdAt) is now last.
    act(() => rerender({ k: 1, last: { id: `user:${ts}`, hasReply: true } }));

    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1000 }));
    expect(scrollTo).not.toHaveBeenCalledWith(expect.objectContaining({ top: 1200 }));
  });
});

describe('lastMessageSignal', () => {
  it('namespaces user vs assistant ids so a shared createdAt can never collide', async () => {
    const { lastMessageSignal } = await import('@/ui/chat/useStickToBottom');
    const ts = '2026-07-11T20:00:00.000Z';
    const user = lastMessageSignal([{ kind: 'user', text: 'hej', createdAt: ts }]);
    const asst = lastMessageSignal([
      { kind: 'user', text: 'hej', createdAt: ts },
      { kind: 'assistant', text: '', toolChips: [], createdAt: ts },
    ]);
    expect(user?.id).not.toBe(asst?.id);
    expect(user?.hasReply).toBe(true);
    expect(asst?.hasReply).toBe(false);
  });
});
