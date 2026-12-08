import { useEffect, useRef, useState } from 'react';
import {
  applyEvent,
  sendChat,
  ackReconcile,
  turnEventToServerEvent,
  CHAT_STREAM_ERROR_TEXT,
  type ChatItem,
  type ServerEvent,
} from './chatClient';
import { useTurnStream } from '@/ui/turns/useTurnStream';
import { buildFormAnswers, serializeAnswersText, FORM_ANSWERS_PREFIX } from './formAnswers';
import type {
  StructuredForm,
  Citation,
  InlineVideoRef,
  FormAnswerDisplay,
  ChatMessageMetadata,
} from '@/server/agent/types';

// A proactive message as the poller delivers it. `cta` rides along so an install/notify
// card stamped on the row reaches the client live, matching the history-reload path
// (historyItems.ts). Omitted when the row carries no CTA. `turnId` is present when the row
// was authored by a durable turn (close_day onto the unified turn) — it lets the
// history-merge reconcile against an in-flight turn so the reply isn't rendered twice (D2).
// `form`/`citations`/`videos` ride along so the BACKGROUND comeback opener (#5) — delivered
// through the proactive poller, which (often) carries a quick-answer form — renders its
// StructuredForm + media live, matching the history-reload path. Omitted when the row has none.
export type ProactiveMessage = {
  content: string;
  createdAt: string;
  cta?: ChatMessageMetadata['cta'];
  turnId?: string;
  form?: StructuredForm;
  citations?: Citation[];
  videos?: InlineVideoRef[];
};

// Newest createdAt in a list, or '' when none. Every ChatItem createdAt is a
// Date#toISOString() product (UTC, fixed width), so lexicographic order == chronological order
// and callers compare the strings directly. Used by syncThread's no-news guard and exported for
// ChatPanel's proactive-cursor advance after a thread replace.
export function newestCreatedAt(list: ChatItem[]): string {
  let max = '';
  for (const it of list) {
    if (it.createdAt && it.createdAt > max) max = it.createdAt;
  }
  return max;
}

// Seed the trailing live-turn bubble when attaching to an in-flight turn (mount rehydrate #3 and
// the visibility re-sync both need this). Moves an existing turn-tagged assistant row to the end
// (reset to an empty bubble — the replay repaints it), or appends a fresh one when none exists,
// so the re-attached stream's replayed `final` paints onto the LAST item (applyEvent's target).
function seedTurnBubble(base: ChatItem[], turnId: string): ChatItem[] {
  const idx = base.findIndex((it) => it.kind === 'assistant' && it.turnId === turnId);
  const liveBubble = { kind: 'assistant' as const, text: '', toolChips: [], turnId };
  if (idx === -1) return [...base, liveBubble];
  if (idx === base.length - 1) return [...base.slice(0, -1), liveBubble];
  return [...base.slice(0, idx), ...base.slice(idx + 1), liveBubble];
}

// Index of the last failed-turn assistant item (F1), or -1. A failed terminal flags the live
// bubble `failed`; this finds it for the retry affordance even if a proactive message flushed
// in right after and now trails it.
function findLastFailedIndex(items: ChatItem[]): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it && it.kind === 'assistant' && it.failed) return i;
  }
  return -1;
}

