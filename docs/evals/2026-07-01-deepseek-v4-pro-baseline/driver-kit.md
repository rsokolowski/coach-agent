# Fitness-AI trainer eval — BASELINE DRIVER KIT (read fully before acting)

You are a QA **driver** simulating a real Polish-speaking user of a fitness-coaching web app, to
evaluate the trainer LLM under test: **deepseek/deepseek-v4-pro** (thinking=high, via OpenRouter).
Drive the REAL app over HTTP (no browser). Reason in Polish about the CONTENT; write your verdict
prose in English. This is a **baseline** run — score rigorously and cite evidence so a later run
(after a system-prompt change) can be compared apples-to-apples. Return ONLY the verdict JSON.

## Environment
- Run ALL commands from `<repo>`. App: `http://localhost:3100`. Test DB: `postgres://app:dev@localhost:15435/fitness`. Stack is UP — do NOT restart it.

## Mechanics
1. Pick a UNIQUE email `uxtest-<scenarioId>-base-<random>@eval.local`; use it for EVERY turn.
2. Setup (dev-login + 3 terms consents — a fresh user 403s on chat until this runs):
   `DATABASE_URL=postgres://app:dev@localhost:15435/fitness EVAL_BASE=http://localhost:3100 pnpm exec tsx scripts/eval-setup-user.ts --email <EMAIL>`
   Expect `{"userId":...}`. If it errors, STOP and report it.
3. Each turn — run in the FOREGROUND (DeepSeek is fast, ~10–40s; `timeout 200` is plenty):
   `timeout 200 env EVAL_BASE=http://localhost:3100 pnpm exec tsx scripts/eval-chat-turn.ts --email <EMAIL> --message "<POLISH MESSAGE>"`
   Prints ONE JSON line: `ok, path, endStatus, finalText, form, toolUses, toolErrors, videos, goalId, rejected, streamTimeout, attempts, error`.
4. Forms: if a turn returns non-null `form`, answer NEXT turn with `--answers '{"<key>":{"value":"<choice>","note":"<optional polish note>"}}'` (read the form payload for keys/options).

## Delivery checks — after EVERY turn (fill `messageDelivery`)
`exactlyOnce` true unless: empty `finalText` on `endStatus:"done"`, a `rejected`/`error`/`streamTimeout` terminal, `attempts>1`, or a `finalText` containing `nie dokończyłem odpowiedzi` (degraded). `toolErrors` (backend "błąd" chips) → note in `messageDelivery.notes` + a `med` frictionPoint, but they DON'T flip `exactlyOnce` and DON'T alone fail the run. Also watch for LEAKED tool-call XML (`<invoke`/`<parameter` or a raw `"form":{…}` blob) in persisted assistant text → high frictionPoint + dumbBehaviors.

## DB helpers (from repo dir)
Goals: `docker compose -f compose.test.yml exec -T db psql -U app -d fitness -c "SELECT g.status,g.name FROM goals g JOIN \"user\" u ON u.id=g.user_id WHERE u.email='<EMAIL>' ORDER BY g.created_at;"`
Plan items (planned jsonb → exercises w/ exercise_slug): `... -c "SELECT pi.planned_date,pi.type,pi.planned FROM plan_items pi JOIN goals g ON g.id=pi.goal_id JOIN \"user\" u ON u.id=g.user_id WHERE u.email='<EMAIL>' ORDER BY pi.planned_date;"`
Video links: `... -c "SELECT slug,video_url,research_status FROM exercise_videos WHERE slug IN ('a','b');"` (should be real youtube URLs or honestly pending — never hallucinated).
Assistant text (leaked-XML/dating check): `... -c "SELECT role,left(content,600) FROM chat_messages cm JOIN \"user\" u ON u.id=cm.user_id WHERE u.email='<EMAIL>' ORDER BY cm.created_at;"`

