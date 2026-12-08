# Alpha Hardening — Implementation Spec (Phase-A code items)

- **Status:** Draft (for review)
- **Date:** 2026-06-22
- **Author:** project author
- **Parent:** an internal launch-readiness review (not included in the public repo), §4 (the "go-live minimum bar")
- **Branch / worktree:** `alpha-hardening` (`.claude/worktrees/alpha-hardening`)

## Scope

The **code `[BLOCKER]` items** from the readiness review's go-live minimum bar — everything that must be true before a *stranger* (Phase B) touches the app. We build and dogfood these *during* the friends-only whitelist alpha (Phase A), running as a bare individual.

**In scope:** cost safety, access/bot gate, health safety, legal/privacy surfaces, ops resilience.
**Non-goals (Phase C, not here):** monetization, `/internal/costs` dashboard, self-serve data-export UI, prod host redundancy/HA, the minors track, entity/insurance (those are process, tracked in the parent doc), DeepSeek self-hosting.

## Conventions (from `CLAUDE.md` — non-negotiable)

- Every mutation tool/path already appends to `agent_audit`; keep that.
- Tests are **host-side, mocked at the module boundary** (`vi.mock('@/server/llm/...')`, `vi.mock('@/server/db/client')`). No real LLM/DB. Add e2e only where a user-visible flow changes (mock LLM + dev-login).
- Polish UI strings live **only** in `messages/pl.json`; English for code/identifiers/system-prompt.
- New env vars → add to `.env.example` (`git add -f`) and document in `CLAUDE.md` + `docs/deploy.md`.
- Server-only code under `src/server/`; never import it from client components.

---

## A. Cross-cutting decisions

| # | Decision | Recommendation | Open? |
|---|---|---|---|
| X1 | **Rate-limit mechanism** (CLAUDE.md forbids Redis) | **In-process** sliding-window limiter (`src/server/ratelimit.ts`, a `Map` keyed by `userId`/IP). Single VM, single Node process → adequate. It's an *abuse backstop*, not billing-grade; resets on redeploy and is per-process — acceptable. | confirm |
| X2 | **Aggregate cost ceiling + kill switch** | Env ceiling `GLOBAL_DAILY_BUDGET_USD` (mirrors the per-user pattern, `0`/unset = disabled) **plus** a hot, file-based hard stop (`LLM_KILL_SWITCH` sentinel file, mtime-cached like `allowlist.ts`) so you can halt all spend without a redeploy. | confirm threshold |
| X3 | **Sensitivity-aware routing** | A `lane: 'sensitive' \| 'nonpersonal'` argument threaded into provider selection (`registry.ts`). `sensitive` (trainer, photo-describe) → pinned US/EU zero-retention; `nonpersonal` (exercise research) → cheapest, China-allowed. | confirm |
| X4 | **18+ enforcement** | **Self-attestation checkbox** at `/terms` (no document/age-verification — disproportionate at this scale per the minors research). It excludes minors contractually; that's the goal. | confirm |
| X5 | **Data export (Art. 15/20)** | **Manual-on-request, documented runbook** for Phase A (a `prod-db` query → JSON). Self-serve UI is Phase C. | confirm |

**Consolidated new env vars** (recommended starting values; all tunable):

