import { Type, type Schema } from '@google/genai';
import { deleteKbFile, getDataRoot, readKbFile, writeKbFile } from '@/server/kb/fs';
import { z } from 'zod';
import type { ToolDef } from '@/server/agent/types';

export const PathInput = z.object({ path: z.string().min(1) }).strict();
export const WriteInput = z
  .object({
    path: z.string().min(1),
    description: z
      .string()
      .min(1)
      .max(400, 'description must be <= 400 characters (~50 words)'),
    content: z.string(),
  })
  .strict();

const pathParam: Schema = {
  type: Type.STRING,
  description: 'KB-relative path, ending in .md. Example: "calisthenics/oac-progresje.md".',
};

export const kbReadTool: ToolDef = {
  name: 'kb_read',
  description: "Read a single KB file's description + full markdown content.",
  parameters: { type: Type.OBJECT, properties: { path: pathParam }, required: ['path'] },
  async execute(input, ctx) {
    const { path } = PathInput.parse(input);
    return await readKbFile(getDataRoot(), ctx.userId, path);
  },
};

export const kbWriteTool: ToolDef = {
  name: 'kb_write',
  description:
    "Write or overwrite a KB file. The description (~50 words) is stored in YAML frontmatter and is the only thing baked into the prompt — make it specific. Content is Polish markdown. Suggested top-level folders: calisthenics/, mobility/, running/, methodology/, personal/.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      path: pathParam,
      description: {
        type: Type.STRING,
        description: 'Short summary (~50 words, max 400 chars). Specific so future-you can spot it in the index.',
      },
      content: { type: Type.STRING, description: 'Pełna treść notatki w markdown (Polish).' },
    },
    required: ['path', 'description', 'content'],
  },
  async execute(input, ctx) {
    const parsed = WriteInput.parse(input);
    await writeKbFile(getDataRoot(), ctx.userId, parsed.path, parsed.description, parsed.content);
    return { ok: true };
  },
};

export const kbDeleteTool: ToolDef = {
  name: 'kb_delete',
  description: "Delete a KB file. Idempotent — no error if the file is already gone.",
  parameters: { type: Type.OBJECT, properties: { path: pathParam }, required: ['path'] },
  async execute(input, ctx) {
    const { path } = PathInput.parse(input);
    await deleteKbFile(getDataRoot(), ctx.userId, path);
    return { ok: true };
  },
};
