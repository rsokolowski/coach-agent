import { describe, it, expect } from 'vitest';
import { echoTool } from '@/server/agent/tools/echo';

describe('echoTool', () => {
  it('returns the message it received', async () => {
    const result = await echoTool.execute({ message: 'hello' }, { userId: 'u1', invocationContext: 'chat' });
    expect(result).toEqual({ echoed: 'hello' });
  });

  it('rejects when message is missing', async () => {
    await expect(echoTool.execute({}, { userId: 'u1', invocationContext: 'chat' })).rejects.toThrow('message is required');
  });
});
