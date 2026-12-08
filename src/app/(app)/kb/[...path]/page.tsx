import { notFound } from 'next/navigation';
import { requireOnboarded } from '@/server/auth-gate';
import { readKbFile, getDataRoot } from '@/server/kb/fs';
import { KbFileView } from '@/ui/kb/KbFileView';

export default async function KbFilePage({ params }: { params: Promise<{ path: string[] }> }) {
  const { userId } = await requireOnboarded();
  const { path } = await params;
  const relPath = path.join('/') + '.md';
  let file: { description: string; content: string };
  try {
    file = await readKbFile(getDataRoot(), userId, relPath);
  } catch {
    notFound();
  }
  return <KbFileView relPath={relPath} description={file.description} content={file.content} />;
}
