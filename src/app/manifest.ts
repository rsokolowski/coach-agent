import type { MetadataRoute } from 'next';

// Served at /manifest.webmanifest; Next auto-injects <link rel="manifest"> app-wide.
// Colors mirror the neutral-950 dark UI so the install splash + Android status bar match.
// See docs/superpowers/specs/2026-06-19-pwa-installable-design.md.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Trener osobisty',
    short_name: 'Trener',
    description: 'Twój osobisty trener',
    lang: 'pl',
    dir: 'ltr',
    start_url: '/today',
    display: 'standalone',
    background_color: '#0a0a0a',
    theme_color: '#0a0a0a',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      {
        src: '/icons/icon-192-maskable.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'maskable',
      },
      {
        src: '/icons/icon-512-maskable.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}
