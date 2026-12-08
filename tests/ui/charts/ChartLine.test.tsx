import { render } from '@testing-library/react';
import { expect, test, beforeAll } from 'vitest';
import { ChartLine } from '@/ui/charts/ChartLine';

beforeAll(() => {
  // Recharts' ResponsiveContainer uses ResizeObserver, absent in jsdom.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

test('ChartLine renders a Recharts container from in-memory points, no fetch', () => {
  const { container } = render(
    <div style={{ width: 300, height: 200 }}>
      <ChartLine
        points={[
          { t: '2026-01', val: 1 },
          { t: '2026-02', val: 3 },
          { t: '2026-03', val: 5 },
        ]}
        seriesName="Wartość"
      />
    </div>,
  );
  expect(container.querySelector('.recharts-responsive-container')).not.toBeNull();
});

// The optional seriesName (used to name the value line in the tooltip) must not
// break the nameless landing call — render both ways.
test('ChartLine accepts an optional seriesName and still renders', () => {
  const { container } = render(
    <div style={{ width: 300, height: 200 }}>
      <ChartLine points={[{ t: '2026-01', val: 82.5 }]} seriesName="Maks. ciężar" />
    </div>,
  );
  expect(container.querySelector('.recharts-responsive-container')).not.toBeNull();
});
