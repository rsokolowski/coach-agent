import { GoogleGenAI, type GenerateContentParameters } from '@google/genai';
import { log } from '@/server/log';
import { getConfig } from '@/server/config';

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) log.warn('GEMINI_API_KEY not set; LLM calls will fail');

export const genai = new GoogleGenAI({ apiKey: apiKey ?? '' });

// Wraps genai.models.generateContentStream so we can swap in a canned mock for e2e/offline.
// Activated via the config mock flag (llm.mock.enabled).
export async function generateAgentStream(params: GenerateContentParameters) {
  if (getConfig().llm.mock.enabled) {
    const { mockStream } = await import('./gemini-mock');
    return mockStream(params);
  }
  return genai.models.generateContentStream(params);
}

// The gemini "eyes" model ids, resolved from the config lanes at CALL time (getConfig is
// cached). eyes = photo describer, clips = clip watch/analyze, research = exercise-research
// one-shots (and the generic single-shot web-search/web-fetch/notification-copy calls).
function laneModelId(lane: 'eyes' | 'clips' | 'research'): string {
  const cfg = getConfig();
  const model = cfg.llm.models[cfg.llm.lanes[lane].model];
  if (!model) {
    throw new Error(`llm.lanes.${lane} references unknown model "${cfg.llm.lanes[lane].model}"`);
  }
  return model.id;
}

export function eyesModelId(): string {
  return laneModelId('eyes');
}

export function clipsModelId(): string {
  return laneModelId('clips');
}

export function researchModelId(): string {
  return laneModelId('research');
}

// The Gemini "pro" tier for the research tool's deeper one-shots: the catalog id of the
// `gemini-pro` model entry when present, otherwise the research lane's model.
export function researchProModelId(): string {
  const pro = getConfig().llm.models['gemini-pro'];
  return pro ? pro.id : researchModelId();
}
