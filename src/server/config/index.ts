import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { appConfigSchema, type AppConfig } from './schema';

export type { AppConfig, LaneName } from './schema';

let cached: AppConfig | null = null;
let testOverride: AppConfig | null = null;

export function configFilePath(): string {
  const raw = process.env.CONFIG_FILE?.trim();
  if (raw) return resolve(process.cwd(), raw);
  if (process.env.NODE_ENV === 'production') {
    throw new Error('CONFIG_FILE must be set in production (start from config/app.example.yaml)');
  }
  return resolve(process.cwd(), 'config/app.dev.yaml');
}

export function loadConfig(path: string = configFilePath()): AppConfig {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    throw new Error(`Cannot read config file ${path}: ${(e as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = parse(raw);
  } catch (e) {
    throw new Error(`Invalid YAML in config file ${path}: ${(e as Error).message}`);
  }
  const result = appConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Invalid config ${path}:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

export function getConfig(): AppConfig {
  if (testOverride) return testOverride;
  return (cached ??= loadConfig());
}

export function tryGetConfig(): AppConfig | null {
  try {
    return getConfig();
  } catch {
    return null;
  }
}

export function __setConfigForTests(cfg: AppConfig | null): void {
  testOverride = cfg;
  cached = null;
}

const PROVIDER_SECRET: Record<'gemini' | 'openrouter' | 'xai', string> = {
  gemini: 'GEMINI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  xai: 'XAI_API_KEY',
};

// GEMINI_API_KEY is always required (web-search grounding + vision run on Gemini
// regardless of the trainer provider) unless the mock is on.
export function validateRequiredSecrets(cfg: AppConfig): string[] {
  if (cfg.llm.mock.enabled) return [];
  const needed = new Set<string>(['GEMINI_API_KEY']);
  for (const lane of Object.values(cfg.llm.lanes)) {
    if (!lane) continue;
    const model = cfg.llm.models[lane.model];
    if (model) needed.add(PROVIDER_SECRET[model.provider]);
  }
  return [...needed].filter((name) => !process.env[name]?.trim());
}
