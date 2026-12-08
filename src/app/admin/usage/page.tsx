import { getAdminUsage } from '@/server/admin/usage';
import { UsageTable } from '@/ui/admin/UsageTable';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export default async function AdminUsagePage() {
  const data = await getAdminUsage();
  return <UsageTable data={data} />;
}
