// Canned, provider-neutral responses for e2e tests and offline dev. Selected by
// the provider registry when LLM_MOCK=true. Ports the trainer keyword logic from
// gemini-mock.ts (its pickChunks is the reference), but operates on the neutral
// LlmMessage[] and emits neutral LlmStreamEvents.
//
// Recognised user-message patterns (case-insensitive substring match against the
// last user text) mirror gemini-mock:
//   "echo"             → echo tool call
//   "profil"           → update_user_profile tool call
//   "cel"/"goal"       → create_goal tool call
//   "notatnik"         → append_note tool call
//   "przepisz część a" → workbook compaction job: text-only rewritten part A (NO tool calls)
//   "kb"               → kb_write tool call
//   "zbadaj"           → research tool call
//   "pobierz strone"   → web_fetch tool call
//   "szukaj w sieci"/"web_search" → web_search tool call
//   "wrócił do aplikacji" → comeback opener: send_user_message greeting + form param
//   "nie trenowałem"   → comeback reconcile: update_past_session + write_day_summary
//                        + add_plan_item, keyed off the [UNCLOSED_DAYS] block
//   "zamykasz dzień <YYYY-MM-DD>" → close_day job: append_note + write_day_summary
//                        + add_plan_item + proactive_chat_message (NO send_user_message)
//   "porownaj zdjecia" → ask_about_photo tool call (recall round-trip)
//   "[nagranie od użytkownika" (clip overview marker) → analyze_clip tool call, then on the
//                        tool-result turn a send_user_message with a [..](#frame:<photo_id>)
//                        link to the REAL runtime frame id (read off the analyze_clip result)
//   describer ingest ("ZADANIE: OPIS ZDJĘCIA") / question ("ZADANIE: ODPOWIEDŹ NA
//                        PYTANIE O ZDJĘCIU") sentinels → canned JSON / Polish raw text
//                        (sub-agent turns, NOT chat — stay as plain text, not send)
//   "opis na podstawie fotografii" → trainer photo-description ack (send_user_message)
//   "grunt"            → grounded send_user_message reply + a citation event
//   "form" (request)   → send_user_message carrying a structured `form` param
//   "form answers"     → ordinary acknowledgement send_user_message (NO form)
//   "thinking"         → a thinking delta + a send_user_message reply
//   any tool result present → terminal send_user_message reply (stops the agent loop)
//   otherwise          → a single send_user_message acknowledgement echoing the input
//
// Chat replies travel as a terminal `send_user_message` tool call (Task: explicit
// send). Work-tool branches and the job flows keep their existing tool calls — the
// model then sends on a later turn (the tool-result terminal). Every branch also
// emits a `usage` event before the terminal `turn` so the LLM_MOCK path keeps
// writing llm_calls rows.

import { todayLocalIso } from '@/lib/format';
import { tryGetConfig } from '@/server/config';
import type {
  LlmAssistantMessage,
  LlmMessage,
  LlmProvider,
  LlmStreamEvent,
  LlmToolCall,
  ThinkingLevel,
  NeutralTool,
} from '@/server/llm/provider';

// A planned response: text chunks to stream (optionally prefixed by a thinking
// delta), optional grounding citations, and the terminal assistant turn's tool
// calls. The full assistant text is the join of textChunks.
type Plan = {
  thinking?: string;
  textChunks: string[];
  citations: { uri: string; title?: string }[];
  toolCalls: LlmToolCall[];
};

const text = (chunks: string[]): Plan => ({ textChunks: chunks, citations: [], toolCalls: [] });
const tools = (toolCalls: LlmToolCall[]): Plan => ({ textChunks: [], citations: [], toolCalls });

// A chat reply now travels as a send_user_message tool call (terminal in chat). `text(...)`
// is reserved for non-chat raw-text turns (describer sub-agents) and job-context replies.
let sendId = 0;
const send = (text: string, form?: unknown): Plan =>
  tools([{ id: `fc_send_${sendId++}`, name: 'send_user_message', args: form ? { text, has_form: true, form } : { text, has_form: false } }]);

