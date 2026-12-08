import { describe, it, expect } from 'vitest';
import manifest from '@/app/manifest';

describe('web app manifest', () => {
  const m = manifest();

  it('carries the identity fields the install prompt needs', () => {
    expect(m.name).toBe('Trener osobisty');
    expect(m.short_name).toBe('Trener');
    expect(m.start_url).toBe('/today');
    expect(m.display).toBe('standalone');
    expect(m.lang).toBe('pl');
  });

  it('uses the dark theme colors so the splash/status bar match the UI', () => {
    expect(m.background_color).toBe('#0a0a0a');
    expect(m.theme_color).toBe('#0a0a0a');
  });

  it('declares 192 and 512 icons in both any and maskable purposes', () => {
    const icons = m.icons ?? [];
    const has = (size: string, purpose: string) =>
      icons.some(
        (i) => i.sizes === size && (i.purpose ?? 'any') === purpose && i.type === 'image/png',
      );
    // Chrome requires a 512 icon; Android adaptive icons need a maskable one.
    expect(has('192x192', 'any')).toBe(true);
    expect(has('512x512', 'any')).toBe(true);
    expect(has('192x192', 'maskable')).toBe(true);
    expect(has('512x512', 'maskable')).toBe(true);
  });

  it('points icons at committed public assets', () => {
    for (const i of m.icons ?? []) {
      expect(i.src.startsWith('/icons/')).toBe(true);
    }
  });
});
