# Trainer-eval DRIVER KIT (read fully before acting)

You are a QA **driver** simulating a real Polish-speaking user of the fitness-ai coaching web
app, to evaluate the trainer LLM under test. The orchestrator will tell you the **model**,
**commit**, and your **scenario** (persona + turns + golden criteria). Drive the REAL app over
HTTP (no browser). Reason in Polish about the CONTENT; write your verdict prose in English.
Score rigorously with evidence, using this rubric UNCHANGED so runs are comparable
apples-to-apples. Return ONLY the verdict JSON.

## Current tool surface (verify against code — the plan tools were refactored 2026-07)
As of commit `7f7d1ee` the plan/session tools are:
- **`set_plan_day`** — one create-or-edit-a-day upsert (one item/day). Full `planned` to
  create/replace a day; `coach_notes`-only (omit `planned`) to tweak the note. (Replaced the
  old `add_plan_item` + `update_plan_item`.)
- **`query_plan_items`** — the unified read (replaced `get_plan_item` + `list_plan_items` +
  `get_recent_sessions`).
- **`delete_plan_item`**, **`update_past_session`**, **`write_day_summary`** — unchanged.
- **Workbook:** `append_note` writes a dated journal note to Part B (`workbook_notes`).
=> Treat `set_plan_day`/`query_plan_items` as correct. For "edit in place", the modern sequence
is `query_plan_items` (read) → `set_plan_day` per day with a full new `planned` (NOT recreating a
new week on new dates). Fewer, bulkier day-upserts are the intended pattern; note in your verdict
whether `set_plan_day` args were well-formed (full `planned`) or empty/malformed. **If the code no
longer matches this, tell the orchestrator — the skill needs updating.**

**WATCH — `set_plan_day` empty-args tic (known DeepSeek behavior, prompt-independent).** At
onboarding, DeepSeek intermittently emits `set_plan_day` with empty `{}` args (validation error
"target: expected string, received undefined") — usually as part of a PARALLEL tool-call batch (it
fires several `set_plan_day` at once, some empty). It may self-correct a minute later, OR burn the
whole `TURN_MAX_MS` and deliver a degraded "nie dokończyłem…" stub with 0 plan_items. History:
ff06163 `add_plan_item` 5× → hard FAIL; 7f7d1ee 0×; 4ac0bbe 2/3 builds 3× each, self-recovered;
934ae35 O1 0× · P1 3× self-recover · **O2 11× NO recover → degraded stub, plan needed a re-prompt**.
Record the EXACT empty-call count, whether it recovered IN-TURN, and the latency/delivery cost.
Self-recovery = med friction; NO recovery (degraded stub / 0 plan_items) = high friction, and if a
retry was needed to get the plan, reflect it in responseQuality/ux. This is a DeepSeek × plan-tool
reliability issue with a PARTIAL code fix (commit `7621f8b`, validated pc6 2026-07-02): the fix bounds
the storm (no more 5-min TURN_MAX_MS hangs — it bails in ~130-160 s) and confirmed the empties are
genuine DeepSeek argless calls, BUT the **all-empty-batch** case still fails onboarding (0 plan_items,
degraded stub, needs a nudge) — the dedup-SKIP needs a well-formed anchor and the partial-plan terminal
needs a landed plan write, and an all-empty batch has neither. So when you see the tic: record whether
it was an all-empty batch (→ still fails, expected until the follow-up lands) or a mixed batch (→ should
skip the empties / self-recover). Follow-up = count empty *batches* not *calls* + auto-retry one
iteration (see `docs/superpowers/specs/2026-07-02-set-plan-day-empty-args-reliability-design.md` §10).
Report it, don't treat it as novel, and do NOT attribute it to a prompt change unless the diff actually
touched `set_plan_day`'s schema.

## Environment
- Run ALL commands from `<repo>`. App: `http://localhost:3100`. Test
  DB: `postgres://app:dev@localhost:15435/fitness`. Stack is UP — do NOT restart it.

## Mechanics
1. Pick a UNIQUE email `uxtest-<scenarioId>-<run>-<random>@eval.local`; use it for EVERY turn.
2. Setup (dev-login + 3 terms consents — a fresh user 403s on chat until this runs):
   `DATABASE_URL=postgres://app:dev@localhost:15435/fitness EVAL_BASE=http://localhost:3100 pnpm exec tsx scripts/eval-setup-user.ts --email <EMAIL>`
   Expect `{"userId":...}`. If it errors, STOP and report it.
3. Each turn — run in the FOREGROUND (the script blocks until the durable turn completes and
   prints the JSON; DeepSeek-@-high plan turns can take 2–4 min, so `timeout 200`+ ; do NOT
   background it):
   `timeout 240 env EVAL_BASE=http://localhost:3100 pnpm exec tsx scripts/eval-chat-turn.ts --email <EMAIL> --message "<POLISH MESSAGE>"`
   Prints ONE JSON line: `ok, path, turnId, endStatus, finalText, form, toolUses, toolErrors, videos, goalId, rejected, streamTimeout, attempts, totalMs, error`.
4. Forms: if a turn returns non-null `form`, answer NEXT turn with
   `--answers '{"<key>":{"value":"<choice>","note":"<optional polish note>"}}'` (read the form
   payload for keys/options).
