// Canned streaming responses for e2e tests and offline dev. Activated via LLM_MOCK=true.
// Returns shapes structurally compatible with @google/genai's stream chunks so the agent
// loop in loop.ts processes them without any code-path divergence.
//
// Recognised user-message patterns (case-insensitive substring match against the last
// content's first text part):
//   "echo"          → emits a functionCall to the echo tool with message="mock-echo"
//   "form"          → emits a text reply containing a valid ```form fenced block
//   "thinking"      → emits a thought part (should be skipped) + a visible text part
//   "porownaj zdjecia" → emits a functionCall to ask_about_photo (recall round-trip)
//   "wrócił do aplikacji" → comeback opener: greeting text + a quick-answer ```form block
//   "nie trenowałem" / "nie_trenowalem" → comeback reconcile: update_past_session (skipped)
//                      + write_day_summary + add_plan_item, keyed off the [UNCLOSED_DAYS] block
//   "zamykasz dzień <YYYY-MM-DD>" → close_day job: emits append_note + write_day_summary
//                      (for the extracted date) + add_plan_item + proactive_chat_message
//   "przepisz część a" → workbook compaction job: text-only rewritten part A (no functionCalls)
//   describer ingest request (contains "ZADANIE: OPIS ZDJĘCIA") → returns canned JSON
//                      {kind,indexNote,description}; ask_about_photo request (contains
//                      "ZADANIE: ODPOWIEDŹ NA PYTANIE") → canned Polish answer; trainer turn
//                      containing a photo description → "[MOCK] Widzę zdjęcie..."
//   describer nag ("ZADANIE: PRZYPOMNIENIE O RAPORCIE") → short Polish reminder line
//   clip watch ("ZADANIE: OBEJRZENIE NAGRANIA") → canned overview JSON (pass 1); clip
//                      analyze ("ZADANIE: ANALIZA TECHNIKI NAGRANIA") → full analysis JSON
//                      with highlights[] (NO photo_id — real ids minted by clips/analyze.ts)
//   otherwise       → emits a 3-chunk streamed Polish acknowledgement that echoes the input

import type { Content, GenerateContentParameters } from '@google/genai';
import { todayLocalIso } from '@/lib/format';
import { tryGetConfig } from '@/server/config';

type MockChunk = {
  candidates?: {
    content?: { parts?: Array<{
      text?: string;
      thought?: boolean;
      functionCall?: { id: string; name: string; args: Record<string, unknown> };
    }> };
    groundingMetadata?: { groundingChunks?: { web?: { uri: string; title?: string } }[] };
  }[];
  usageMetadata?: { promptTokenCount: number; candidatesTokenCount: number };
};

