import { describe, it, expect, vi, beforeEach } from 'vitest';

const warn = vi.fn();
vi.mock('@/server/log', () => ({
  log: { warn: (...args: unknown[]) => warn(...args) },
}));

import { parseToolArgs } from '@/server/llm/tool-args';

beforeEach(() => warn.mockReset());

describe('parseToolArgs', () => {
  it('parses valid JSON object arguments', () => {
    expect(parseToolArgs('{"a":1}', 'echo', 'm')).toEqual({ args: { a: 1 }, malformed: false });
    expect(warn).not.toHaveBeenCalled();
  });

  it('treats an empty string as argless (warns, not malformed)', () => {
    expect(parseToolArgs('', 'echo', 'm')).toEqual({ args: {}, malformed: false });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toEqual({ model: 'm', tool: 'echo' });
  });

  it('flags unparseable arguments as malformed and logs only the length', () => {
    expect(parseToolArgs('{"a":', 'echo', 'm')).toEqual({ args: {}, malformed: true });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toEqual({ model: 'm', tool: 'echo', rawLength: 5 });
  });

  it('collapses a non-object JSON payload (e.g. a string) to {}', () => {
    expect(parseToolArgs('"hi"', 'echo', 'm')).toEqual({ args: {}, malformed: false });
  });
});
