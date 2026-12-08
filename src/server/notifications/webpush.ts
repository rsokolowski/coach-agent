import webpush from 'web-push';
import { log } from '@/server/log';
import { getConfig } from '@/server/config';

// Public key + subject come from config; the private key stays a secret in env.
export function getVapidPublicKey(): string | null {
  return getConfig().push.vapidPublicKey;
}

function vapidPrivateKey(): string | null {
  const k = process.env.VAPID_PRIVATE_KEY?.trim();
  return k ? k : null;
}

export function vapidConfigured(): boolean {
  const { push } = getConfig();
  return Boolean(push.vapidPublicKey && vapidPrivateKey() && push.vapidSubject);
}

let configured = false;
function ensureVapid(): boolean {
  if (configured) return true;
  if (!vapidConfigured()) return false;
  const { push } = getConfig();
  webpush.setVapidDetails(push.vapidSubject!, push.vapidPublicKey!, vapidPrivateKey()!);
  configured = true;
  return true;
}

export type PushTarget = { endpoint: string; p256dh: string; auth: string };
export type NagPayload = { title: string; body: string; url: string; tag: string };
export type SendResult = 'ok' | 'gone' | 'error';

// Send one push. 'gone' (404/410) means the subscription is dead and the caller
// should delete it; 'error' is a transient/other failure (logged, not fatal).
export async function sendPush(target: PushTarget, payload: NagPayload): Promise<SendResult> {
  if (!ensureVapid()) {
    log.warn('sendPush: VAPID not configured; skipping');
    return 'error';
  }
  try {
    await webpush.sendNotification(
      { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
      JSON.stringify(payload),
    );
    return 'ok';
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 404 || status === 410) return 'gone';
    log.error({ err, endpoint: target.endpoint }, 'sendPush failed');
    return 'error';
  }
}
