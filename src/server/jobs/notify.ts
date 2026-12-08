import type { PoolClient } from 'pg';
import { pool } from '@/server/db/client';
import { log } from '@/server/log';

// The Postgres LISTEN/NOTIFY channel the runner subscribes to. An enqueue fires an empty-
// payload NOTIFY; the runner just wakes and drains all claimable jobs (§8). The 2s poll is
// the floor — NOTIFY only collapses claim latency to ~ms, so a dropped notify is harmless.
const TURN_CHANNEL = 'turn_enqueued';

// Reconnect backoff for the dedicated LISTEN connection. Bounded so a persistently-down DB
// doesn't hot-loop, but short enough that the listener self-heals well within a poll cycle.
const RECONNECT_DELAY_MS = 2_000;

// Fire-and-forget NOTIFY after a chat_turn enqueue COMMITS (called from the ack route /
// post-tx). Best-effort: a missed notify only costs the 2s-poll fallback, so we swallow and
// log any error rather than letting it bubble into the request. Empty payload — the runner
// drains everything claimable on wake, so it needs no per-user routing here.
export async function notifyTurnEnqueued(): Promise<void> {
  try {
    await pool.query(`SELECT pg_notify('${TURN_CHANNEL}', '')`);
  } catch (err) {
    log.warn({ err }, 'notifyTurnEnqueued failed (poll fallback still applies)');
  }
}

export type TurnListener = {
  // UNLISTEN + release the dedicated connection, and stop any pending reconnect. After
  // stop() resolves, onNotify is never called again (no late wakes). Never throws.
  stop(): Promise<void>;
};

// Hold a dedicated pooled connection running `LISTEN turn_enqueued` for the runner's
// lifetime, invoking `onNotify` on every NOTIFY. Separate from the shared `db`/query pool
// usage (a LISTEN connection is long-lived and can't be returned mid-listen). On a
// connection error/end we log and reconnect after a short backoff, so a dropped LISTEN
// never stops job processing — the 2s poll keeps running regardless. Mirrors the
// dedicated-connection pattern in exec-lock.ts.
export function startTurnListener(onNotify: () => void): TurnListener {
  let stopped = false;
  let client: PoolClient | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  // Release a client back to the pool, swallowing the throw pg raises when it's already
  // gone (errored/ended connections are auto-removed by the Pool). Never throws.
  const safeRelease = (c: PoolClient) => {
    try {
      c.release();
    } catch {
      // already released / removed by the pool
    }
  };

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer !== null) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, RECONNECT_DELAY_MS);
  };

  // The single drop path for the LIVE connection. Critically guarded on `client === c`:
  // a late event from a SUPERSEDED connection (pg can emit a trailing 'error' after 'end',
  // or an old client can fire after a reconnect already installed a new `client`) is a
  // complete no-op here — it neither nulls the fresh `client` nor schedules a redundant
  // reconnect that would overwrite + orphan the live connection (a pool-slot leak). The
  // stale client is released defensively so it returns to the pool either way.
  const onDrop = (c: PoolClient, reason: string, err?: unknown) => {
    if (client !== c) {
      // A stale/superseded connection dropped — just return it to the pool; the live one
      // (or an in-flight reconnect) is unaffected.
      safeRelease(c);
      return;
    }
    log.warn({ err, reason }, 'turn-listener connection dropped; reconnecting');
    client = null;
    safeRelease(c);
    scheduleReconnect();
  };

  const connect = async (): Promise<void> => {
    // Don't reconnect if stopped OR if a live connection already exists (a redundant
    // reconnect would overwrite `client` and leak the prior LISTEN connection). `onDrop`
    // nulls `client` before scheduling, so the legitimate reconnect path always sees null.
    if (stopped || client !== null) return;
    let c: PoolClient;
    try {
      c = await pool.connect();
    } catch (err) {
      // Couldn't even check out a connection (pool exhausted / DB down). Don't crash —
      // back off and retry; the poll is the floor in the meantime.
      log.warn({ err }, 'turn-listener connect failed; will retry');
      scheduleReconnect();
      return;
    }
    // A connect that resolves after stop() must not leak the connection or wire handlers.
    if (stopped) {
      safeRelease(c);
      return;
    }
    client = c;

    // Wake the runner on every NOTIFY (empty payload — the runner drains all claimable jobs).
    c.on('notification', () => {
      if (stopped) return;
      onNotify();
    });
    // A connection-level error or end drops the LISTEN; both route through onDrop (reconnect
    // rather than crash the process). An unhandled 'error' on a pg client would otherwise
    // crash the process, so the handler must always be attached.
    c.on('error', (err: Error) => onDrop(c, 'error', err));
    c.on('end', () => onDrop(c, 'end'));

    try {
      await c.query(`LISTEN ${TURN_CHANNEL}`);
    } catch (err) {
      // The connection is bad; drop it (onDrop nulls client + releases + reconnects).
      onDrop(c, 'listen-failed', err);
    }
  };

  // Kick off the first connect; it runs to completion in the background. startTurnListener
  // itself never throws (the connect catch handles failures), so a boot-time DB blip can't
  // crash the runner — it just retries.
  void connect();

  return {
    async stop() {
      stopped = true;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const c = client;
      client = null;
      if (!c) return;
      try {
        await c.query(`UNLISTEN ${TURN_CHANNEL}`);
      } catch (err) {
        // A broken connection has effectively unlistened already; never throw on stop.
        log.warn({ err }, 'turn-listener UNLISTEN failed (connection already gone?)');
      } finally {
        safeRelease(c);
      }
    },
  };
}