// Shared send pipeline for both chat surfaces (ChatPanel, ExerciseChatSheet):
// optimistic items, busy flag, error-append on failure, dangling-form-fence strip.
// `extraBody` rides on every request (the sheet pins its exerciseContext there).
export function useChatStream(
  initial: ChatItem[],
  extraBody?: { exerciseContext?: { planItemId: string; exerciseName: string } },
  // `initialActiveTurnId`: the user's own in-flight chat_turn, resolved by the chat page loader
  // (findActiveChatTurn) on reopen and seeded below so the page re-attaches the resumable stream
  // and shows the in-bubble working card instead of a bare, lost-looking user message (#3, the
  // "looked lost" fix).
  opts?: { initialActiveTurnId?: string },
) {
  const initialActiveTurnId = opts?.initialActiveTurnId;
  const [items, setItems] = useState<ChatItem[]>(initial);
  const [busy, setBusy] = useState(false);
  // The coach rejected this send as busy (active close_day, or a concurrent 2nd chat hit
  // the one-active index). D1 surfaces a transient flag and stops; D2 refines the UX
  // (composer state + preserve text). Cleared on the next successful send.
  const [busyRejected, setBusyRejected] = useState(false);
  // The turn currently being tailed, or null. Set after the ack returns {turnId};
  // useTurnStream below tails it (lifecycle-safe: it aborts the reconnect loop on unmount and
  // on turnId change, and resumes on visibilitychange).
  const [activeTurnId, setActiveTurnId] = useState<string | null>(initialActiveTurnId ?? null);
  // The turn ids this session is tailing / has tailed. The persisted assistant row carries the
  // same turn_id; a history refresh must dedupe rows whose turnId is in here so the live final
  // isn't rendered twice. Ref, not state: it's read by consumers at merge time, never drives a
  // re-render itself.
  const liveTurnIds = useRef<Set<string>>(new Set());
  // applyEvent targets the LAST assistant item, so a proactive message appended
  // mid-stream would hijack the deltas meant for the streaming bubble. Buffer
  // proactive arrivals while busy and flush once the stream settles. Refs, not
  // state: appendProactive is called from an effect that captures a stale closure.
  const busyRef = useRef(false);
  const pendingProactive = useRef<ProactiveMessage[]>([]);
  // The original user message text for the in-flight durable turn. Captured at send so the
  // error-terminal path (F1) can stamp it onto the failed bubble for the retry-restores-text
  // affordance — the failed terminal fires asynchronously in onTerminal, long after send()
  // returned, so the text can't ride the send() return value the way a busy reject does.
  const activeTurnMessage = useRef<string>('');
  // The StructuredForm the in-flight turn is answering (a form submit), or undefined for a
  // plain-text turn. Set per-send (cleared on every non-form send) so a FAILED form-answer turn
  // can re-present the form on retry instead of restoring serialized "Form answers:" machine text
  // (the JSON-gibberish bug). Lifecycle mirrors activeTurnMessage: the composer is locked for the
  // turn's duration, so no intervening send can clobber it before the terminal/retry reads it.
  const formForActiveTurn = useRef<StructuredForm | undefined>(undefined);
  // The durable turn already settled (busy cleared, proactive flushed) on its `final` event,
  // so the trailing terminal control frame must not settle a second time. Reply-at-final
  // (§16 Md2) makes the enriched `final` the LAST meaningful event of a chat turn — the
  // runner appends it just before the job flips `done`, but the turn stream polls status on a
  // 1s cadence, so the terminal `end` frame can land up to a poll later. Without settling on
  // `final`, the composer (and a form's submit guard) stays locked in that gap and a
  // form-submit / second send issued the instant the reply renders is silently dropped
  // (`busy` still true). Settling on `final` closes that window; the terminal frame then only
  // finalizes a turn that never produced a `final` (a hard failure). Ref so the `final`
  // handler and the terminal handler — distinct callbacks — agree without a re-render.
  const turnSettledByFinal = useRef(false);

  // Reopen rehydration (#3): the loader resolved an in-flight chat_turn (`initialActiveTurnId`).
  // `activeTurnId` is already seeded to it, so useTurnStream re-attaches on the first render; here
  // we seed the REST of the live state to match an in-flight turn — register the turn id for
  // history dedupe (the persisted assistant row carries the same turn_id), lock the composer, and
  // make the live bubble the LAST item so the re-attached stream's replayed `final` paints onto it
  // (applyEvent targets the last item). Ref-guarded + run-once so StrictMode's double-invoke (and
  // any re-render) can't double-seed.
  //
  // The runner persists the assistant row (turn_id = job id) BEFORE flipping the job to `done`, so
  // a reopen inside that window loads a history row already tagged with this turn id — and a
  // proactive row (close_day) can sort AFTER it, leaving it mid-list. So we MOVE an existing
  // turn-tagged assistant row to the end (cleared to an empty bubble — the replay rebuilds it)
  // rather than appending a duplicate placeholder; only append a fresh bubble when none exists.
  // A last-item-only guard would miss the trailing-proactive case and render the reply twice.
  const rehydrated = useRef(false);
  useEffect(() => {
    if (rehydrated.current || !initialActiveTurnId) return;
    rehydrated.current = true;
    // activeTurnId is already seeded to initialActiveTurnId via useState, so useTurnStream
    // attaches on the first render — the helper must NOT re-set it here (setActive=false).
    attachLiveTurn(initialActiveTurnId, initial, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Seed the live-turn state to match an in-flight turn: register the id for history dedupe, lock
  // the composer, stash the turn's user message for the failed-retry affordance (F1), re-arm the
  // final-settle latch, and make the live bubble LAST so the re-attached stream's replayed `final`
  // paints onto it. Shared by the mount rehydrate (#3, setActive=false — activeTurnId is seeded via
  // useState) and syncThread (setActive=true — it must flip activeTurnId so useTurnStream attaches).
  // `base` is the item list to seed the bubble into (mount: `initial`; sync: the fresh thread).
  function attachLiveTurn(turnId: string, base: ChatItem[], setActive: boolean) {
    liveTurnIds.current.add(turnId);
    setBusy(true);
    busyRef.current = true;
    turnSettledByFinal.current = false;
    for (let i = base.length - 1; i >= 0; i--) {
      const it = base[i];
      if (it && it.kind === 'user') {
        activeTurnMessage.current = it.text;
        break;
      }
    }
    setItems(seedTurnBubble(base, turnId));
    if (setActive) setActiveTurnId(turnId);
  }

  // Re-sync the thread from a freshly-fetched server history (ChatPanel's visibility handler feeds
  // it GET /api/chat/history). Replacement-when-idle, deliberately NOT a row-by-row merge: the live
  // stream is authoritative for a window that owns/tails a turn, so we never touch it there. Returns
  // true when it replaced the thread (ChatPanel advances its proactive cursor on true).
  function syncThread(freshItems: ChatItem[], serverActiveTurnId: string | null): boolean {
    // This window owns/tails a turn (mid-send optimistic state, or a live-tailed turn): the live
    // stream is authoritative — never clobber it.
    if (busyRef.current || activeTurnId !== null) return false;
    // Any server-reported active turn while WE are idle means we should attach (ids are unique per
    // job; re-attaching also heals a turn a poll backstop force-settled as a false failure).
    const unknownActiveTurn = serverActiveTurnId != null;
    // No active turn AND no newer CHAT rows → nothing to do. This guard preserves a trailing
    // client-only failed-turn bubble (error + retry) and avoids pointless re-renders. Proactive
    // rows are excluded from the freshness compare on BOTH sides: the poller delivers them
    // independently (and runs first on the same visibility edge), so a just-appended proactive
    // row is the newest item in both lists — comparing full lists would read that as "no news"
    // and permanently mask older chat rows this window missed.
    const chatOnly = (list: ChatItem[]) =>
      list.filter((it) => !(it.kind === 'assistant' && it.source === 'proactive'));
    if (!unknownActiveTurn && newestCreatedAt(chatOnly(freshItems)) <= newestCreatedAt(chatOnly(items)))
      return false;
    if (serverActiveTurnId != null) {
      attachLiveTurn(serverActiveTurnId, freshItems, true);
    } else {
      setItems(freshItems);
    }
    return true;
  }

  const applyToBubble = (ev: ServerEvent) => setItems((prev) => applyEvent(prev, ev));

  const flushProactive = () => {
    if (pendingProactive.current.length === 0) return;
    const msgs = pendingProactive.current;
    pendingProactive.current = [];
    // A history-merge into the live session: route the delivered rows through
    // reconcileWithLiveTurns so a row authored by a still-live in-session turn (shared
    // turn_id with the live bubble) isn't appended a second time (D2). A row with no
    // turnId always passes through (today's proactive close_day output).
    const rows = reconcileWithLiveTurns(
      msgs.map((m) => ({
        kind: 'assistant' as const,
        text: m.content,
        toolChips: [],
        source: 'proactive' as const,
        createdAt: m.createdAt,
        ...(m.cta ? { cta: m.cta } : {}),
        ...(m.turnId ? { turnId: m.turnId } : {}),
        ...(m.form ? { form: m.form } : {}),
        ...(m.citations ? { citations: m.citations } : {}),
        ...(m.videos ? { videos: m.videos } : {}),
      })),
    );
    if (rows.length === 0) return;
    setItems((prev) => [...prev, ...rows]);
  };

  // Reset the live durable bubble to empty (Md3): a re-claim cleared the prior attempt's events
  // server-side and re-ran with fresh ids, so the turn stream rewinds + replays attempt 2 from
  // scratch. Wipe the rendered accumulation (text / tool chips / form / citations / videos /
  // cta) on the LAST assistant item — keep its identity, turnId and createdAt — so only the new
  // attempt renders. Targets the last assistant item (the live bubble, the same target
  // applyToBubble feeds); a no-op if a proactive message somehow trails it.
  const resetLiveBubble = () => {
    setItems((prev) => {
      const last = prev[prev.length - 1];
      if (!last || last.kind !== 'assistant') return prev;
      return [
        ...prev.slice(0, -1),
        {
          kind: 'assistant',
          text: '',
          toolChips: [],
          ...(last.turnId ? { turnId: last.turnId } : {}),
          ...(last.source ? { source: last.source } : {}),
          ...(last.createdAt ? { createdAt: last.createdAt } : {}),
        },
      ];
    });
  };

  // Tail the active turn via the Phase-1 useTurnStream hook (reconnect-with-cursor +
  // dedupe-by-id + unmount/visibility lifecycle — NOT a hand-rolled second consumer). Events
  // map to ServerEvents and feed applyEvent; the loop emits only
  // tool_use/tool_result/final/error (reply-at-final). The terminal control frame
  // (end/timeout/error — the server's streamTurnEvents bounds the wait with a 5-min timeout
  // frame, so this can't hang busy forever) settles the turn.
  //
  // Md3 attempt-reset (D3): on a re-claim the server emits a `reset{attempt}` frame (or a
  // reconnect's higher `hello.attempt`); the stream reader rewinds its cursor and fires
  // onReset, where we clear the live bubble so attempt 2 replays cleanly instead of stacking
  // on the stale attempt-1 render.
  // Mark the live bubble as a terminal-failed turn (F1): a `failed`/`timeout`/`error` terminal
  // means the runner persisted NO coach reply (a hard failure isn't a real reply). Clear any
  // partial render on the last assistant item and flag it `failed` + stamp the original user
  // message so the thread shows an error notice + a retry affordance that restores the text.
  // A no-op if a proactive message somehow trails the live bubble.
  const markLiveBubbleFailed = () => {
    setItems((prev) => {
      const last = prev[prev.length - 1];
      if (!last || last.kind !== 'assistant') return prev;
      return [
        ...prev.slice(0, -1),
        {
          kind: 'assistant',
          text: '',
          toolChips: [],
          failed: true,
          failedMessage: activeTurnMessage.current,
          ...(formForActiveTurn.current ? { failedForm: formForActiveTurn.current } : {}),
          ...(last.turnId ? { turnId: last.turnId } : {}),
          ...(last.createdAt ? { createdAt: last.createdAt } : {}),
        },
      ];
    });
  };

  // Settle the live durable turn: unlock the composer (busy off) and flush any proactive
  // messages buffered while it ran. Called the instant the enriched `final` reply lands (the
  // fast path that closes the final→terminal poll gap) AND again from the terminal frame
  // (idempotent). `nullTurn` nulls the active turn so useTurnStream tears the stream down —
  // done only from the terminal, so the live stream keeps reading until its own end frame
  // (settling on `final` must NOT abort the stream, or the trailing terminal would never
  // arrive to confirm/clean up). flushProactive is a no-op once drained.
  const settleLiveTurn = (nullTurn: boolean) => {
    if (nullTurn) setActiveTurnId(null);
    setBusy(false);
    busyRef.current = false;
    flushProactive();
  };

  useTurnStream(activeTurnId, {
    onEvent: (ev) => {
      const mapped = turnEventToServerEvent(ev);
      if (mapped) applyToBubble(mapped);
      // Reply-at-final: the enriched `final` is the terminal reply of a chat turn. Unlock the
      // composer the moment it renders — don't wait for the turn stream's terminal control
      // frame, which polls job status on a 1s cadence and can lag the `final` by a tick. That
      // lag is what stranded a form-submit / second send fired right as the reply appeared
      // (`busy` still true → silently dropped). Leave activeTurnId set so the stream keeps
      // reading to its own terminal (it confirms + flushes); the terminal settle is then a
      // no-op because busy is already clear.
      if (mapped?.type === 'final' && !turnSettledByFinal.current) {
        turnSettledByFinal.current = true;
        settleLiveTurn(false);
      }
    },
    onReset: () => {
      // A re-claim rewinds the attempt: the prior `final` (if any) is being replaced, so a new
      // `final` must be allowed to settle again.
      turnSettledByFinal.current = false;
      resetLiveBubble();
    },
    // A live-turn pulse (thinking/writing): stamp the working card via applyEvent.
    onActivity: (phase) => applyToBubble({ type: 'activity', phase }),
    onTerminal: (status) => {
      // A hard-failure terminal (failed/timeout/error) has no coach reply row: render the
      // failed-turn affordance instead of leaving an empty bubble. A `done` terminal whose
      // reply already settled via `final` falls through to a no-op settle. Either way unlock
      // the composer immediately — the fast path; the running-jobs poll is only the backstop.
      if (status !== 'done') markLiveBubbleFailed();
      turnSettledByFinal.current = false;
      settleLiveTurn(true);
    },
  });

  // Settle a turn whose live stream is stuck/partitioned: the running-jobs poll is the
  // authoritative backstop (D2). When it reports the chat_turn is no longer running but the
  // resumable stream never sent a terminal, ChatPanel calls this to clear busy + the active turn
  // so the composer unlocks. A no-op when no turn is active, so a spurious call can't disturb it.
  //
  // The poll saying the turn is gone with no terminal frame ever delivered is, from the user's
  // view, a failure: the turn won't produce a reply on this client. So render the same
  // failed-turn affordance (error notice + retry) as a hard terminal (F1) instead of leaving a
  // permanently-empty bubble. markLiveBubbleFailed runs BEFORE flushProactive so the flag lands
  // on the still-trailing live bubble, not behind a freshly-flushed proactive row.
  function forceSettleTurn() {
    if (!activeTurnId) return;
    // Only render the failed-turn affordance if NO coach reply landed this turn. If a `final`
    // already rendered (turnSettledByFinal), the reply is real — the running-jobs poll simply beat
    // the resumable stream's trailing terminal frame; blanking it here would turn a SUCCEEDED turn
    // into a spurious "something went wrong" + retry (the prod incident). Just clean up instead.
    if (!turnSettledByFinal.current) markLiveBubbleFailed();
    turnSettledByFinal.current = false;
    settleLiveTurn(true);
  }

  // Retry a failed durable turn (F1): drop the failed-turn bubble and return the original user
  // message text so the composer can restore it for a resend. Searches from the end for the
  // last failed assistant item (robust if a proactive message flushed in right after the
  // failed terminal and now trails it). Returns null when there's no failed turn to retry.
  // Mirrors the D2 busy-reject restore — the user re-sends from the composer (a fresh
  // ack/turn), we don't auto-resend.
  function retryFailedTurn(): string | null {
    const idx = findLastFailedIndex(items);
    if (idx === -1) return null;
    const failed = items[idx] as Extract<ChatItem, { kind: 'assistant' }>;
    // A failed FORM-answer turn: re-present the form (drop the failed bubble, re-append the form
    // as a fresh pending form) so the user re-answers via the form UI — NOT by resending the
    // serialized "Form answers:" machine text the composer-restore path would inject (the
    // JSON-gibberish bug). Same object reference, so submitForm's clear-by-identity still matches.
    const reForm = failed.failedForm;
    if (reForm) {
      setItems((prev) => {
        const i = findLastFailedIndex(prev);
        const without = i === -1 ? prev : [...prev.slice(0, i), ...prev.slice(i + 1)];
        return [...without, { kind: 'assistant', text: '', toolChips: [], form: reForm }];
      });
      return null; // composer untouched; the re-presented form drives the resubmit
    }
    const message = failed.failedMessage ?? '';
    // Drop the failed bubble regardless.
    setItems((prev) => {
      const i = findLastFailedIndex(prev);
      return i === -1 ? prev : [...prev.slice(0, i), ...prev.slice(i + 1)];
    });
    // A serialized form-answer payload with no recoverable form (the rehydrate path — historyItems
    // strips an answered form on reload, so failedForm is absent). NEVER restore it as composer
    // text: that's the JSON-gibberish the user resends. Drop the bubble and leave the composer
    // empty; the answer is already persisted, so the user continues by typing.
    if (message.startsWith(FORM_ANSWERS_PREFIX)) return null;
    return message;
  }

  // Returns 'rejected' when the coach rejected the send as busy (active close_day, or a
  // concurrent 2nd chat hit the one-active index) so the composer can restore the typed
  // text (§6.4); 'sent' otherwise (accepted turn, or a budget give-up that rendered its own
  // coach message).
  async function send(
    message: string,
    formAnswers?: FormAnswerDisplay[],
    photoIds?: string[],
    clipId?: string,
    // The originating StructuredForm when this send is a form submission (passed by submitForm),
    // else undefined. Stamped onto formForActiveTurn so a FAILED form-answer turn re-presents the
    // form on retry instead of dumping serialized text. Set on EVERY send so a plain message
    // clears any stale form from a prior turn (no cross-turn leakage).
    form?: StructuredForm,
  ): Promise<'sent' | 'rejected'> {
    if ((!message.trim() && !(photoIds && photoIds.length > 0) && !clipId) || busy) return 'sent';
    formForActiveTurn.current = form;
    const nowIso = new Date().toISOString();
    setItems((prev) => [
      ...prev,
      {
        kind: 'user',
        text: message,
        formAnswers,
        createdAt: nowIso,
        ...(photoIds && photoIds.length > 0 ? { photos: photoIds.map((id) => ({ id })) } : {}),
        // Optimistic clip bubble; ClipBubble only needs the id (mime is inferred by <video>).
        ...(clipId ? { clip: { id: clipId, mime: '' } } : {}),
      },
      { kind: 'assistant', text: '', toolChips: [], createdAt: nowIso },
    ]);
    setBusy(true);
    busyRef.current = true;
    setBusyRejected(false);
    const body = {
      message,
      formAnswers,
      ...(photoIds && photoIds.length > 0 ? { photoIds } : {}),
      ...(clipId ? { clipId } : {}),
      ...extraBody,
    };
    // The turn-ack path defers settlement (busy off + proactive flush) to the turn stream's
    // onTerminal; a rejected/errored send settles here in `finally`. Tracking it explicitly avoids
    // clearing busy the moment send() returns while the turn is still streaming.
    let deferToTurnStream = false;
    // The send outcome the caller acts on: 'rejected' (busy) → restore the typed text.
    let outcome: 'sent' | 'rejected' = 'sent';
    try {
      // A lost ack re-attaches by requestId (the ack route dedups server-side), so sendChat's one
      // network-error retry is safe and avoids a spurious 409 busy on the user's own in-flight turn
      // (§16 m7).
      const ack = await sendChat(body);
      if (ack.kind === 'turn') {
        // Ack {turnId}: tag the live bubble with the turn id so a later history refresh dedupes
        // the persisted row, then hand off to useTurnStream (which settles via onTerminal). Don't
        // clear busy here — the turn is still streaming.
        const { turnId } = ack;
        liveTurnIds.current.add(turnId);
        // A fresh turn: its `final` hasn't landed yet, so re-arm the final-settle latch (a
        // prior turn left it true after settling).
        turnSettledByFinal.current = false;
        // Stash the original message for the failed-terminal retry affordance (F1).
        activeTurnMessage.current = message;
        setItems((prev) => {
          const last = prev[prev.length - 1];
          if (!last || last.kind !== 'assistant') return prev;
          return [...prev.slice(0, -1), { ...last, turnId }];
        });
        setActiveTurnId(turnId);
        deferToTurnStream = true;
      } else if (ack.kind === 'rejected-budget') {
        // Budget give-up: render `message` as the coach reply on the placeholder bubble,
        // matching the in-loop budget UX (a graceful `final`, not an error).
        applyToBubble({ type: 'final', text: ack.message });
      } else {
        // rejected-busy (409): the coach is mid-close_day or a concurrent chat won the
        // one-active index. Surface the transient flag, drop the empty placeholder bubble,
        // and signal 'rejected' so the composer restores the user's typed text (§6.4).
        setBusyRejected(true);
        outcome = 'rejected';
        setItems((prev) => {
          const last = prev[prev.length - 1];
          return last && last.kind === 'assistant' && !last.text.trim() && last.toolChips.length === 0
            ? prev.slice(0, -1)
            : prev;
        });
      }
    } catch (e) {
      // Don't surface the raw technical error to the user — log it, show friendly copy.
      console.error('chat stream failed', e);
      const note = CHAT_STREAM_ERROR_TEXT;
      setItems((prev) => {
        const last = prev[prev.length - 1];
        if (!last || last.kind !== 'assistant') return prev;
        // The reply lands only on `final`, so a failure before it leaves `text` empty —
        // show just the error note (nothing was streamed to salvage).
        const text = last.text.trim() ? `${last.text}\n\n${note}` : note;
        return [...prev.slice(0, -1), { ...last, text }];
      });
    } finally {
      if (!deferToTurnStream) {
        setBusy(false);
        busyRef.current = false;
        flushProactive();
      }
    }
    return outcome;
  }

  // Fire the coach-opens comeback turn. The opener is a BACKGROUND turn that serializes behind
  // any active turn SERVER-SIDE (findActiveComebackJob + the advisory-lock dedup), so it must NOT
  // be gated on busyRef here. A reopen that rehydrates an in-flight chat_turn sets busyRef=true
  // (the hook's rehydration effect runs before ChatPanel's reconcile effect); gating here would
  // silently drop the opener — and the ?reconcile param is already stripped, so it would never
  // re-fire. Fire-and-forget the ack: the running-jobs poll lights the bottom strip, and the
  // proactive poller delivers the opener message (with its form) on completion. No in-bubble
  // placeholder / tail — this is a background turn (spec §10), not a live-tailed one.
  async function runReconcile(resume = false) {
    await ackReconcile(resume).catch(() => {});
  }

  function submitForm(
    answers: Record<string, { value: unknown; note?: string }>,
    form: StructuredForm,
    photoIds?: string[],
  ) {
    // Mirror send()'s guard: if a turn is in flight, send() would early-return, so
    // clearing the form here would discard the answer with no way to re-submit.
    if (busy) return;
    // Nothing to submit (every question skipped, no photo attached): send() would
    // early-return, so clearing the form here would make it vanish with no reply.
    // Keep it standing so the user can still answer or attach.
    const hasAnswers = Object.keys(answers).length > 0;
    if (!hasAnswers && !(photoIds && photoIds.length > 0)) return;
    // Once answered, the form must stop rendering — otherwise it lingers next to the
    // submitted answer card. Clear it on its originating assistant item, matched by
    // object identity (each turn's form is a distinct reference).
    setItems((prev) =>
      prev.map((it) =>
        it.kind === 'assistant' && it.form === form ? { ...it, form: undefined } : it,
      ),
    );
    // The serialized text is what the LLM receives; buildFormAnswers resolves
    // Polish labels for the friendly display card only. A photo-only form (no text
    // answers, just attached photos) sends an empty message + photoIds, exactly like
    // a photo-only composer message.
    send(
      hasAnswers ? serializeAnswersText(answers, form) : '',
      hasAnswers ? buildFormAnswers(answers, form) : undefined,
      photoIds,
      undefined,
      // Carry the form so a failed form-answer turn can re-present it on retry (vs. restoring
      // serialized "Form answers:" machine text to the composer).
      form,
    );
  }

  function appendProactive(msgs: ProactiveMessage[]) {
    if (msgs.length === 0) return;
    pendingProactive.current.push(...msgs);
    if (!busyRef.current) flushProactive();
  }

  // Reconcile-by-turn_id: drop any item whose turn_id is a live, in-session turn so the live
  // final (rendered from the turn stream, bubble tagged with turnId) and the persisted
  // assistant `chat_messages` row (which carries the same turn_id) don't both render. A
  // history refresh — a page-load merge of persisted rows, or the proactive poller — feeds
  // its rows through this before appending. Items without a turnId (proactive, pre-durable
  // history) always pass through. Today the only in-session refresh is the
  // proactive poller (source='proactive', no turn_id), so this is a defensive no-op there;
  // it becomes load-bearing once a history-merge path surfaces assistant rows with turn_id.
  function reconcileWithLiveTurns(rows: ChatItem[]): ChatItem[] {
    if (liveTurnIds.current.size === 0) return rows;
    return rows.filter(
      (r) => !(r.kind === 'assistant' && r.turnId !== undefined && liveTurnIds.current.has(r.turnId)),
    );
  }

  return {
    items,
    busy,
    busyRejected,
    // True while a chat turn is being tailed. ChatPanel uses this to decide when the running-jobs
    // poll is the authoritative composer lock vs. the stream's own `busy`.
    durableTurnActive: activeTurnId !== null,
    // The id of the turn currently being tailed, or null. ChatPanel keys its poll-backstop
    // on this (turn IDENTITY, not just the boolean) so per-turn backstop state resets cleanly
    // across turns — a stale latch must not force-fail the NEXT turn before the poll observes it.
    activeTurnId,
    send,
    submitForm,
    appendProactive,
    runReconcile,
    reconcileWithLiveTurns,
    forceSettleTurn,
    retryFailedTurn,
    syncThread,
  };
}