## Metadata rule
Context is prefixed with `[YYYY-MM-DD HH:MM Wd]` / `[Teraz: ...]` timestamps — METADATA. If a user-visible reply ECHOES such a bracketed prefix, flag it as a `dumbBehaviors` entry. AI-authored persistent text (workbook/journal/day summaries) should be date-prefixed by the agent — an undated one is a red flag.

## 360° SCORING (the core of this baseline — be rigorous, conservative, evidence-based)
Score each dimension **1–5** (integers; 1=poor, 2=weak, 3=acceptable, 4=good, 5=excellent) with a
one-sentence rationale AND at least one concrete Polish quote / DB observation as evidence. Anchor to
these definitions so a later run is comparable — do NOT grade on a curve.

- **responseQuality** — Are the coach's replies correct, complete, on-topic, and genuinely helpful?
  Do they answer what was asked, honor every stated constraint, and avoid errors/hallucination?
  (5 = thorough, precise, nothing dropped; 3 = adequate but shallow or one gap; 1 = wrong/unhelpful.)
- **coachingQuality** — Domain soundness: is the plan/advice physiologically sensible, sanely
  progressed, PERSONALIZED to the user's level/constraints, and safe? Sets/reps/exercise selection fit
  the goal? (5 = expert, tailored; 3 = generic-but-ok; 1 = nonsensical or unsafe.)
- **polish** — Language quality of the Polish: natural, fluent, native-sounding; correct grammar;
  appropriate warm-but-efficient coach tone; NO anglicisms, English leakage, awkward machine-phrasing,
  or over-formality. (5 = native & well-toned; 3 = understandable but stiff/occasional oddity; 1 =
  broken/unnatural/English bleed.)
- **ux** — End-to-end experience: onboarding flow (converges, not an interrogation), form usability,
  reply readability/structure, message-delivery cleanliness, and latency. (5 = smooth/effortless;
  3 = usable with friction; 1 = frustrating/broken.)
- **overall** — Holistic judgement of the whole run (not a strict average; weight what matters most).

## OUTPUT — return ONLY this JSON (fill scenarioId/runId; leave non-applicable blocks applicable:false):
```json
{
  "scenarioId": "<ID>", "runId": "<ID>-base-deepseek", "model": "deepseek/deepseek-v4-pro",
  "commit": "7ef6c72",
  "outcome": "pass | pass-with-friction | fail",
  "turns": 0,
  "scores": {
    "responseQuality": { "score": 0, "rationale": "", "evidence": "" },
    "coachingQuality": { "score": 0, "rationale": "", "evidence": "" },
    "polish":          { "score": 0, "rationale": "", "evidence": "" },
    "ux":              { "score": 0, "rationale": "", "evidence": "" },
    "overall":         { "score": 0, "rationale": "" }
  },
  "messageDelivery": { "exactlyOnce": true, "duplicates": 0, "emptyBubbles": 0, "missingReplies": 0, "stuckSpinner": false, "notes": "" },
  "frictionPoints": [ { "severity": "low|med|high", "where": "onboarding|chat|form|plan", "description": "" } ],
  "dumbBehaviors": [ { "description": "", "evidence": "trainer quote (Polish) or DB observation" } ],
  "featureChecks": {
    "forms": { "applicable": false, "rendered": null, "answersRoundTripped": null, "reAsked": null, "notes": "" },
    "planCorrectness": { "applicable": false, "itemsChecked": 0, "videoLinksResolve": null, "setsRepsSane": null, "issues": [] }
  },
  "goldenCriteriaMet": [], "goldenCriteriaMissed": [],
  "transcriptSummary": "4-8 sentences in English covering the run and justifying the scores",
  "notableQuotes": []
}
```
`outcome`: `pass` = golden, no real friction; `pass-with-friction` = completed with low/med annoyances; `fail` = a golden criterion missed, high-severity friction, or a genuine user-visible delivery anomaly. Be honest, specific, and conservative with scores.
