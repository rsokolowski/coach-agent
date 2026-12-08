import { describe, it, expect, vi } from 'vitest';
import type { ReactElement } from 'react';

// geist/font/* import next/font/local, which only resolves under Next's build
// transform (not vitest). Mock them the way next/font components are normally
// tested: fixed .variable class names we can assert the layout applies.
vi.mock('geist/font/sans', () => ({ GeistSans: { variable: '__geist_sans_test' } }));
vi.mock('geist/font/mono', () => ({ GeistMono: { variable: '__geist_mono_test' } }));

vi.mock('next-intl/server', () => ({
  getLocale: () => Promise.resolve('pl'),
  getMessages: () => Promise.resolve({}),
}));

vi.mock('@/ui/pwa/ServiceWorkerRegister', () => ({
  ServiceWorkerRegister: () => null,
}));

import RootLayout from '@/app/layout';
import { GeistSans } from 'geist/font/sans';
import { GeistMono } from 'geist/font/mono';

describe('RootLayout', () => {
  it('applies the Geist font variable classes and dark on <html>', async () => {
    const tree = (await RootLayout({ children: null })) as ReactElement<{ className?: string }>;
    const classes = (tree.props.className ?? '').split(/\s+/);

    // The regression: layout.tsx used to apply no font class, so var(--font-sans)
    // resolved to nothing and the whole app fell back to Times New Roman.
    expect(classes).toContain(GeistSans.variable);
    expect(classes).toContain(GeistMono.variable);
    expect(classes).toContain('dark');
  });
});
