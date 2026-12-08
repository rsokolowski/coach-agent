import type { NextConfig } from 'next';
import createNextIntlPlugin from 'next-intl/plugin';
import { securityHeaders } from './src/lib/security-headers';

const withNextIntl = createNextIntlPlugin('./src/i18n.ts');

const nextConfig: NextConfig = {
  output: 'standalone',
  // Don't advertise the framework/version.
  poweredByHeader: false,
  // Default '.next'; the e2e runner (scripts/e2e.ts) overrides this to an isolated
  // dir so its host-run `next dev` never contends with the Docker dev stack's .next
  // (whose root-owned Turbopack cache would otherwise deny the lockfile).
  distDir: process.env.NEXT_DIST_DIR || '.next',
  // `next dev` self-identifies as host `localhost`, but we reach the Docker dev stacks
  // via `127.0.0.1:<port>` (and through a host→container port remap, e.g. 3100→3000).
  // Next's dev cross-origin check is host-based, so it rejects the Turbopack HMR
  // websocket (Origin 127.0.0.1 ≠ localhost) — which silently blocks hydration, leaving
  // the UI inert. Allow the loopback hosts so HMR connects and pages hydrate in dev.
  allowedDevOrigins: ['127.0.0.1', 'localhost'],
  // Pin the Turbopack root to THIS project dir. In a git worktree (under
  // .claude/worktrees/, nested inside the main checkout) Next would otherwise infer
  // the workspace root from the main repo's lockfile higher up the tree and resolve
  // source from the WRONG checkout — so `next dev` here served the main repo's modules.
  turbopack: { root: process.cwd() },
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default withNextIntl(nextConfig);
