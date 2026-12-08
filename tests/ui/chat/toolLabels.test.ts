import { describe, it, expect, vi } from 'vitest';
import messages from '@/../messages/pl.json';

vi.mock('@/server/db/client', () => ({ db: {} }));
vi.mock('@/server/llm/gemini', () => ({}));
vi.mock('@/server/log', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));

// ToolUseChip falls back to a generic label/description for unmapped tools, which
// would silently hide a forgotten mapping forever — this guard fails the build instead.
describe('Chat.toolLabels completeness', () => {
  // Dynamically importing the whole tool catalog cold-compiles a large module
  // graph; under the full parallel suite that can exceed vitest's 5s default and
  // time out (the assertion itself is trivial). Give it room.
  it('has a Polish label for every registered tool', async () => {
    const { allTools } = await import('@/server/agent/tools');
    const labels = messages.Chat.toolLabels as Record<string, string>;
    const missing = allTools.map((tool) => tool.name).filter((name) => !labels[name]);
    expect(missing).toEqual([]);
  }, 30_000);

  it('has a Polish hover description for every registered tool', async () => {
    const { allTools } = await import('@/server/agent/tools');
    const descriptions = messages.Chat.toolDescriptions as Record<string, string>;
    const missing = allTools.map((tool) => tool.name).filter((name) => !descriptions[name]);
    expect(missing).toEqual([]);
  }, 30_000);
});