| Var | Default (dev) | Prod (alpha) | Meaning |
|---|---|---|---|
| `GLOBAL_DAILY_BUDGET_USD` | `0` (off) | `30` | App-wide rolling-24h spend ceiling; halts the trainer loop |
| `LLM_KILL_SWITCH_FILE` | unset | `/data/kill-switch` | If the file exists → all LLM work refused (hot, mtime-checked) |
| `MAX_USERS` | `0` (unlimited) | `25` | Hard signup cap (backstop to manual approval) |
| `PHOTO_MAX_BYTES_PER_USER` | `0` (off) | `1073741824` (1 GiB) | Per-user total photo bytes — **no count cap** (your call) |
| `RESEARCH_MAX_DISTINCT_PER_USER_DAY` | `5` | `5` | Per-user novel-exercise research/day (YouTube-quota guard) |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET` | unset (skips) | set | Cloudflare Turnstile on the request form |
| `RATELIMIT_*` | generous | tuned | Per-endpoint window/limits (see B1.4) |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | unset (skips) | set | Telegram alerts (over-budget / kill-switch / backup-fail) |
| `LLM_PROVIDER_NONPERSONAL` | unset (→ sensitive lane) | China-DeepSeek OK | Cheap lane for the non-personal exercise-research call ONLY |

---

## B. Workstream specs

### B1 — Cost safety

#### B1.1 Aggregate spend ceiling + kill switch
- **Goal:** bound total spend across *all* users; provide an instant halt.
- **Current:** `isTrainerOverBudget(userId)` (`budget.ts:22`) sums one user's `llm_calls.cost_usd` over 24h via `getUserLlmSpendSince`. No global view; the only "global" lever (`TRAINER_DAILY_BUDGET_USD=0`) *disables* the per-user cap.
- **Design:** add `getTotalLlmSpendSince(since)` to `queries.ts` (the per-user query minus the `userId` filter); add `globalDailyBudgetUsd()` + `isGlobalOverBudget(now)` to `budget.ts` (same shape as the per-user pair). Add `isLlmKilled()` reading a sentinel file with an mtime cache (copy the pattern from `allowlist.ts`). A new `assertLlmAllowed(userId)` returns the first blocking reason (`kill` | `global` | `user` | null).
- **Files:** `src/server/llm/budget.ts`, `src/server/db/queries.ts`, `.env.example`, `compose.prod.yml` (mount `/data/kill-switch` path), `docs/deploy.md`.
- **Edge:** keep `0`/unset = disabled (the existing safe direction); the kill-switch file must fail *safe* — a stat error ≠ "killed" only if we can distinguish "missing" from "unreadable" (missing = allowed, unreadable = **killed**, fail-closed for the emergency lever).
- **Tests:** unit — over/under/disabled for global; kill-switch file present/absent; `assertLlmAllowed` precedence (kill > global > user).

#### B1.2 Mid-turn budget re-check
- **Goal:** close the "one 25-iteration turn calling the Pro `research` tool blows past the entry check" hole.
- **Current:** the gate is entry-only (`loop.ts:154`). Each iteration records its trainer-turn cost (`recordLlmCall`, `loop.ts:200`); the `research` tool records *its own* Pro-call cost out-of-band inside `tool.execute`.
- **Design:** after the per-iteration `recordLlmCall` block (`loop.ts:~209`), re-run `assertLlmAllowed(input.userId)` and, if blocked, `yield` the budget `final` and `return`. **Must read the DB sum** (not an in-memory token tally) so it captures the research tool's out-of-band spend. Cost: ≤25 cheap indexed `SUM` queries/turn, only on long turns — acceptable.
- **Files:** `src/server/agent/loop.ts`.
- **Tests:** loop test — a turn that crosses the threshold mid-way stops with `TRAINER_BUDGET_MESSAGE` after the crossing iteration (mock `budget` to flip true on the 2nd call).

#### B1.3 Close the budget-gate bypasses
- **Goal:** no spend path skips the gate.
- **Current:** photo-describe runs in `Promise.all` *before* `runAgent` (`api/chat/route.ts:191-213`); the exercise-research **job** runner has no budget check (`jobs/runner.ts:60`, calls the research pipeline directly, not `runAgent`).
- **Design:** call `assertLlmAllowed(userId)` (a) before the photo-describe `Promise.all` in the chat route — over-budget → skip describing, proceed to the (already-gated) trainer turn which will surface the budget message; (b) at the top of the research job's work unit — over-budget → defer/skip (it re-enqueues idempotently per slug, so skipping is safe).
- **Files:** `src/app/api/chat/route.ts`, `src/server/jobs/runner.ts` (or `src/server/exercises/research.ts` entry).
- **Tests:** route test — over-budget user uploading a photo does not trigger `describeNewPhoto`. Job test — over-budget skips the research LLM call.

#### B1.4 Rate limiting
- **Goal:** bound request frequency on the spend/abuse-bearing endpoints.
- **Current:** none anywhere.
- **Design:** `src/server/ratelimit.ts` — `rateLimit(key, {limit, windowMs}): boolean` (in-process sliding window, decision X1). Apply (per user unless noted): `/api/chat` 20/min, `/api/photos` 20/min, `/api/sessions` **60/min** (high on purpose — the Today page autosaves; must not drop real saves; the client autosave is already debounced), the public request-form action **3/hour per IP**. Over limit → `429` (API) / a friendly "spróbuj za chwilę" (form). IP from the Cloudflare-tunnel header (`CF-Connecting-IP`), falling back to a header allowlist.
- **Files:** `src/server/ratelimit.ts` (new), the four route/action files, `messages/pl.json` (form message).
- **Edge:** per-process reset on redeploy (acceptable). Don't rate-limit the proactive poller (read-only, no LLM).
- **Tests:** unit for the limiter (window roll-off); one route test asserting the 11th photo upload in-window → 429.

#### B1.5 Photo quota + reaping
- **Goal:** kill the disk-exhaustion DoS.
- **Current:** 8 MiB/photo + magic-byte sniffing exist; **no** per-user byte cap; `sent` photos never reaped (`photos/store.ts:44`).
- **Design (decision: byte cap only, no count cap):** at upload (`api/photos`), reject when the user's stored bytes + incoming would exceed `PHOTO_MAX_BYTES_PER_USER` (1 GiB). No per-photo count limit. The hard byte cap alone closes the DoS (25 users × 1 GiB = 25 GiB worst case), so reaping `sent` photos drops to **optional housekeeping** (defer; stale drafts already self-reap at 24 h).
- **Files:** `src/server/photos/store.ts` (bytes-sum query), `src/app/api/photos/route.ts` (quota check), `messages/pl.json` (quota message).
- **Tests:** store test — bytes-sum math; route test — an upload that would exceed 1 GiB → rejected.

#### B1.6 YouTube-quota guard
- **Goal:** stop one user draining the shared 10k-unit/day key (~33 novel exercises) and killing video research for everyone.
- **Current:** up to ~3 `search.list` (~300 units) per novel exercise (`exercises/research.ts:263`), no per-user or app-level cap.
- **Design:** (a) per-user daily cap on **distinct** exercises researched (`RESEARCH_MAX_DISTINCT_PER_USER_DAY`) — count distinct slugs enqueued by the user in 24h before enqueuing another; over → skip (the slug just stays pending, picked up later/by global reuse). (b) app-level guard: track the day's search-unit estimate; near a ceiling → stop issuing `search.list` and back off until the PT reset (research degrades to "no video" — already a safe path when the key is unset).
- **Files:** `src/server/exercises/trigger.ts` (per-user cap at enqueue), `src/server/exercises/research.ts` / `youtube-search.ts` (app-level unit budget + backoff), `queries.ts` (distinct-slug count).
- **Tests:** trigger test — N+1th distinct exercise for a user in-window is not enqueued; research test — search skipped when the unit budget is exhausted.

#### B1.7 Sensitivity-aware routing + pinned OpenRouter
- **Goal:** keep cheap China-DeepSeek on the **non-personal** lane only; never send health data outside the US/EU zero-retention envelope.
- **Current:** `registry.ts` picks one provider per process via `LLM_PROVIDER`; the OpenRouter body pins the model but **not** provider routing/data policy (`openrouter.ts:105-112`).
- **Design:** (1) pin the OpenRouter request body for the **sensitive** lane (resolved — see the provider research): `provider: {"only":["fireworks","deepinfra","together"],"data_collection":"deny","zdr":true,"allow_fallbacks":false}`. **Critical trap:** `zdr:true` ALONE is *not* region-safe — OpenRouter serves DeepSeek-under-ZDR via **Novita (China-rooted)** — so you must constrain by region-verified `only:[…]` **and** set `zdr`. (2) Thread a `lane` through `getProvider(lane)`: `sensitive` → the pinned provider; `nonpersonal` → `LLM_PROVIDER_NONPERSONAL` (cheap, China-DeepSeek allowed). The exercise-research call site (`exercises/research.ts`) requests `nonpersonal`; the trainer loop + photo-describe default to `sensitive`.
- **One-time provider setup (ops):** OpenRouter dashboard → Privacy: ZDR ON (non-frontier group), training-providers OFF, account allow-list = the slugs, prompt-logging discount OFF. Per provider: **Together** → enable org ZDR *before* sending real data (it is **not** retroactive); **Fireworks** → pin an EU/US region (default routing is region-mobile incl. Tokyo) + `store=False`; **DeepInfra** → US-only, fine for open models. **EU-residency option:** add **`nebius`** (Finland/France; ISO 27701 + GDPR DPA) once you confirm it actually serves the DeepSeek model on OpenRouter. **For GDPR health data, sign a DPA directly with the chosen host** (Nebius / Together / Fireworks / DeepInfra all offer enterprise/HIPAA terms) — a lawyer item that ties to the `/sub-processors` disclosure (B4.3).
- **Files:** `src/server/llm/registry.ts`, `src/server/llm/providers/openrouter.ts`, `src/server/exercises/research.ts` (+ wherever photo-describe selects its model), `.env.example`.
- **Edge:** default lane = `sensitive` (fail-safe — an un-tagged call never routes to China). `allow_fallbacks:false` means an outage across all three providers fails the turn — acceptable; widen the `only` list if reliability bites.
- **Tests:** unit — `getProvider('nonpersonal')` honors the override; default/`sensitive` ignores it; assert the OpenRouter body carries the pinned `provider` policy (`only` + `data_collection:deny` + `zdr`).

### B2 — Access & bot gate

#### B2.1 Global user cap
- **Goal:** a hard ceiling on accounts (backstop to manual approval).
- **Current:** `signIn({ user })` returns `isEmailAllowed(user.email)` (`auth.ts:54-56`); no cap; `signIn` runs *before* the adapter inserts the user row.
- **Design:** `isSignupAllowed(email)` = allowlisted AND (user already exists OR `count(users) < MAX_USERS`). Call it from `signIn`. Surface the live `count / MAX_USERS` in the admin approve screen so you don't over-approve.
- **Files:** `src/server/auth.ts`, `src/server/admin.ts`/the admin page, `queries.ts` (user count + exists-by-email).
- **Edge:** TOCTOU at the boundary under concurrent first-logins — acceptable at small N; note it. Returning users must never be locked out by the cap (hence the exists-check).
- **Tests:** unit on `isSignupAllowed` (existing user at cap → allowed; new user at cap → denied; under cap → allowed).

#### B2.2 Turnstile on the request form
- **Goal:** bot protection on the only unauthenticated write (`access_requests`).
- **Current:** zod + honeypot, no captcha, no rate limit (`ui/landing/actions.ts`).
- **Design:** add a Cloudflare Turnstile widget to the landing form; verify the token server-side in the action before insert. Skip verification when `TURNSTILE_SECRET` is unset (dev/e2e stay green). Pairs with the form rate-limit (B1.4).
- **Files:** `src/ui/landing/AccessRequestForm.tsx`, `src/ui/landing/actions.ts`, `.env.example`.
- **Tests:** action test — missing/invalid token rejected when secret set; bypassed when unset (e2e stays green).

#### B2.3 Shared-namespace moderation (`exercise_videos.name_pl`)
- **Goal:** stop one user setting a bad label everyone sees (first-author-wins, global).
- **Current:** `name_pl` is user-controllable free text, first-author-wins (`exercises/store.ts`).
- **Design:** a length cap + a simple Polish profanity/disallow check at write (`createPendingVideos`), rejecting/sanitizing the label (fall back to the slug). Low effort; not a content-moderation system.
- **Files:** `src/server/exercises/store.ts` (+ a small wordlist util).
- **Tests:** unit — a flagged label is rejected/sanitized.

### B3 — Health safety

> **Status (2026-06-23): IMPLEMENTED on the `health-safety` branch** (SDD Tasks 1–5, Opus-reviewed per task; unit 1386 + e2e 46 green, tsc clean). Two divergences from the first-pass design below:
> - **B3.1** thresholds were re-derived from evidence and **supersede the numbers below** — governing spec: `2026-06-22-plan-safety-validators-design.md`. Shipped: a per-exercise load jump is flagged only when `new − prev > max(33% × prev, 5 kg)` (not the 15%/week first-pass), plus an absolute `> 6 training-days/week` rest-day cap (not availability-relative). The **volume cap is deferred** (weakest evidence — ACWR contested, "10% rule" is folklore). Injury-honoring + per-user availability are NOT deterministic (free-text profile data) — covered qualitatively by B3.2 instead.
> - **B3.3** shipped **standalone now** (not riding B4.2): a required `adult18` checkbox on `/terms`, **server-side enforced**, `TERMS_VERSION` bumped (re-gates everyone), zero-migration (a `legal_acceptances` row = the attestation). **B4.2's terms redesign will supersede this flow and bump `TERMS_VERSION` again.**

#### B3.1 §7.6 plan-mutation validators
- **Goal:** deterministic server-side guards so the LLM can't prescribe reckless jumps. The single biggest injury-liability reducer.
- **Current:** `src/server/agent/safety.ts` does not exist; only soft prompt text (`prompts/system.en.md:116`).
- **Design:** create `safety.ts` exporting `validatePlanMutation(prev, next, profile)` enforcing the spec §7.6 rules: per-exercise volume jump < 25%, weight progression < 15%/week, sessions/week ≤ availability + 1. Wire into `add_plan_item` / `update_plan_item` `execute`: on violation return a `tool_result` **error** (the loop already surfaces tool errors to the model for self-correction — see `formatToolError`/the WRITE_TOOLS forgiveness path). Thresholds as named constants.
- **Files:** `src/server/agent/safety.ts` (new), `src/server/agent/tools/` (the plan tools), `prompts/system.en.md` (tell the model the limits so it self-corrects).
- **Edge:** needs the previous state + the user's declared availability/injuries (from `user_profile`/`goal_profile`); first-ever item (no prior) only checks absolute sanity. Don't block a *de-load* (downward changes always allowed).
- **Tests:** unit — a >25% volume jump rejected; a normal progression allowed; de-load allowed; missing-prior path.

#### B3.2 System-prompt safety guardrails
- **Goal:** pain/injury → stop + advise a professional; refuse extreme-weight-loss / disordered-eating patterns; conservative novel-movement progression.
- **Current:** only "Safety is non-negotiable… honor declared injuries" (`system.en.md:116`); no escalation/refusal language; "schudnąć" is a one-click onboarding goal.
- **Design:** add a "Bezpieczeństwo / safety" section to `system.en.md` (English instructions, Polish example phrasings): on a pain/injury report → stop the exercise, suggest seeing a professional, adjust; refuse to design extreme cuts or reinforce ED patterns, redirect to healthy targets; cap novel-movement progression. Keep it instructional, not a classifier (output classifier is Phase C).
- **Files:** `src/server/agent/prompts/system.en.md`, possibly `messages/pl.json` onboarding example copy (soften the weight-loss prompt).
- **Tests:** the prompt isn't unit-tested directly; add an e2e/mock smoke only if a deterministic path changes (likely none). Manual dogfction during alpha.

#### B3.3 18+ age gate
- **Goal:** exclude minors contractually.
- **Design:** a required **18+ self-attestation** checkbox in the `/terms` flow (decision X4), persisted with the acceptance (see B4.2 — same form + version bump). Block app access without it, same mechanism as the terms gate.
- **Files:** the `/terms` page + acceptance write, `messages/pl.json`, `src/server/legal.ts` (version bump).
- **Tests:** e2e — cannot proceed past `/terms` without the 18+ box.

### B4 — Legal / privacy

> **Status (2026-06-23): IMPLEMENTED on the `legal-privacy-b4` branch** (SDD Tasks 1–5, Opus-reviewed per task; tsc clean, unit + e2e green). All five sub-items below shipped in code; this is **merged-on-a-branch, not yet deployed**, and the legal copy is a **DRAFT pending a lawyer pass**. Two non-code Phase-B gates remain open and are NOT discharged by this work: (1) a Polish data-protection lawyer's review of the privacy/consent wording, and (2) **direct host DPAs** with the chosen AI sub-processor(s) (B4.3's disclosure is the code anchor; the signed DPA is the legal one). Sub-item notes:
> - **B4.1** shipped: a public top-level `/privacy` route (opened in middleware alongside `/sub-processors`). Controller identity is read **purely from env** (`getControllerIdentity()` in `src/server/legal.ts`, vars `LEGAL_CONTROLLER_NAME/_CONTACT/_LOCATION` — see `.env.example`) with **no defaults**: an unset field renders a visible `[nie skonfigurowano]` marker and logs a one-time prod warning, rather than papering over the gap.
> - **B4.2** shipped: `/terms` redesigned into **three separately-required, server-enforced checkboxes** (regulamin / explicit Art. 9 health-data consent / 18+ — the 18+ box supersedes B3.3's standalone attestation). `legal_acceptances` extended with a `consents jsonb` column recording which consents were granted; **`TERMS_VERSION` bumped `2026-06-22`→`2026-06-23`**, re-gating everyone.
> - **B4.3** shipped: a public `/sub-processors` page listing recipients by **category + country + safeguard**. (The disclosure is the code anchor; signing the direct host DPA is the remaining legal gate noted above.)
> - **B4.4** shipped: a read-only manual export — `scripts/export-user-data.ts` (dumps one user's rows + KB/photo manifest to JSON, **redacts OAuth secrets / Gemini handles**) + the `docs/data-subject-requests.md` runbook (request channel + SLA). No self-serve UI (Phase A scope, per decision X5).
> - **B4.5** shipped: `docs/breach-response.md` (detection → assess → contain → UODO-within-72h → notify users → record).

#### B4.1 `/privacy` page
- **Goal:** a real privacy policy (GDPR Art. 13/14) — currently absent.
- **Design:** a static localized `/privacy` route: controller identity (you / later the sp. z o.o.), legal basis (Art. 9(2)(a) explicit consent for health data; legitimate interest where applicable), categories of data, **sub-processors by category + country + safeguard** (links `/sub-processors`), retention, enumerated data-subject rights (incl. the existing delete flow + the manual export, B4.4), breach contact. Content drafted lean-but-honest (parent doc §3.2); a lawyer reviews before Phase B.
- **Files:** `src/app/privacy/page.tsx`, `messages/pl.json` (`Privacy.*`).
- **Tests:** e2e — page renders; linked from `/terms` + footer.

#### B4.2 Unbundled Art. 9 consent + terms redesign
- **Goal:** explicit, *separate* health-data consent (today it's lumped into one "Akceptuję").
- **Current:** single acceptance row at `TERMS_VERSION` (`legal.ts:6`); gate at `(app)/layout.tsx` + chat route recheck.
- **Design:** redesign `/terms` to present **separate required checkboxes**: (1) accept terms/regulamin, (2) **explicit consent** to processing health data (body metrics, injuries, photos) incl. transfer to AI sub-processors under the disclosed safeguard, (3) 18+ (B3.3). Persist which consents were granted — extend `legal_acceptances` (a `consents jsonb` or a kind column) rather than overloading one boolean. **Bump `TERMS_VERSION`** → re-gates everyone.
- **Files:** the `/terms` page + acceptance action, `src/server/db/schema.ts` (legal_acceptances columns + migration), `src/server/legal.ts`, `messages/pl.json` (`Terms.*`).
- **Edge:** all three boxes required to proceed; a returning user without the new version is re-gated (existing behavior). Confirm the exact `legal_acceptances` shape during implementation.
- **Tests:** e2e — all three required; acceptance row records the granted consents at the new version.

#### B4.3 `/sub-processors` page
- **Goal:** the editable vendor list the privacy policy references (lets you swap providers inside the disclosed envelope without a ToS re-accept — parent §3.1).
- **Design:** a simple localized page listing current sub-processors (Google/Gemini — US/DPF; OpenRouter + the pinned US/EU upstreams — SCCs/zero-retention), each with purpose + country + safeguard. Plain content, editable without a version bump (it's informational, not a consent surface).
- **Files:** `src/app/sub-processors/page.tsx`, `messages/pl.json`.
- **Tests:** e2e — renders; linked from `/privacy`.

#### B4.4 Data export (manual, documented)
- **Goal:** satisfy Art. 15/20 on request (decision X5).
- **Design:** a `prod-db`-based runbook: a parametrized SQL/script that dumps one user's rows (profile, goals, plan_items, sessions, day_summaries, workbook, chat, photos manifest) to JSON, plus their KB/photo files. No UI in Phase A. Document the SLA + the request channel in `/privacy`.
- **Files:** `docs/deploy.md` (runbook), optionally `scripts/export-user.ts`.
- **Tests:** n/a (operational); a manual dry-run on a dev user.

#### B4.5 Breach-response plan
- **Goal:** a one-page internal plan (Art. 33 72-hour duty).
- **Design:** a short `docs/` doc: detection → assess scope → contain → notify UODO within 72h (when required) → notify affected users → record. Names the steps + contacts.
- **Files:** `docs/breach-response.md`.
- **Tests:** n/a.

### B5 — Ops resilience

#### B5.1 External uptime monitoring + alerting
- **Goal:** stop silent outages — nothing watches `/api/health` today.
- **Design (decision: free external monitor → Telegram):** **Better Stack** (free tier — ~30 s–3 min checks, native Telegram alerts, *and* a hosted status page to share with beta users) hitting `https://coach.example.com/api/health`; UptimeRobot is the simpler fallback. An external monitor survives a full-box outage that a self-hosted canary can't report. The app's *own* alerts (over-budget / kill-switch / backup-fail) go through a small `alert.ts` helper that POSTs to the Telegram Bot API using `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`.
- **Files:** external Better Stack config (documented in `docs/deploy.md`); `src/server/alert.ts` (Telegram helper for in-app alerts).
- **Tests:** unit on the alert helper (mock fetch); the external monitor verified manually.

