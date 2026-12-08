// Validates the committed YAML config files against the zod schema, plus a
// secrets/cutover sanity pass. Run via `pnpm config:validate`. Exits 1 on any
// schema failure so it can gate CI/pre-deploy.
import { resolve } from 'node:path';
import { loadConfig, validateRequiredSecrets, type AppConfig } from '../src/server/config';

const FILES = ['config/app.dev.yaml', 'config/app.example.yaml', 'config/app.e2e.yaml', 'config/app.eval.yaml'];

let hadError = false;

const loaded: Record<string, AppConfig> = {};
for (const rel of FILES) {
  const path = resolve(process.cwd(), rel);
  try {
    loaded[rel] = loadConfig(path);
    console.log(`OK ${rel}`);
  } catch (e) {
    hadError = true;
    console.error(`FAIL ${rel}\n${(e as Error).message}`);
  }
}

// Template reminder: the prod template may carry null legal.* / push.* placeholders
// that must be filled in your own prod config. Warn (not fatal) so it stays visible.
const prod = loaded['config/app.example.yaml'];
if (prod) {
  const nulls: string[] = [];
  for (const k of ['controllerName', 'controllerContact', 'controllerLocation'] as const) {
    if (prod.legal[k] === null) nulls.push(`legal.${k}`);
  }
  for (const k of ['vapidPublicKey', 'vapidSubject'] as const) {
    if (prod.push[k] === null) nulls.push(`push.${k}`);
  }
  if (nulls.length > 0) {
    console.warn(`WARNING app.example.yaml has FILL-AT-CUTOVER null fields: ${nulls.join(', ')}`);
  }
}

// Secrets are only present inside the deploy env, so their absence here is a
// warning, not a failure. Only checked for the file named by CONFIG_FILE.
const configFile = process.env.CONFIG_FILE?.trim();
if (configFile) {
  const cfg = loaded[configFile] ?? (() => {
    try { return loadConfig(resolve(process.cwd(), configFile)); } catch { return null; }
  })();
  if (cfg) {
    const missing = validateRequiredSecrets(cfg);
    if (missing.length > 0) {
      console.warn(`WARNING CONFIG_FILE=${configFile} missing secrets: ${missing.join(', ')}`);
    }
  }
}

if (hadError) process.exit(1);
console.log('All config files valid.');