// Text of the most recent role:'user' message, joining its text parts. Tool
// results are role:'tool' messages, never role:'user', so no skipping needed.
function lastUserText(messages: LlmMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user') return m.parts.map((p) => p.text).join('\n');
  }
  return '';
}

// All text across every user message — the reconcile branch reads the
// [UNCLOSED_DAYS] preamble that may live in an earlier user turn.
function allUserText(messages: LlmMessage[]): string {
  return messages
    .filter((m): m is Extract<LlmMessage, { role: 'user' }> => m.role === 'user')
    .map((m) => m.parts.map((p) => p.text).join('\n'))
    .join('\n');
}

function hasToolResult(messages: LlmMessage[]): boolean {
  return messages.some((m) => m.role === 'tool');
}

// Find the most recent analyze_clip tool result and return its first highlight photo_id.
// This is the ONE mock branch that reads a tool result: the clip's frame photo ids are
// minted at runtime by clips/analyze.ts (ffmpeg + insertSentPhotoRow), so the trainer
// reply can only reference a REAL #frame id by pulling it off the analyze_clip result
// (a role:'tool' message). Returns null when no clip analysis is in scope (substitution
// then falls back to the FRAME_ID sentinel).
function firstClipFramePhotoId(messages: LlmMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'tool' && m.name === 'analyze_clip') {
      const r = m.result as { highlights?: { photo_id?: string | null }[] } | undefined;
      return r?.highlights?.find((h) => h.photo_id)?.photo_id ?? null;
    }
  }
  return null;
}

