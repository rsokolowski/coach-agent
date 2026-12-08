import { requireOnboarded } from '@/server/auth-gate';
import { userHasPushSubscription } from '@/server/db/queries';
import { getVapidPublicKey } from '@/server/notifications/webpush';
import { NotificationsClient } from '@/ui/notifications/NotificationsClient';

export default async function NotificationsPage() {
  const { userId } = await requireOnboarded();
  const enabled = await userHasPushSubscription(userId);
  return (
    <NotificationsClient vapidPublicKey={getVapidPublicKey()} initiallyEnabled={enabled} />
  );
}