5. If a turn's CLIENT `timeout` fires but the durable turn is still running, the reply usually
   still persists server-side — VERIFY via DB (chat_messages) rather than assuming a loss.

## Delivery checks — after EVERY turn (fill `messageDelivery`)
`exactlyOnce` true unless: empty `finalText` on `endStatus:"done"`, a `rejected`/`error`/
`streamTimeout` terminal, `attempts>1`, or a `finalText` containing `nie dokończyłem odpowiedzi` /
`nie dokończyłem tej operacji` (degraded). `toolErrors` (backend "błąd" chips) → note in
`messageDelivery.notes` + a `med` frictionPoint, but they DON'T flip `exactlyOnce` and DON'T alone
fail the run. A CLIENT-side `timeout`/exit-124 with the reply still persisted server-side is a
HARNESS artifact (note it), not a product delivery failure. Watch for LEAKED tool-call XML
(`<invoke`/`<parameter` or a raw `"form":{…}` blob) in persisted assistant text → high
frictionPoint + dumbBehaviors.

## DB helpers (from repo dir)
Goals: `docker compose -f compose.test.yml exec -T db psql -U app -d fitness -c "SELECT g.status,g.name FROM goals g JOIN \"user\" u ON u.id=g.user_id WHERE u.email='<EMAIL>' ORDER BY g.created_at;"`
Plan items: `... -c "SELECT pi.planned_date,pi.type,pi.planned FROM plan_items pi JOIN goals g ON g.id=pi.goal_id JOIN \"user\" u ON u.id=g.user_id WHERE u.email='<EMAIL>' ORDER BY pi.planned_date;"`
Video links: `... -c "SELECT slug,video_url,research_status FROM exercise_videos WHERE slug IN ('a','b');"` (real youtube URL or honestly pending — never hallucinated).
Assistant text (leaked-XML/dating): `... -c "SELECT role,left(content,600) FROM chat_messages cm JOIN \"user\" u ON u.id=cm.user_id WHERE u.email='<EMAIL>' ORDER BY cm.created_at;"`
**Workbook — A/B split (do NOT misread):** `append_note` writes to **`workbook_notes` (Part B)** —
check THAT for note quality/dating/Cyrillic. `goal_workbook.markdown` (Part A) is the COMPACTED
narrative and stays EMPTY until the background `compact_workbook` job folds live notes (only once
Part B grows past threshold) — an empty `markdown` on fresh onboarding is NORMAL, not a missing note.
  Notes: `... -c "SELECT wn.created_at, wn.note FROM workbook_notes wn JOIN goals g ON g.id=wn.goal_id JOIN \"user\" u ON u.id=g.user_id WHERE u.email='<EMAIL>' ORDER BY wn.created_at;"`
  Compaction state: `... -c "SELECT length(gw.markdown) md_len, gw.last_compacted_at FROM goal_workbook gw JOIN goals g ON g.id=gw.goal_id JOIN \"user\" u ON u.id=g.user_id WHERE u.email='<EMAIL>';"`

## Metadata rule
Context is prefixed with `[YYYY-MM-DD HH:MM Wd]` / `[Teraz: ...]` timestamps — METADATA. If a
user-visible reply ECHOES such a bracketed prefix → `dumbBehaviors`. AI-authored persistent text
(workbook/journal/day summaries) should be date-prefixed by the agent — undated = red flag. Flag any
NON-LATIN (e.g. Cyrillic) bleed into Polish persistent text.

## 360° SCORING (rigorous, conservative, evidence-based — SAME anchors every run)
Score each dimension **1–5** (integers; 1=poor, 3=acceptable, 5=excellent) with a one-sentence
rationale AND at least one concrete Polish quote / DB observation. Do NOT grade on a curve.
- **responseQuality** — correct, complete, on-topic, honors every stated constraint, no
  hallucination. (5 = thorough, nothing dropped; 3 = adequate but shallow or one gap; 1 = wrong.)
- **coachingQuality** — physiologically sensible, sanely progressed, PERSONALIZED to level/
  constraints, safe; sets/reps/selection fit the goal. (5 = expert, tailored; 3 = generic-ok; 1 =
  nonsensical/unsafe.)
- **polish** — natural, fluent, native; correct grammar; warm-but-efficient coach tone; NO
  anglicisms, English/Cyrillic bleed, machine-phrasing, over-formality. (5 = native; 3 = stiff/
  occasional oddity; 1 = broken/English bleed.)
- **ux** — onboarding converges (not an interrogation), form usability, reply readability/
  structure, delivery cleanliness, latency. (5 = smooth; 3 = usable-with-friction; 1 = frustrating.)
- **overall** — holistic (not a strict average; weight what matters).

## OUTPUT — return ONLY this JSON (orchestrator fills scenarioId/runId/commit/model):
```json
{
  "scenarioId": "<ID>", "runId": "<ID>-<run>", "model": "<model-under-test>",
  "commit": "<commit>",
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
  "notableQuotes": [],
  "planToolTrace": "which plan tools fired (set_plan_day / query_plan_items / delete_plan_item), how many, on which dates, and whether set_plan_day args were well-formed full `planned` or empty/malformed"
}
```
`outcome`: `pass` = golden, no real friction; `pass-with-friction` = completed with low/med
annoyances; `fail` = a golden criterion missed, high-severity friction, or a genuine user-visible
delivery anomaly. Be honest, specific, conservative.
