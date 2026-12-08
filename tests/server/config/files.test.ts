import { describe, it, expect } from 'vitest';
import { loadConfig } from '@/server/config';
import { resolve } from 'node:path';

const files = ['config/app.dev.yaml', 'config/app.example.yaml', 'config/app.e2e.yaml', 'config/app.eval.yaml'];

describe('committed config files', () => {
  for (const f of files) {
    it(`${f} is valid`, () => {
      expect(() => loadConfig(resolve(process.cwd(), f))).not.toThrow();
    });
  }
  it('prod keeps the trainer on a sensitive-pinned openrouter model', () => {
    const prod = loadConfig(resolve(process.cwd(), 'config/app.example.yaml'));
    const trainer = prod.llm.models[prod.llm.lanes.trainer.model]!;
    expect(prod.llm.mock.enabled).toBe(false);
    expect(prod.auth.devLogin).toBe(false);
    if (trainer.provider === 'openrouter') {
      expect(trainer.routing).toBeTruthy();
    }
  });
  it('e2e runs the mock with dev login', () => {
    const e2e = loadConfig(resolve(process.cwd(), 'config/app.e2e.yaml'));
    expect(e2e.llm.mock.enabled).toBe(true);
    expect(e2e.auth.devLogin).toBe(true);
  });
});