#### B5.2 Automated off-host backup + tested restore
- **Goal:** survive prod host disk failure; today backups are manual, on-box, never restore-tested.
- **Design:** a nightly cron on the prod host: `pg_dump | gzip | age -e` (encrypt) + `tar` of `/data` → a non-shared off-host location, `0700`, owned by the deploy user. The `age` encryption means a leaked copy is only ciphertext. Retain N days. **Then one documented test restore** into a throwaway Postgres + verify row counts. Backup failure → Telegram alert.
- **Files:** `scripts/backup.sh`, a systemd timer/cron entry on the prod host, `docs/deploy.md` (setup + the restore drill).
- **Tests:** n/a (operational); the restore drill *is* the test — record it.

---

## C. Build order

1. **Cost safety first** (B1.1→B1.7) — protects your wallet and the box the moment anything is live; B1.1/B1.2/B1.3 are tightly coupled (do together). B1.7 pairs with the legal envelope.
2. **Access gate** (B2.1–B2.3) — cheap, unblocks opening the form later.
3. **Health safety** (B3) — B3.1 is the highest-value liability item; B3.3 rides B4.2's terms redesign.
4. **Legal/privacy** (B4) — B4.2 (consent + version bump) is the keystone; B4.1/B4.3 are static; B4.4/B4.5 are docs.
5. **Ops** (B5) — B5.1 in an hour; B5.2 needs your backup destination.

