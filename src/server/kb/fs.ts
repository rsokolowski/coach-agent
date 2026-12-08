import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import matter from 'gray-matter';

export type KbIndexEntry = {
  relPath: string;
  description: string;
  lastModified: Date;
};

export function getDataRoot(): string {
  const root = process.env.DATA_ROOT;
  if (root) return root;
  // Fail closed in production: silently relocating user KB/photos to a cwd-relative
  // dir would serve an empty data tree (or write to the wrong place) on a config drop.
  if (process.env.NODE_ENV === 'production') {
    throw new Error('DATA_ROOT must be set in production');
  }
  return path.join(process.cwd(), 'local-data');
}

function kbRoot(dataRoot: string, userId: string): string {
  return path.join(dataRoot, 'users', userId, 'kb');
}

// Reject absolute paths, `..` segments, non-.md extensions, and any resolved path
// that escapes the user's KB directory. The agent should never be able to read or
// write outside `/data/users/{uid}/kb/`.
function resolveSafePath(dataRoot: string, userId: string, relPath: string): string {
  if (!relPath || typeof relPath !== 'string') {
    throw new Error('kb path is required');
  }
  if (path.isAbsolute(relPath)) {
    throw new Error(`kb path must be relative, got: ${relPath}`);
  }
  if (relPath.split(/[/\\]/).includes('..')) {
    throw new Error(`kb path may not contain ".." segments, got: ${relPath}`);
  }
  if (!relPath.endsWith('.md')) {
    throw new Error(`kb path must end with .md, got: ${relPath}`);
  }
  const root = kbRoot(dataRoot, userId);
  const resolved = path.resolve(root, relPath);
  const rootResolved = path.resolve(root);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
    throw new Error(`kb path escapes user kb dir: ${relPath}`);
  }
  return resolved;
}

export async function readKbFile(
  dataRoot: string,
  userId: string,
  relPath: string,
): Promise<{ description: string; content: string }> {
  const abs = resolveSafePath(dataRoot, userId, relPath);
  let raw: string;
  try {
    raw = await readFile(abs, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`kb file not found: ${relPath}`);
    }
    throw e;
  }
  const parsed = matter(raw);
  const description = typeof parsed.data.description === 'string' ? parsed.data.description : '';
  return { description, content: parsed.content };
}

export async function writeKbFile(
  dataRoot: string,
  userId: string,
  relPath: string,
  description: string,
  content: string,
): Promise<void> {
  const abs = resolveSafePath(dataRoot, userId, relPath);
  await mkdir(path.dirname(abs), { recursive: true });
  const fm = matter.stringify(content, { description });
  await writeFile(abs, fm, 'utf8');
}

export async function deleteKbFile(
  dataRoot: string,
  userId: string,
  relPath: string,
): Promise<void> {
  const abs = resolveSafePath(dataRoot, userId, relPath);
  try {
    await rm(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
}

export async function walkKb(
  dataRoot: string,
  userId: string,
): Promise<{ relPath: string; abs: string; mtime: Date }[]> {
  const root = kbRoot(dataRoot, userId);
  try {
    await stat(root);
  } catch {
    return [];
  }
  const out: { relPath: string; abs: string; mtime: Date }[] = [];
  async function recur(dir: string) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await recur(abs);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const s = await stat(abs);
        out.push({ relPath: path.relative(root, abs).split(path.sep).join('/'), abs, mtime: s.mtime });
      }
    }
  }
  await recur(root);
  return out;
}

export async function buildKbIndex(dataRoot: string, userId: string): Promise<KbIndexEntry[]> {
  const files = await walkKb(dataRoot, userId);
  const out: KbIndexEntry[] = [];
  for (const f of files) {
    const raw = await readFile(f.abs, 'utf8');
    const parsed = matter(raw);
    const description = typeof parsed.data.description === 'string' ? parsed.data.description : '';
    out.push({ relPath: f.relPath, description, lastModified: f.mtime });
  }
  out.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return out;
}
