export async function register() {
  // Only run on the Node.js runtime (not Edge); guard for completeness.
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  // Skip during build (next build runs instrumentation with NODE_ENV=production but no DB available).
  if (process.env.NEXT_PHASE === 'phase-production-build') return;

  // Fail fast on bad/missing config before anything else boots. getConfig() throws on an
  // unreadable file or a schema violation; validateRequiredSecrets flags secrets the loaded
  // config needs but env doesn't supply. Next 16 does NOT abort on a register() throw — it
  // logs and keeps serving 500s (verified empirically) — so exit explicitly: a crash-looping
  // container is visible at deploy; a "running" one that 500s everything is not.
  const { getConfig, validateRequiredSecrets, configFilePath } = await import('@/server/config');
  const { log } = await import('@/server/log');
  try {
    const cfg = getConfig();
    const missing = validateRequiredSecrets(cfg);
    if (missing.length) {
      throw new Error(`Missing required secrets for the loaded config: ${missing.join(', ')}`);
    }
  } catch (err) {
    console.error('[boot] FATAL: invalid configuration', err);
    process.exit(1);
  }
  log.info(`config loaded from ${configFilePath()}`);

  const { runRecoverySweep } = await import('@/server/jobs/recover');
  const { startRunner, registerShutdownHandlers } = await import('@/server/jobs/runner');

  // Register the SIGTERM/SIGINT drain first (idempotent) so a signal arriving during the boot
  // sweep still triggers a graceful drain rather than a hard kill.
  registerShutdownHandlers();

  try {
    const n = await runRecoverySweep();
    if (n > 0) {
      console.log(`[boot] recovered ${n} stuck jobs`);
    }
    startRunner();
  } catch (err) {
    // Don't crash boot if the runner can't start; jobs will just queue.
    console.error('[boot] failed to start job runner', err);
  }
}