function pickChunks(lastText: string, hasToolResult: boolean, lastTurnText: string, fullText: string): MockChunk[] {
  const lower = lastText.toLowerCase();
  // Scope the photo branches to the CURRENT turn's text only. The trainer's photo
  // description ('opis na podstawie fotografii') is also injected into HISTORY for every
  // prior photo message (context.ts), so matching the whole request would let one early
  // photo permanently hijack every later keyword turn. The describer sentinels likewise
  // only ever appear in the describer's own single-message request. (fullText below is
  // still needed by the reconcile branch to read the [UNCLOSED_DAYS] preamble block.)
  const turnLower = lastTurnText.toLowerCase();

  // Workbook compaction (background job): the part-A rewrite prompt. Text-only, no functionCalls.
  // Placed FIRST so it can't be swallowed by a later keyword branch — the prompt opens with a
  // [USER_PROFILE] block (contains "profil") and may carry photo-derived notes (contain "opis na
  // podstawie fotografii"), both of which match earlier branches.
  if (lower.includes('przepisz część a')) {
    return [
      {
        candidates: [{ content: { parts: [{ text: '## Aktualny stan\nMock skompaktowany notatnik.' }] } }],
        usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 15 },
      },
    ];
  }

  // Clip watch (pass 1): the watch prompt carries WATCH_TASK = 'ZADANIE: OBEJRZENIE NAGRANIA'.
  // Returns the canned pass-1 overview (snake_case keys per clips/watch.ts OverviewSchema).
  // Precedes the photo branches so the clip sentinel takes precedence over any video/image part.
  if (turnLower.includes('zadanie: obejrzenie nagrania')) {
    const ov = {
      exercise: '[MOCK] pompki w staniu',
      analyzable: true,
      segment: { start: 0, end: 8 },
      angle: 'side',
      angle_note: '[MOCK] profil, nie widać dłoni',
      motion: 'dynamic',
      reps_estimate: 5,
      observations: ['[MOCK] łokcie', '[MOCK] biodra'],
    };
    return [
      {
        candidates: [{ content: { parts: [{ text: JSON.stringify(ov) }] } }],
        usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 20 },
      },
    ];
  }

  // Clip analyze (pass 2): ANALYZE_TASK = 'ZADANIE: ANALIZA TECHNIKI NAGRANIA'. Returns the
  // full {exercise,reps,confidence,analysis,highlights} JSON (highlights carry NO photo_id —
  // the real ids are minted by clips/analyze.ts's ffmpeg+insert path, not the model). A
  // narrower follow-up reuses this same branch. Precedes the photo branches.
  if (turnLower.includes('zadanie: analiza techniki nagrania')) {
    const res = {
      exercise: '[MOCK] pompki w staniu',
      reps: 5,
      confidence: 0.8,
      analysis: '[MOCK] Dobry zakres ruchu, łokcie uciekają na bok.',
      highlights: [
        { t: 1, label: '[MOCK] dobra pozycja', kind: 'good', description: '[MOCK] Stabilny tripod.' },
        { t: 4, label: '[MOCK] łokcie na bok', kind: 'fault', description: '[MOCK] Łokcie odchylają się.' },
      ],
    };
    return [
      {
        candidates: [{ content: { parts: [{ text: JSON.stringify(res) }] } }],
        usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 60 },
      },
    ];
  }

  // Photo describer (ingest): the describer prompt carries this sentinel. Must precede
  // any image/keyword branch because the describer request also carries an image part.
  if (turnLower.includes('zadanie: opis zdjęcia')) {
    const desc = {
      kind: 'form',
      indexNote: '[MOCK] forma podciągania',
      description: '[MOCK] Zwis na drążku, łokcie lekko zgięte, plecy proste.',
    };
    return [
      {
        candidates: [{ content: { parts: [{ text: JSON.stringify(desc) }] } }],
        usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 20 },
      },
    ];
  }

  // Photo describer (ask_about_photo question mode): returns a plain Polish answer.
  if (turnLower.includes('zadanie: odpowiedź na pytanie o zdjęciu')) {
    return [
      {
        candidates: [{ content: { parts: [{ text: '[MOCK] Na zdjęciu łokcie są lekko zgięte, plecy proste.' }] } }],
        usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 15 },
      },
    ];
  }

  // Missed-report nag copy (src/server/notifications/copy.ts) → a short Polish line.
  if (turnLower.includes('zadanie: przypomnienie o raporcie')) {
    return [
      {
        candidates: [
          {
            content: {
              parts: [
                { text: '[MOCK] Wczoraj był trening w planie — wskocz i dorzuć raport, zajmie chwilę.' },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 18 },
      },
    ];
  }

  // Trainer turn carrying a photo DESCRIPTION (text, not pixels) → acknowledge it,
  // preserving the e2e assertion that the coach "sees" the photo. Scoped to the current
  // turn so a described photo from an earlier turn doesn't shadow later keyword branches.
  if (turnLower.includes('opis na podstawie fotografii') && !hasToolResult) {
    return [
      {
        candidates: [{ content: { parts: [{ text: '[MOCK] Widzę zdjęcie. Wygląda dobrze!' }] } }],
        usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10 },
      },
    ];
  }

  // Photo recall: emit an ask_about_photo call (fixed fake id — the tool tolerates missing
  // photos, so e2e exercises the chip + round-trip without knowing real ids).
  if ((lower.includes('porownaj zdjecia') || lower.includes('porównaj zdjęcia')) && !hasToolResult) {
    return [
      {
        candidates: [{
          content: {
            parts: [{
              functionCall: {
                id: 'fc_mock_ask_photo',
                name: 'ask_about_photo',
                args: { photo_ids: ['00000000-0000-4000-8000-000000000000'], question: '[MOCK] Co widać na zdjęciu?' },
              },
            }],
          },
        }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8 },
      },
    ];
  }

  // The user asked for an echo AND we haven't run the tool yet — emit the call.
  // If we already ran it (next iteration of the agent loop), emit a final text instead
  // so the agent stops looping.
  if (lower.includes('echo') && !hasToolResult) {
    return [
      {
        candidates: [{
          content: {
            parts: [{ functionCall: { id: 'fc_mock_1', name: 'echo', args: { message: 'mock-echo' } } }],
          },
        }],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5 },
      },
    ];
  }

  // Profile-onboarding: emit update_user_profile with sensible mock values, then a final reply.
  // Guard against the close-day prompt (which mentions "profil") — mirrors the comeback /
  // nie-trenowałem branches so the close_day prompt reaches its dedicated branch below.
  if (lower.includes('profil') && !lower.includes('zamykasz dzień') && !hasToolResult) {
    return [
      {
        candidates: [{
          content: {
            parts: [{
              functionCall: {
                id: 'fc_mock_profile',
                name: 'update_user_profile',
                args: { basics: { age: 32, sex: 'male', weight_kg: 75, height_cm: 178 }, notes: '## Sprzęt\n\nDrążek w domu.' },
              },
            }],
          },
        }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8 },
      },
    ];
  }

  // Goal creation. Guard against the close-day prompt (which mentions "cel" via the
  // goal-completion/outcome wording) — mirrors the comeback / nie-trenowałem branches.
  if ((lower.includes('cel') || lower.includes('goal')) && !lower.includes('zamykasz dzień') && !hasToolResult) {
    return [
      {
        candidates: [{
          content: {
            parts: [{
              functionCall: {
                id: 'fc_mock_goal',
                name: 'create_goal',
                args: {
                  name: 'Test cel (mock)',
                  statement: 'Test mockowego celu',
                  target_date: '2027-01-01',
                },
              },
            }],
          },
        }],
        usageMetadata: { promptTokenCount: 22, candidatesTokenCount: 9 },
      },
    ];
  }

  // Comeback opener: the synthetic opener prompt says the user "wrócił do aplikacji".
  // Greet + emit a quick-answer form. No reconcile yet (the opener IS the assistant turn).
  // Keyed on the unique opener phrase (NOT "niezamknięte dni", which appears in the
  // always-present [UNCLOSED_DAYS] context block and would mis-fire on normal turns).
  if (lower.includes('wrócił do aplikacji') && !lower.includes('zamykasz dzień') && !hasToolResult) {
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
    return [
      {
        candidates: [{
          content: {
            parts: [
              { text: '[MOCK] Hej! Widzę, że mamy kilka niezamkniętych dni. Co się działo?' },
              { text: '\n```form\n' + JSON.stringify(form) + '\n```' },
            ],
          },
        }],
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20 },
      },
    ];
  }

  // Reconcile follow-up: the user answered "nie trenowałem" (free-typed) or submitted
  // the opener form, whose serialized answer carries the option VALUE 'nie_trenowalem'
  // (formAnswers.serializeAnswersText emits the machine value, not the label). Mark the
  // unclosed day skipped + write its summary (clears the banner) + plan today. Extract
  // the id/date from the [UNCLOSED_DAYS] block, bounding the slice to that section so we
  // don't grab a uuid/timestamp from a later block ([PHOTOS_INDEX], chat history, ...).
  if ((lower.includes('nie trenowałem') || lower.includes('nie_trenowalem')) && !lower.includes('zamykasz dzień') && !hasToolResult) {
    const after = fullText.split('[UNCLOSED_DAYS]')[1] ?? '';
    // Stop at the next top-level [SECTION] header (uppercase/underscore name) so we don't
    // grab a uuid/timestamp from [PHOTOS_INDEX] etc. Date sub-headers like [2026-06-08 Pon]
    // start with a digit, so this split keeps them inside the block.
    const block = after.split(/\n\[[A-Z]/)[0] ?? after;
    const id = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(block)?.[1];
    const date = /\[(\d{4}-\d{2}-\d{2}) /.exec(block)?.[1];
    if (id && date) {
      return [
        {
          candidates: [{
            content: {
              parts: [
                { functionCall: { id: 'fc_rec_skip', name: 'update_past_session', args: { id, status: 'skipped' } } },
                { functionCall: { id: 'fc_rec_sum', name: 'write_day_summary', args: { date, content: '[MOCK] Dzień pominięty — wracamy do gry bez wyrzutów.' } } },
                { functionCall: { id: 'fc_rec_plan', name: 'set_plan_day', args: { target: todayLocalIso(), type: 'work', planned: { title: '[MOCK] Powrót: lekki trening', blocks: [{ name: 'Główna', exercises: [{ exercise_name: 'podciąganie', target: { sets: 3, reps: 5, rest_sec: 120, notes: '[MOCK] Lekko, bez forsowania.' } }] }], estimated_duration_min: 20, warmup: { duration_min: 5, notes: '[MOCK] Krążenia ramion.' } } } } },
              ],
            },
          }],
          usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 30 },
        },
      ];
    }
  }

  // close_day mock: when the system-generated close-day prompt arrives (contains "zamykasz dzień"),
  // emit append_note + write_day_summary + add_plan_item (tomorrow) + proactive_chat_message.
  // Must take precedence over `notatnik` / `kb` because the close-day prompt mentions those words.
  if (lower.includes('zamykasz dzień') && !hasToolResult) {
    const closeDate = /zamykasz dzień (\d{4}-\d{2}-\d{2})/.exec(lower)?.[1] ?? '2999-01-01';
    return [
      {
        candidates: [{
          content: {
            parts: [
              { functionCall: { id: 'fc_mock_close_wb', name: 'append_note', args: { note: '## ' + closeDate + ' (mock)\nMock podsumowanie dnia.' } } },
              { functionCall: { id: 'fc_mock_close_summary', name: 'write_day_summary', args: { date: closeDate, content: '[MOCK] Podsumowanie dnia: solidna robota.' } } },
              { functionCall: { id: 'fc_mock_close_plan', name: 'set_plan_day', args: { target: '2999-01-01', type: 'work', planned: { title: '[MOCK] Jutro: Pull A', blocks: [{ name: 'Główna', exercises: [{ exercise_name: 'podciąganie', target: { sets: 3, reps: 5, rest_sec: 120, notes: '[MOCK] Kontrolowane opuszczanie.' } }] }], estimated_duration_min: 30, warmup: { duration_min: 5, notes: '[MOCK] Krążenia ramion.' }, cooldown: { duration_min: 5, notes: '[MOCK] Wiszenie bierne.' } }, coach_notes: '[MOCK] zaplanowane przez mock.' } } },
              { functionCall: { id: 'fc_mock_close_proactive', name: 'proactive_chat_message', args: { content: '[MOCK] Dzień zamknięty. Jutro lekki Pull A. 💪' } } },
            ],
          },
        }],
        usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 30 },
      },
    ];
  }

  // Workbook write
  if (lower.includes('notatnik') && !hasToolResult) {
    return [
      {
        candidates: [{
          content: {
            parts: [{
              functionCall: {
                id: 'fc_mock_wb',
                name: 'append_note',
                args: { note: 'Mock notatka.' },
              },
            }],
          },
        }],
        usageMetadata: { promptTokenCount: 18, candidatesTokenCount: 9 },
      },
    ];
  }

  // KB write
  if (lower.includes('kb') && !hasToolResult) {
    return [
      {
        candidates: [{
          content: {
            parts: [{
              functionCall: {
                id: 'fc_mock_kb',
                name: 'kb_write',
                args: {
                  path: 'mocks/sample.md',
                  description: 'Sample KB file written by mock for e2e.',
                  content: '# Sample\n\nMocked content.',
                },
              },
            }],
          },
        }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10 },
      },
    ];
  }

  // research mock keyword: emit a research tool call.
  if (lower.includes('zbadaj') && !hasToolResult) {
    return [
      {
        candidates: [{
          content: {
            parts: [{
              functionCall: {
                id: 'fc_mock_research',
                name: 'research',
                args: { question: 'mock research question?' },
              },
            }],
          },
        }],
        usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 12 },
      },
    ];
  }

  // web_fetch mock keyword: emit a web_fetch tool call.
  if (lower.includes('pobierz strone') && !hasToolResult) {
    return [
      {
        candidates: [{
          content: {
            parts: [{
              functionCall: {
                id: 'fc_mock_fetch',
                name: 'web_fetch',
                args: { url: 'https://example.com/mock', prompt: 'extract the recipe' },
              },
            }],
          },
        }],
        usageMetadata: { promptTokenCount: 18, candidatesTokenCount: 10 },
      },
    ];
  }

  // Grounded reply mock keyword ("grunt"): emit text + groundingMetadata.
  if (lower.includes('grunt') && !hasToolResult) {
    return [
      {
        candidates: [{
          content: {
            parts: [{ text: '[MOCK] Zgodnie ze źródłami progresja eccentryczna działa.' }],
          },
          groundingMetadata: {
            groundingChunks: [
              { web: { uri: 'https://example.com/oac-study', title: 'OAC Study (mock)' } },
            ],
          },
        }],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8 },
      },
    ];
  }

  if (hasToolResult) {
    return [
      {
        candidates: [{ content: { parts: [{ text: '[MOCK] Narzędzie wykonane. To jest finalna odpowiedź.' }] } }],
        usageMetadata: { promptTokenCount: 18, candidatesTokenCount: 14 },
      },
    ];
  }

  // A form REQUEST emits a form; a form ANSWER ("Form answers:\n...") must not — it
  // should get an ordinary reply, mirroring how the real coach acknowledges answers.
  // (The submitted message is prefixed with a "[Teraz: ...]" preamble, so match the
  // marker anywhere, not just at the start.)
  if (lower.includes('form') && !lower.includes('form answers')) {
    const formText = [
      'Mam dla Ciebie krótkie pytanie:',
      '',
      '```form',
      '{"questions":[{"type":"single_select","key":"mood","question":"Jak się dziś czujesz?","options":[{"value":"good","label":"Dobrze"},{"value":"bad","label":"Słabo"}]}]}',
      '```',
    ].join('\n');
    return [
      {
        candidates: [{ content: { parts: [{ text: formText }] } }],
        usageMetadata: { promptTokenCount: 14, candidatesTokenCount: 60 },
      },
    ];
  }

  if (lower.includes('thinking')) {
    return [
      { candidates: [{ content: { parts: [{ thought: true, text: 'internal mock reasoning' }] } }] },
      {
        candidates: [{ content: { parts: [{ text: '[MOCK] Pomyślałem chwilę i odpowiadam.' }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 12 },
      },
    ];
  }

  // Default: three short chunks acknowledging the user message.
  const echo = lastText.slice(0, 80);
  const replies = [
    '[MOCK] Cześć. ',
    'Otrzymałem wiadomość: ',
    `"${echo}". To jest fałszywa odpowiedź dla testów.`,
  ];
  return replies.map((text, i) => {
    const chunk: MockChunk = { candidates: [{ content: { parts: [{ text }] } }] };
    if (i === replies.length - 1) {
      chunk.usageMetadata = { promptTokenCount: 30, candidatesTokenCount: 25 };
    }
    return chunk;
  });
}

function lastUserText(params: GenerateContentParameters): string {
  const contents = (params.contents ?? []) as Content[];
  // Find the most recent user-role message with text content. Skip tool-result-only messages.
  for (let i = contents.length - 1; i >= 0; i--) {
    const c = contents[i];
    if (!c || c.role !== 'user') continue;
    const parts = c.parts ?? [];
    for (const p of parts) {
      if (typeof (p as { text?: string }).text === 'string') {
        return (p as { text: string }).text;
      }
    }
  }
  return '';
}

function allRequestText(params: GenerateContentParameters): string {
  const contents = (params.contents ?? []) as Content[];
  return contents
    .flatMap((c) => (c.parts ?? []).map((p) => (p as { text?: string }).text ?? ''))
    .join('\n');
}

// All text parts of the most recent user-role content (skipping tool-result-only
// contents). Unlike lastUserText this includes the photo-description part that rides
// alongside the user's message, and unlike allRequestText it excludes history — so the
// photo branches see the current turn's description without matching an older one.
function lastUserContentText(params: GenerateContentParameters): string {
  const contents = (params.contents ?? []) as Content[];
  for (let i = contents.length - 1; i >= 0; i--) {
    const c = contents[i];
    if (!c || c.role !== 'user') continue;
    const parts = c.parts ?? [];
    const isFunctionResponseOnly =
      parts.length > 0 &&
      parts.every((p) => Boolean((p as { functionResponse?: unknown }).functionResponse));
    if (isFunctionResponseOnly) continue;
    return parts.map((p) => (p as { text?: string }).text ?? '').join('\n');
  }
  return '';
}

function hasToolResultInHistory(params: GenerateContentParameters): boolean {
  const contents = (params.contents ?? []) as Content[];
  for (const c of contents) {
    for (const p of c.parts ?? []) {
      if ((p as { functionResponse?: unknown }).functionResponse) return true;
    }
  }
  return false;
}

export async function mockStream(params: GenerateContentParameters): Promise<AsyncIterable<MockChunk>> {
  const text = lastUserText(params);
  const chunks = pickChunks(
    text,
    hasToolResultInHistory(params),
    lastUserContentText(params),
    allRequestText(params),
  );
  const delayMs = tryGetConfig()?.llm.mock.delayMs ?? 20;
  return {
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) {
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        yield c;
      }
    },
  };
}
