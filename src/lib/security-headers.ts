// Baseline security response headers applied to every route in next.config.ts.
// HSTS is terminated at the Cloudflare edge; these cover what the origin must send.
// The CSP is intentionally conservative — it constrains framing, <base>, and plugins
// without restricting script/style/img/connect/frame-src, so it adds clickjacking and
// base-tag protection without risking breakage of Next's inline scripts or the
// youtube-nocookie video embeds.
export const securityHeaders: { key: string; value: string }[] = [
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  {
    key: 'Content-Security-Policy',
    value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
  },
];
