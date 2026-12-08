import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import {
  computeFocus,
  FocusScrollProvider,
  FocusUnit,
} from '@/ui/today/FocusScroll';

// The visible band in these tests: jsdom's innerHeight is 768, so with HEADER_PX=48 and
// NAV_PX=64 the band is viewTop=48, viewHeight=656 and its center is 376.
const VIEW_TOP = 48;
const VIEW_HEIGHT = 656;
const BAND_CENTER = VIEW_TOP + VIEW_HEIGHT / 2; // 376

function mockMatchMedia(matchers: Record<string, boolean>) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: matchers[query] ?? false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

// A run-immediately rAF so a dispatched scroll applies styles synchronously.
function stubImmediateRaf() {
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
}

const ACTIVE = {
  '(max-width: 767px)': true,
  '(prefers-reduced-motion: reduce)': false,
};

afterEach(() => {
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute('style');
});

describe('computeFocus', () => {
  it('returns full scale/opacity for a centered unit', () => {
    const height = 100;
    const top = BAND_CENTER - height / 2;
    const { scale, opacity } = computeFocus(top, height, VIEW_TOP, VIEW_HEIGHT);
    expect(scale).toBeCloseTo(1, 5);
    expect(opacity).toBeCloseTo(1, 5);
  });

  it('clamps to min scale/opacity for a far unit (d >= 0.7 * viewHeight)', () => {
    const height = 100;
    // Push the center a full viewHeight below the band center — well past 0.7*viewHeight.
    const top = BAND_CENTER + VIEW_HEIGHT - height / 2;
    const { scale, opacity } = computeFocus(top, height, VIEW_TOP, VIEW_HEIGHT);
    expect(scale).toBeCloseTo(0.9, 5);
    expect(opacity).toBeCloseTo(0.4, 5);
  });

  it('is monotonic: farther units dim and shrink more', () => {
    const height = 100;
    const near = computeFocus(BAND_CENTER + 50 - height / 2, height, VIEW_TOP, VIEW_HEIGHT);
    const mid = computeFocus(BAND_CENTER + 150 - height / 2, height, VIEW_TOP, VIEW_HEIGHT);
    expect(mid.scale).toBeLessThan(near.scale);
    expect(mid.opacity).toBeLessThan(near.opacity);
    expect(near.scale).toBeLessThan(1);
  });
});

describe('FocusScrollProvider (inactive)', () => {
  it('without matchMedia renders children and sets no root styles or transforms', () => {
    // jsdom has no matchMedia; ensure it is absent for this test.
    vi.stubGlobal('matchMedia', undefined);
    const { getByTestId } = render(
      <FocusScrollProvider>
        <FocusUnit>
          <span data-testid="child">hi</span>
        </FocusUnit>
      </FocusScrollProvider>,
    );
    expect(getByTestId('child')).toBeInTheDocument();
    expect(document.documentElement.style.scrollSnapType).toBe('');
    const unit = getByTestId('child').parentElement as HTMLElement;
    expect(unit.style.transform).toBe('');
    expect(unit.style.opacity).toBe('');
  });

  it('is inactive when prefers-reduced-motion matches', () => {
    mockMatchMedia({ '(max-width: 767px)': true, '(prefers-reduced-motion: reduce)': true });
    render(
      <FocusScrollProvider>
        <FocusUnit>
          <span>x</span>
        </FocusUnit>
      </FocusScrollProvider>,
    );
    expect(document.documentElement.style.scrollSnapType).toBe('');
  });
});