function pickPlan(
  lastText: string,
  toolResultPresent: boolean,
  fullUserText: string,
  clipFramePhotoId: string | null,
): Plan {
  const lower = lastText.toLowerCase();
  // In the neutral model the last user text already excludes tool results
  // (those are role:'tool'), so lastText IS the current turn's text. The
  // gemini-mock distinction between turn-scoped and history-scoped text
  // collapses to: keyword match on lastText, reconcile reads fullUserText.

  // Workbook compaction (background job): the part-A rewrite prompt. Text-only, no tools.
  // Placed FIRST so it can't be swallowed by a later keyword branch — the prompt opens with
  // a [USER_PROFILE] block (contains "profil") and may carry photo-derived notes (contain
  // "opis na podstawie fotografii"), both of which match earlier branches.
  if (lower.includes('przepisz część a')) {
    return text(['## Aktualny stan\nMock skompaktowany notatnik.']);
  }

  // Photo describer (ingest): sentinel-keyed; precedes keyword branches.
  if (lower.includes('zadanie: opis zdjęcia')) {
    const desc = {
      kind: 'form',
      indexNote: '[MOCK] forma podciągania',
      description: '[MOCK] Zwis na drążku, łokcie lekko zgięte, plecy proste.',
    };
    return text([JSON.stringify(desc)]);
  }

  // Photo describer (ask_about_photo question mode): plain Polish answer.
  if (lower.includes('zadanie: odpowiedź na pytanie o zdjęciu')) {
    return text(['[MOCK] Na zdjęciu łokcie są lekko zgięte, plecy proste.']);
  }

  // Trainer turn carrying a photo DESCRIPTION (text, not pixels) → acknowledge.
  if (lower.includes('opis na podstawie fotografii') && !toolResultPresent) {
    return send('[MOCK] Widzę zdjęcie. Wygląda dobrze!');
  }

  // Photo recall: emit an ask_about_photo call (fixed fake id).
  if ((lower.includes('porownaj zdjecia') || lower.includes('porównaj zdjęcia')) && !toolResultPresent) {
    return tools([
      {
        id: 'fc_mock_ask_photo',
        name: 'ask_about_photo',
        args: {
          photo_ids: ['00000000-0000-4000-8000-000000000000'],
          question: '[MOCK] Co widać na zdjęciu?',
        },
      },
    ]);
  }

  // Clip analysis: when the clip overview marker is present and no tool has run yet, drive
  // analyze_clip; the reply with the #frame link is emitted on the tool-result turn below.
  // Guard like the close_day branches so this never fires on the close prompt (the marker
  // text mentions "cel", which must NOT collide with the close_day path). Precedes echo so
  // the marker takes precedence over later keyword branches (it also contains "cel").
  if (lower.includes('[nagranie od użytkownika') && !lower.includes('zamykasz dzień') && !toolResultPresent) {
    const clipId =
      /\[nagranie od użytkownika — id ([0-9a-f-]+)/i.exec(lastText)?.[1] ??
      '00000000-0000-4000-8000-000000000001';
    return tools([
      {
        id: 'fc_mock_analyze_clip',
        name: 'analyze_clip',
        args: { clip_id: clipId, focus: '[MOCK] cel: OAC, staż: 1 rok, na co zwrócić uwagę: łokcie' },
      },
    ]);
  }

  // Echo: emit the call until a tool result comes back.
  if (lower.includes('echo') && !toolResultPresent) {
    return tools([{ id: 'fc_mock_1', name: 'echo', args: { message: 'mock-echo' } }]);
  }

  // Profile onboarding. Guard against the close-day prompt (which mentions "profil"
  // via the dossier step) — mirrors the comeback / nie-trenowałem branches so the
  // close_day prompt falls through to its dedicated branch below.
  if (lower.includes('profil') && !lower.includes('zamykasz dzień') && !toolResultPresent) {
    return tools([
      {
        id: 'fc_mock_profile',
        name: 'update_user_profile',
        args: {
          basics: { age: 32, sex: 'male', weight_kg: 75, height_cm: 178 },
          notes: '## Sprzęt\n\nDrążek w domu.',
        },
      },
    ]);
  }

  // Goal creation. Guard against the close-day prompt (which mentions "cel" via the
  // goal-completion/outcome steps) — mirrors the comeback / nie-trenowałem branches.
  if ((lower.includes('cel') || lower.includes('goal')) && !lower.includes('zamykasz dzień') && !toolResultPresent) {
    return tools([
      {
        id: 'fc_mock_goal',
        name: 'create_goal',
        args: { name: 'Test cel (mock)', statement: 'Test mockowego celu', target_date: '2027-01-01' },
      },
    ]);
  }

  // Comeback opener: greet + emit a quick-answer form. No reconcile yet.
  if (lower.includes('wrócił do aplikacji') && !lower.includes('zamykasz dzień') && !toolResultPresent) {
    const form = {
      questions: [
        {
          type: 'single_select',
          key: 'co_sie_dzialo',
          question: 'Co się działo w te dni?',
          options: [
            { value: 'nie_trenowalem', label: 'Nie trenowałem przez te dni' },
            { value: 'opowiem', label: 'Opowiem szczegóły' },
          ],
        },
      ],
    };
    return send('[MOCK] Hej! Widzę, że mamy kilka niezamkniętych dni. Co się działo?', form);
  }

  // Reconcile follow-up: mark the unclosed day skipped + summarize + plan today.
  // Extract id/date from the [UNCLOSED_DAYS] block, bounded to that section.
  if ((lower.includes('nie trenowałem') || lower.includes('nie_trenowalem')) && !lower.includes('zamykasz dzień') && !toolResultPresent) {
    const after = fullUserText.split('[UNCLOSED_DAYS]')[1] ?? '';
    const block = after.split(/\n\[[A-Z]/)[0] ?? after;
    const id = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(block)?.[1];
    const date = /\[(\d{4}-\d{2}-\d{2}) /.exec(block)?.[1];
    if (id && date) {
      return tools([
        { id: 'fc_rec_skip', name: 'update_past_session', args: { id, status: 'skipped' } },
        {
          id: 'fc_rec_sum',
          name: 'write_day_summary',
          args: { date, content: '[MOCK] Dzień pominięty — wracamy do gry bez wyrzutów.' },
        },
        {
          id: 'fc_rec_plan',
          name: 'set_plan_day',
          args: {
            target: todayLocalIso(),
            type: 'work',
            planned: {
              title: '[MOCK] Powrót: lekki trening',
              blocks: [
                {
                  name: 'Główna',
                  exercises: [
                    {
                      exercise_name: 'podciąganie',
                      target: { sets: 3, reps: 5, rest_sec: 120, notes: '[MOCK] Lekko, bez forsowania.' },
                    },
                  ],
                },
              ],
              estimated_duration_min: 20,
              warmup: { duration_min: 5, notes: '[MOCK] Krążenia ramion.' },
            },
          },
        },
      ]);
    }
  }

  // close_day job: append_note + write_day_summary + add_plan_item + proactive.
  // Precedes notatnik/kb because the close-day prompt mentions those words.
  if (lower.includes('zamykasz dzień') && !toolResultPresent) {
    const closeDate = /zamykasz dzień (\d{4}-\d{2}-\d{2})/.exec(lower)?.[1] ?? '2999-01-01';
    return tools([
      {
        id: 'fc_mock_close_wb',
        name: 'append_note',
        args: { note: '## ' + closeDate + ' (mock)\nMock podsumowanie dnia.' },
      },
      {
        id: 'fc_mock_close_summary',
        name: 'write_day_summary',
        args: { date: closeDate, content: '[MOCK] Podsumowanie dnia: solidna robota.' },
      },
      {
        id: 'fc_mock_close_plan',
        name: 'set_plan_day',
        args: {
          target: '2999-01-01',
          type: 'work',
          planned: {
            title: '[MOCK] Jutro: Pull A',
            blocks: [
              {
                name: 'Główna',
                exercises: [
                  {
                    exercise_name: 'podciąganie',
                    target: { sets: 3, reps: 5, rest_sec: 120, notes: '[MOCK] Kontrolowane opuszczanie.' },
                  },
                ],
              },
            ],
            estimated_duration_min: 30,
            warmup: { duration_min: 5, notes: '[MOCK] Krążenia ramion.' },
            cooldown: { duration_min: 5, notes: '[MOCK] Wiszenie bierne.' },
          },
          coach_notes: '[MOCK] zaplanowane przez mock.',
        },
      },
      {
        id: 'fc_mock_close_proactive',
        name: 'proactive_chat_message',
        args: { content: '[MOCK] Dzień zamknięty. Jutro lekki Pull A. 💪' },
      },
    ]);
  }

  // Workbook write.
  if (lower.includes('notatnik') && !toolResultPresent) {
    return tools([
      {
        id: 'fc_mock_wb',
        name: 'append_note',
        args: { note: 'Mock notatka.' },
      },
    ]);
  }

  // KB write.
  if (lower.includes('kb') && !toolResultPresent) {
    return tools([
      {
        id: 'fc_mock_kb',
        name: 'kb_write',
        args: {
          path: 'mocks/sample.md',
          description: 'Sample KB file written by mock for e2e.',
          content: '# Sample\n\nMocked content.',
        },
      },
    ]);
  }

  // Research.
  if (lower.includes('zbadaj') && !toolResultPresent) {
    return tools([
      { id: 'fc_mock_research', name: 'research', args: { question: 'mock research question?' } },
    ]);
  }

  // web_fetch.
  if (lower.includes('pobierz strone') && !toolResultPresent) {
    return tools([
      {
        id: 'fc_mock_fetch',
        name: 'web_fetch',
        args: { url: 'https://example.com/mock', prompt: 'extract the recipe' },
      },
    ]);
  }

  // web_search.
  if ((lower.includes('szukaj w sieci') || lower.includes('web_search')) && !toolResultPresent) {
    return tools([
      { id: 'mock-websearch', name: 'web_search', args: { query: 'mock query' } },
    ]);
  }

  // Grounded reply: a send_user_message reply + a citation event. Route the reply
  // through send() so the args carry the required has_form field.
  if (lower.includes('grunt') && !toolResultPresent) {
    return {
      ...send('[MOCK] Zgodnie ze źródłami progresja eccentryczna działa.'),
      citations: [{ uri: 'https://example.com/oac-study', title: 'OAC Study (mock)' }],
    };
  }

  if (toolResultPresent) {
    // Clip terminal: embed a #frame link to the REAL runtime photo id (read off the
    // analyze_clip tool result, threaded in as clipFramePhotoId). Fall back to the
    // FRAME_ID sentinel when none is in scope so the unit path stays stable.
    if (fullUserText.toLowerCase().includes('[nagranie od użytkownika')) {
      const fid = clipFramePhotoId ?? 'FRAME_ID';
      return send(
        `[MOCK] Przeanalizowałem nagranie. Zobacz kluczową klatkę: [łokcie na bok](#frame:${fid}). Popraw ścieżkę łokci.`,
      );
    }
    return send('[MOCK] Narzędzie wykonane. To jest finalna odpowiedź.');
  }

  // A form REQUEST emits a form; a form ANSWER ("Form answers:\n...") must not.
  if (lower.includes('form') && !lower.includes('form answers')) {
    return send('Mam dla Ciebie krótkie pytanie:', {
      questions: [
        {
          type: 'single_select',
          key: 'mood',
          question: 'Jak się dziś czujesz?',
          options: [
            { value: 'good', label: 'Dobrze' },
            { value: 'bad', label: 'Słabo' },
          ],
        },
      ],
    });
  }

  if (lower.includes('thinking')) {
    // Route the reply through send() so the args carry the required has_form field.
    return { ...send('[MOCK] Pomyślałem chwilę i odpowiadam.'), thinking: 'internal mock reasoning' };
  }

  // Default: a single send_user_message reply acknowledging the user message.
  const echo = lastText.slice(0, 80);
  return send(`[MOCK] Cześć. Otrzymałem wiadomość: "${echo}". To jest fałszywa odpowiedź dla testów.`);
}

export function mockProvider(modelId = 'mock'): LlmProvider {
  async function* streamTurn(req: {
    system: string;
    messages: LlmMessage[];
    tools: NeutralTool[];
    thinking: ThinkingLevel;
  }): AsyncIterable<LlmStreamEvent> {
    const plan = pickPlan(
      lastUserText(req.messages),
      hasToolResult(req.messages),
      allUserText(req.messages),
      firstClipFramePhotoId(req.messages),
    );
    const delayMs = tryGetConfig()?.llm.mock.delayMs ?? 20;

    if (plan.thinking !== undefined) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      yield { type: 'thinking', delta: plan.thinking };
    }

    let fullText = '';
    for (const chunk of plan.textChunks) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      fullText += chunk;
      yield { type: 'text', delta: chunk };
    }

    for (const c of plan.citations) {
      yield { type: 'citation', uri: c.uri, title: c.title };
    }

    // One tool_delta per planned tool call so the LLM_MOCK path exercises the liveness pipeline.
    for (const tc of plan.toolCalls) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      yield { type: 'tool_delta', name: tc.name };
    }

    // Emit usage so the LLM_MOCK path still writes an llm_calls row (the loop
    // records on the usage event). Fixed token counts; the cost table maps them
    // to a tiny estimate.
    yield { type: 'usage', inTokens: 30, outTokens: 20, cachedInTokens: 0 };

    const assistant: LlmAssistantMessage = {
      role: 'assistant',
      text: fullText,
      toolCalls: plan.toolCalls,
      providerState: undefined,
    };
    yield { type: 'turn', assistant };
  }

  return { name: 'mock', modelId, streamTurn };
}
