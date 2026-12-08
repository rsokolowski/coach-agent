import { echoTool } from './echo';
import { updateUserProfileTool, updateGoalProfileTool } from './profile';
import { createGoalTool, reviseGoalTool } from './goal';
import { completeGoalTool } from './complete-goal';
import { readPastGoalTool } from './read-past-goal';
import { appendNoteTool } from './workbook';
import {
  setPlanDayTool,
  deletePlanItemTool,
  queryPlanItemsTool,
} from './plan';
import {
  chartDefineTool,
  chartDeleteTool,
  getChartDataTool,
} from './charts';
import { kbReadTool, kbWriteTool, kbDeleteTool } from './kb';
import { fetchExerciseVideosTool } from './exercises';
import { askAboutPhotoTool } from './photos';
import { analyzeClipTool } from './clips';
import { webSearchTool } from './web-search';
import { webFetchTool } from './web-fetch';
import { researchTool } from './research';
import { proactiveChatMessageTool } from './proactive-chat';
import { updatePastSessionTool } from './update-past-session';
import { writeDaySummaryTool } from './day-summary';
import { sendUserMessageTool } from './send-message';
import type { NeutralTool } from '@/server/llm/provider';
import type { ToolDef } from '@/server/agent/types';
import type { TurnGating } from '@/server/agent/gating';

export const allTools: ToolDef[] = [
  // Profile / goal
  updateUserProfileTool,
  updateGoalProfileTool,
  createGoalTool,
  reviseGoalTool,
  completeGoalTool,
  readPastGoalTool,
  // Workbook
  appendNoteTool,
  // Plan
  setPlanDayTool,
  queryPlanItemsTool,
  deletePlanItemTool,
  updatePastSessionTool,
  // Day summaries
  writeDaySummaryTool,
  // Charts
  chartDefineTool,
  chartDeleteTool,
  getChartDataTool,
  // KB
  kbReadTool,
  kbWriteTool,
  kbDeleteTool,
  // Exercises
  fetchExerciseVideosTool,
  // Photos
  askAboutPhotoTool,
  // Clips
  analyzeClipTool,
  // Research + proactive (P3)
  webSearchTool,
  webFetchTool,
  researchTool,
  proactiveChatMessageTool,
  // Terminal reply tool (explicit final message)
  sendUserMessageTool,
  // Test-only — registered so LLM_MOCK and the loop tests can execute it, but excluded
  // from neutralTools() below so the trainer never sees it (the prompt never advertised it).
  echoTool,
];

export const toolByName: Map<string, ToolDef> = new Map(allTools.map((t) => [t.name, t]));

// The advertised catalog is state-conditional (gating is deliberately a required param so
// no caller can silently skip it). Excluded tools remain in allTools/toolByName, so a call
// to a hidden tool still executes and gets the tool's own server-side refusal/guidance.
export function neutralTools(gating: TurnGating): NeutralTool[] {
  // Always exclude the test-only echo tool: it stays in allTools/toolByName so the
  // LLM_MOCK path and loop tests can execute it, but the trainer never sees it.
  const excluded = new Set(['echo']);
  if (!gating.includeCreateGoal) excluded.add('create_goal');
  if (!gating.includeReviseGoal) excluded.add('revise_goal');
  if (!gating.includeCompleteGoal) excluded.add('complete_goal');
  return allTools
    .filter((t) => !excluded.has(t.name))
    .map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
}