B3, B4, B5 are largely independent and can parallelize across sessions/worktrees once B1 lands.

## D. Test strategy

- **Unit (host-side, mocked):** budget/global/kill-switch precedence; rate limiter; quota math; `isSignupAllowed`; safety validators; routing-lane selection; alert helper.
- **e2e (mock LLM + dev-login):** terms redesign (3 required boxes incl. 18+); over-quota photo upload rejected; `/privacy` + `/sub-processors` render + link; (Turnstile bypassed when secret unset, so e2e stays green).
- Run `pnpm test`, `pnpm exec tsc --noEmit`, `pnpm test:e2e` before each merge; re-run after fixes. `/code-review` per the global instructions; `/security-review` for B1/B2/B4.

## E. Decisions — RESOLVED (2026-06-22)

1. **`GLOBAL_DAILY_BUDGET_USD` = $30** (tune from `llm_calls`).
2. **`MAX_USERS` = 25** for the alpha.
3. **Rate limits:** chat 20/min, photos 20/min, sessions 60/min (autosave headroom), request form 3/hour/IP.
4. **Photo quota:** **1 GiB/user (bytes), no count cap**; reaping → optional.
5. **`sensitive`-lane providers:** `only: ["fireworks","deepinfra","together"]` + `data_collection:deny` + `zdr:true` + `allow_fallbacks:false` (add `nebius` for EU residency once its DeepSeek availability on OpenRouter is confirmed). Per-provider setup, the Novita/ZDR trap, and the sign-a-DPA caveat live in B1.7.
6. **Alerts → Telegram** (`TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`; bot via @BotFather, chat id via @userinfobot).
7. **Backup destination:** a **non-shared, off-host location, age-encrypted**.
8. **Uptime:** **Better Stack** free external monitor → Telegram (UptimeRobot fallback).

*To provide at implementation time (not blockers):* the Telegram bot token + chat id, the Better Stack account, the OpenRouter dashboard region/ZDR setup, and the backup destination.

## F. Definition of done

Every code `[BLOCKER]` checkbox in the parent doc's §4 minimum bar is implemented, tested (unit + e2e where applicable), `tsc` clean, reviewed, and dogfooded in the friends-alpha — at which point the Phase-A→B gate is open (pending the non-code items: broker/JDG/insurance + the lawyer's privacy-policy review).

## G. Next step

Turn this into a step-by-step **implementation plan** (`writing-plans`) — one task per B-item with explicit file diffs + test-first ordering — then execute on this branch. No code until this spec + the open decisions (E) are signed off.