describe('FocusScrollProvider (active)', () => {
  it('applies root snap styles on mount and clears them on unmount', () => {
    mockMatchMedia(ACTIVE);
    stubImmediateRaf();
    const { unmount } = render(
      <FocusScrollProvider>
        <div>content</div>
      </FocusScrollProvider>,
    );
    const root = document.documentElement;
    expect(root.style.scrollSnapType).toBe('y proximity');
    expect(root.style.scrollPaddingTop).toBe('48px');
    expect(root.style.scrollPaddingBottom).toBe('64px');
    unmount();
    expect(root.style.scrollSnapType).toBe('');
    expect(root.style.scrollPaddingTop).toBe('');
    expect(root.style.scrollPaddingBottom).toBe('');
  });

  it('styles registered units on scroll: off-center dimmed, centered near full', () => {
    mockMatchMedia(ACTIVE);
    stubImmediateRaf();
    const { getByTestId } = render(
      <FocusScrollProvider>
        <FocusUnit>
          <span data-testid="centered">a</span>
        </FocusUnit>
        <FocusUnit>
          <span data-testid="far">b</span>
        </FocusUnit>
      </FocusScrollProvider>,
    );
    const centered = getByTestId('centered').parentElement as HTMLElement;
    const far = getByTestId('far').parentElement as HTMLElement;
    centered.getBoundingClientRect = () =>
      ({ top: BAND_CENTER - 50, height: 100 }) as DOMRect;
    far.getBoundingClientRect = () => ({ top: 1000, height: 100 }) as DOMRect;

    fireEvent.scroll(window);

    // transform stays a raw string; the numeric `opacity` is normalized by jsdom's CSSOM.
    expect(centered.style.transform).toBe('scale(1.0000)');
    expect(centered.style.opacity).toBe('1');
    expect(far.style.transform).toBe('scale(0.9000)');
    expect(far.style.opacity).toBe('0.4');
  });

  it('lights the only unit fully even when it sits far from the band center', () => {
    // The scroll-extreme / short-page case: a lone unit can never reach the center, so
    // without the nearest-unit clamp it would render permanently dimmed.
    mockMatchMedia(ACTIVE);
    stubImmediateRaf();
    const { getByTestId } = render(
      <FocusScrollProvider>
        <FocusUnit>
          <span data-testid="lone">a</span>
        </FocusUnit>
      </FocusScrollProvider>,
    );
    const lone = getByTestId('lone').parentElement as HTMLElement;
    lone.getBoundingClientRect = () => ({ top: 1000, height: 100 }) as DOMRect;

    fireEvent.scroll(window);

    expect(lone.style.transform).toBe('scale(1.0000)');
    expect(lone.style.opacity).toBe('1');
  });

  it('with two off-center units, lights the nearer one and dims the farther', () => {
    mockMatchMedia(ACTIVE);
    stubImmediateRaf();
    const { getByTestId } = render(
      <FocusScrollProvider>
        <FocusUnit>
          <span data-testid="near">a</span>
        </FocusUnit>
        <FocusUnit>
          <span data-testid="far">b</span>
        </FocusUnit>
      </FocusScrollProvider>,
    );
    const near = getByTestId('near').parentElement as HTMLElement;
    const far = getByTestId('far').parentElement as HTMLElement;
    // Both centers are below the band center (376); neither is centered.
    near.getBoundingClientRect = () => ({ top: 450, height: 100 }) as DOMRect; // center 500
    far.getBoundingClientRect = () => ({ top: 850, height: 100 }) as DOMRect; // center 900

    fireEvent.scroll(window);

    // The nearer unit is clamped fully lit; the farther keeps the distance-based dim.
    expect(near.style.transform).toBe('scale(1.0000)');
    expect(near.style.opacity).toBe('1');
    expect(Number(far.style.opacity)).toBeLessThan(1);
    expect(far.style.transform).not.toBe('scale(1.0000)');
  });

  it('measures real header/nav heights for the band insets when present', () => {
    mockMatchMedia(ACTIVE);
    stubImmediateRaf();
    const { getByTestId } = render(
      <FocusScrollProvider>
        <header data-testid="hdr" />
        <nav data-testid="nav" />
        <FocusUnit>
          <span data-testid="u">a</span>
        </FocusUnit>
      </FocusScrollProvider>,
    );
    const root = document.documentElement;
    // jsdom reports 0-height rects on mount, so activate() falls back to the constants.
    expect(root.style.scrollPaddingTop).toBe('48px');
    expect(root.style.scrollPaddingBottom).toBe('64px');

    // Give the chrome real heights and re-measure via a resize: the insets follow.
    getByTestId('hdr').getBoundingClientRect = () => ({ height: 60 }) as DOMRect;
    getByTestId('nav').getBoundingClientRect = () => ({ height: 80 }) as DOMRect;
    fireEvent(window, new Event('resize'));

    expect(root.style.scrollPaddingTop).toBe('60px');
    expect(root.style.scrollPaddingBottom).toBe('80px');
  });

  it('suspends snap and forces the focused unit full on keyboard focusin, restoring on focusout', () => {
    mockMatchMedia(ACTIVE);
    stubImmediateRaf();
    const { getByTestId } = render(
      <FocusScrollProvider>
        <FocusUnit>
          <input data-testid="field" />
        </FocusUnit>
      </FocusScrollProvider>,
    );
    const input = getByTestId('field');
    const unit = input.parentElement as HTMLElement;
    const root = document.documentElement;

    fireEvent.focusIn(input);
    expect(root.style.scrollSnapType).toBe('none');
    expect(unit.style.transform).toBe('scale(1)');
    expect(unit.style.opacity).toBe('1');
    // Pin is written with the transition suspended, then restored — never left as 'none'.
    expect(unit.style.transition).toBe('transform .18s ease-out, opacity .18s ease-out');

    fireEvent.focusOut(input);
    expect(root.style.scrollSnapType).toBe('y proximity');
  });

  it('restores root snap when the focused unit unmounts (no focusout fires)', () => {
    mockMatchMedia(ACTIVE);
    stubImmediateRaf();
    function Wrapper({ show }: { show: boolean }) {
      return (
        <FocusScrollProvider>
          {show && (
            <FocusUnit>
              <input data-testid="field" />
            </FocusUnit>
          )}
        </FocusScrollProvider>
      );
    }
    const { getByTestId, rerender } = render(<Wrapper show />);
    const root = document.documentElement;

    fireEvent.focusIn(getByTestId('field'));
    expect(root.style.scrollSnapType).toBe('none');

    // Unmount the focused unit: its focusout may never fire, but unregister must release.
    rerender(<Wrapper show={false} />);
    expect(root.style.scrollSnapType).toBe('y proximity');
  });

  it('clears unit inline transform/opacity when the media query changes to inactive', () => {
    // A matchMedia mock that stores 'change' listeners and reads live `matches`, so we can
    // flip active -> inactive and drive sync() without an unmount.
    const listeners: Record<string, Array<() => void>> = {};
    const state: Record<string, boolean> = {
      '(max-width: 767px)': true,
      '(prefers-reduced-motion: reduce)': false,
    };
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        get matches() {
          return state[query] ?? false;
        },
        media: query,
        onchange: null,
        addEventListener: (_type: string, cb: () => void) => {
          (listeners[query] ??= []).push(cb);
        },
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );
    stubImmediateRaf();
    const { getByTestId } = render(
      <FocusScrollProvider>
        <FocusUnit>
          <span data-testid="u">a</span>
        </FocusUnit>
      </FocusScrollProvider>,
    );
    const unit = getByTestId('u').parentElement as HTMLElement;
    unit.getBoundingClientRect = () => ({ top: 1000, height: 100 }) as DOMRect;

    // Lone unit: it is the nearest to the band center, so the clamp lights it fully even
    // though its rect sits far off-center. We just need a non-empty transform to prove the
    // reset below clears it.
    fireEvent.scroll(window);
    expect(unit.style.transform).toBe('scale(1.0000)');

    // Flip the viewport to wide and fire the mobile media 'change' listener.
    state['(max-width: 767px)'] = false;
    for (const cb of listeners['(max-width: 767px)'] ?? []) cb();

    expect(unit.style.transform).toBe('');
    expect(unit.style.opacity).toBe('');
    // The reset must not leave the transition disabled: a later re-activation (or React
    // re-render) still needs the .18s tween.
    expect(unit.style.transition).toBe('transform .18s ease-out, opacity .18s ease-out');
  });
});

describe('FocusUnit (no provider)', () => {
  it('renders a plain styled div with snap alignment and does nothing else', () => {
    const { getByTestId } = render(
      <FocusUnit className="extra">
        <span data-testid="child">hi</span>
      </FocusUnit>,
    );
    const unit = getByTestId('child').parentElement as HTMLElement;
    expect(unit.style.scrollSnapAlign).toBe('center');
    expect(unit.style.transformOrigin).toBe('center');
    expect(unit.style.transition).toBe('transform .18s ease-out, opacity .18s ease-out');
    expect(unit.className).toContain('extra');
    expect(unit.style.transform).toBe('');
  });
});
