import { Type } from '@google/genai';
import { z } from 'zod';
import type { ToolDef } from '@/server/agent/types';

export const EchoInput = z.object({ message: z.string() }).strict();

export const echoTool: ToolDef = {
  name: 'echo',
  description: 'Echo a message back. For testing the tool-call loop only; not for user-facing use.',
  parameters: {
    type: Type.OBJECT,
    properties: { message: { type: Type.STRING, description: 'The message to echo back.' } },
    required: ['message'],
  },
  async execute(input) {
    const msg = (input as { message?: unknown })?.message;
    if (typeof msg !== 'string') throw new Error('message is required');
    return { echoed: msg };
  },
};
