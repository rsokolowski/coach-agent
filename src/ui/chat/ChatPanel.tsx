'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ChatThread } from './ChatThread';
import { ChatComposer } from './ChatComposer';
import { Button } from '@/components/ui/button';
import { ChevronDown } from 'lucide-react';
import type { PinnedFormHandle } from './StructuredForm';
import { useChatStream, newestCreatedAt, type ProactiveMessage } from './useChatStream';
import { useStickToBottom, lastMessageSignal } from './useStickToBottom';
import { useRunningJobs, isBackgroundJob } from '@/ui/jobs/useRunningJobs';
import { jobLabel, queueLabel } from '@/ui/jobs/jobLabels';
import type { ChatItem } from './chatClient';
import { chatItemsFromRows, type ChatHistoryRow } from './historyItems';
import type { ChatMessageMetadata } from '@/server/agent/types';

// Grace window before the running-jobs poll force-settles a live turn. The resumable turn stream
// is the authority and self-heals (reconnect-with-cursor) to deliver the trailing terminal/final;
// the poll can momentarily beat it — a job that just flipped done, or a transient empty poll while
// the turn is still running. Forcing a failure immediately turned a SUCCEEDED long turn into a
// spurious "something went wrong" + retry (the prod incident). Waiting a few seconds lets the
// stream win; a poll re-reporting running, or the stream settling, cancels the pending backstop.
const BACKSTOP_SETTLE_GRACE_MS = 6000;

export function ChatPanel({
  initial,
  initialPrefill,
  hasActiveGoal = true,
  clearedUnread = false,
  vapidPublicKey = '',
  notifyMuted = false,
  initialActiveTurnId,
  pollMs,
  idlePollMs,
  backstopGraceMs,
}: {
  initial: ChatItem[];
  initialPrefill?: string;
  hasActiveGoal?: boolean;
  clearedUnread?: boolean;
  // Passed from the server page (getVapidPublicKey() ?? ''); forwarded to the notifications
  // CtaCard, which treats '' as "not configured → render nothing".
  vapidPublicKey?: string;
  // Server-computed isNotifyPromptMuted(userId); forwarded to CtaCard so a muted notify message
  // self-suppresses on reload (its metadata still carries the cta).
  notifyMuted?: boolean;
  // The user's own in-flight chat_turn id, resolved by the page loader on reopen. Seeds
  // useChatStream so the resumable stream re-attaches + the in-bubble working card renders instead
  // of a bare, lost-looking user message (#3). Undefined on a normal load.
  initialActiveTurnId?: string;
  // Override the running-jobs poll cadence (tests drive a fast poll). Defaults to the hook's.
  pollMs?: number;
  idlePollMs?: number;
  // Override the poll-backstop grace window (tests drive a short one). Defaults to the constant.
  backstopGraceMs?: number;
}) {
  const t = useTranslations('Chat');
  const router = useRouter();
  const {
    items,
    busy,
    busyRejected,
    activeTurnId,
    send,
    submitForm,
    appendProactive,
    runReconcile,
    forceSettleTurn,
    retryFailedTurn,
    syncThread,
  } = useChatStream(initial, undefined, { initialActiveTurnId });
  const { jobs: runningJobs, refetch: refetchRunningJobs } = useRunningJobs(pollMs, idlePollMs);
  // "Working" (the pill + the proactive working→idle edge) tracks coach jobs that deliver
  // their reply through the proactive poller: close_day, and the background comeback opener
  // (comeback_turn, #5). Its working→idle edge fires fetchNewProactive so the opener message
  // (with its form) appears the moment the job finishes. A chat_turn's reply lands on the live
  // stream, not a proactive message, so it's excluded here — its only role is the composer lock.
  const working = runningJobs.some((j) => isBackgroundJob(j.type));
  // The user's in-flight chat turn per the authoritative running-jobs poll. This is the
  // composer-lock BACKSTOP (D2): even if the live stream is stuck/partitioned (no terminal
  // frame), the poll clearing this unlocks the composer.
  const chatTurnRunning = runningJobs.some((j) => j.type === 'chat_turn');
  // The composer's send lock. Fast path: the stream's own `busy` (locks instantly on send).
  // Backstop: `chatTurnRunning` from the poll (authoritative — keeps it locked across
  // reloads/tabs, and the backstop effect below clears a stuck `busy` once the poll says the turn
  // is gone). A stuck stream can never hold the lock past the poll clearing the chat_turn.
  const composerLocked = busy || chatTurnRunning;
  // The pending structured form (B1): the last item is a non-failed assistant item carrying a
  // `form`, and the stream isn't busy. Answering appends a user item, so an answered form is
  // never last → never pending; only one form is ever pending. Its action moves to the footer
  // (B2): the inline submit button is hidden and StructuredForm reports its handle here (B3).
  const lastItem = items[items.length - 1];
  const pendingFormIndex =
    !composerLocked && lastItem?.kind === 'assistant' && !lastItem.failed && lastItem.form
      ? items.length - 1
      : undefined;
  // The bottom strip is the BACKGROUND-activity indicator (not a duplicate of the in-bubble
  // card): only the genuinely-backgrounded coach jobs (close_day + the comeback opener) that
  // are actively RUNNING, each with a neutral per-job label. A chat_turn is shown ONLY in the
  // in-bubble card, never here. `pending` (queued-not-claimed) jobs are excluded — the queue
  // list is a separate surface (Task 5).
  const backgroundJobs = runningJobs.filter(
    (j) => isBackgroundJob(j.type) && j.status === 'running',
  );
  // The queue (Task 5): background coach jobs that are QUEUED (pending — serialized behind a
  // running turn for this user), shown above the composer as neutral noun-style labels. A job is
  // in exactly one bottom surface: `running` → the strip above, `pending` → this list. Only
  // close_day/comeback_turn ever reach here as pending (chat_turn is the live in-bubble turn).
  const queued = runningJobs.filter(
    (j) => isBackgroundJob(j.type) && j.status === 'pending',
  );
  // The in-bubble working card's pre-activity label: the "reading" phase, shown until the first
  // provider pulse arrives (after which Message's activity phases take over). The background
  // strip/queue keep using jobLabel — this is only the in-bubble card.
  const chatTurnLabel = t('workingReading');
  const prevWorking = useRef(false);
  // Seed from the newest loaded message, not the client clock — clock skew vs the
  // DB's created_at would either drop or duplicate proactive messages.
  const lastSeenRef = useRef(
    initial[initial.length - 1]?.createdAt ?? new Date().toISOString(),
  );
  const [draft, setDraft] = useState<string>(initialPrefill ?? '');
  // The pinned form's reported submit handle (B3) and the "write a free-text message instead"
  // toggle (B2, default collapsed). onPinnedFormChange is stable so StructuredForm's report
  // effect only fires on real canSubmit/uploading/pinned changes (not every parent render).
  const [pinnedFormHandle, setPinnedFormHandle] = useState<PinnedFormHandle | null>(null);
  const [writeInstead, setWriteInstead] = useState(false);
  const onPinnedFormChange = useCallback((h: PinnedFormHandle | null) => setPinnedFormHandle(h), []);
  const scrollRef = useRef<HTMLDivElement>(null);
  // The measured content wrapper inside the scroll container. The stick-to-bottom hook observes
  // it (scrollHeight growth from async media / new messages) alongside the container itself
  // (clientHeight shrink when the form footer / job strip appears below the thread).
  const contentRef = useRef<HTMLDivElement>(null);
  // Both the working→idle edge and the visibilitychange listener call
  // fetchNewProactive; without this guard two overlapping calls would read the
  // same lastSeenRef cursor (it only advances after the awaited fetch) and append
  // the same messages twice (appendProactive does not dedup).
  const proactiveInFlight = useRef(false);
  // Guards the visibility-driven history re-sync the same way proactiveInFlight guards the poller,
  // so overlapping visibility edges don't fire two concurrent /api/chat/history fetches.
  const syncInFlight = useRef(false);

  // The /today comeback banner links here with ?reconcile=1 (generic comeback) or
  // ?reconcile=resume (user switched back to a long-paused goal → goal-aware opener);
  // fire the coach-opens turn once, then strip the param so a reload/back doesn't re-fire it.
  const reconcileFired = useRef(false);
  useEffect(() => {
    if (reconcileFired.current) return;
    const params = new URLSearchParams(window.location.search);
    const reconcile = params.get('reconcile');
    if (reconcile !== '1' && reconcile !== 'resume') return;
    reconcileFired.current = true;
    params.delete('reconcile');
    const qs = params.toString();
    window.history.replaceState(null, '', qs ? `/chat?${qs}` : '/chat');
    // Poke the running-jobs poll the instant the reconcile ack commits the (pending)
    // comeback_turn. Without this, useRunningJobs' first mount poll usually races AHEAD of the
    // ack's enqueue, sees no job, and backs off to idlePollMs (20 s). A real opener enqueues +
    // runs + completes inside that 20 s window, so the poll never observes working=true → the
    // working→idle edge never fires → the opener (and the background strip) never appear until a
    // manual reload / tab-visibility toggle. The refetch forces an immediate tick that catches
    // the just-committed pending job, re-entering fast cadence so the edge delivers reliably.
    void runReconcile(reconcile === 'resume').then(() => {
      refetchRunningJobs();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The unread-chat badge is rendered by the shared AppLayout (a server component).
  // Opening /chat already marked proactive messages read server-side, but Next's
  // partial rendering reuses the shared layout on client navigation, so its badge
  // would stay stale. When the page tells us it just cleared something, re-run the
  // layout once via router.refresh() so the badge clears. The ref guard keeps this
  // to a single refresh (e.g. under StrictMode's double-invoke).
  const badgeRefreshed = useRef(false);
  useEffect(() => {
    if (badgeRefreshed.current) return;
    badgeRefreshed.current = true;
    if (clearedUnread) router.refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the thread pinned to the bottom: jump on every new message AND re-pin through async
  // media loads + below-thread layout shifts that the old items-only effect silently
  // under-scrolled past — except when the reply lands, which aligns the reply's top instead.
  // See useStickToBottom.
  useStickToBottom(scrollRef, contentRef, items, lastMessageSignal(items));

  const fetchNewProactive = useCallback(async () => {
    if (proactiveInFlight.current) return;
    proactiveInFlight.current = true;
    try {
      const resp = await fetch(
        `/api/chat/proactive?after=${encodeURIComponent(lastSeenRef.current)}`,
      );
      if (!resp.ok) return;
      const data = (await resp.json()) as {
        messages?: {
          content: string;
          createdAt: string;
          metadata?: Pick<ChatMessageMetadata, 'cta' | 'form' | 'citations' | 'videos'>;
          turnId?: string;
        }[];
      };
      const msgs: ProactiveMessage[] = (data.messages ?? []).map((m) => ({
        content: m.content,
        createdAt: m.createdAt,
        // Flatten the CTA off the row's metadata so the live-rendered item carries it,
        // just like the history-reload path (historyItems.ts). The card self-gates on
        // device capability, so always forward it.
        ...(m.metadata?.cta ? { cta: m.metadata.cta } : {}),
        // Forward the turn_id so a proactive row authored by a still-live in-session turn
        // (close_day onto the unified turn) reconciles against the live bubble instead of
        // rendering a duplicate (D2 — appendProactive → flushProactive → reconcileWithLiveTurns).
        ...(m.turnId ? { turnId: m.turnId } : {}),
        // Flatten the form/media off the row's metadata so the BACKGROUND comeback opener (#5),
        // delivered through this poller, renders its quick-answer StructuredForm + media live —
        // matching the history-reload path. Omitted when the row carries none.
        ...(m.metadata?.form ? { form: m.metadata.form } : {}),
        ...(m.metadata?.citations ? { citations: m.metadata.citations } : {}),
        ...(m.metadata?.videos ? { videos: m.metadata.videos } : {}),
      }));
      if (msgs.length > 0) {
        appendProactive(msgs);
        lastSeenRef.current = msgs[msgs.length - 1]!.createdAt;
      }
    } catch {
      /* next trigger will retry */
    } finally {
      proactiveInFlight.current = false;
    }
  }, [appendProactive]);

  // Re-sync the thread from the server on return-to-visible (fires alongside fetchNewProactive in
  // the visibilitychange effect below). A window that isn't the one that ran the last turn — a
  // second PWA window, a tab beside the installed PWA — loaded history once at mount and otherwise
  // never re-fetches it, so it goes permanently stale (missing the user's just-sent message, the
  // working card, and the coach reply). syncThread replaces the thread only when this window is idle
  // and the server has newer rows (or an active turn to attach); on !ok or throw we swallow and let
  // the next visibility edge retry. Advancing lastSeenRef on a real replace stops the proactive
  // poller from re-appending rows the replaced history already contains.
  const syncHistory = useCallback(async () => {
    if (syncInFlight.current) return;
    syncInFlight.current = true;
    try {
      const resp = await fetch('/api/chat/history');
      if (!resp.ok) return;
      const data = (await resp.json()) as {
        messages?: (Omit<ChatHistoryRow, 'createdAt'> & { createdAt: string })[];
        activeTurnId?: string | null;
      };
      const freshItems = chatItemsFromRows(data.messages ?? []);
      const replaced = syncThread(freshItems, data.activeTurnId ?? null);
      if (replaced) {
        // Only advance forward — the cursor may already be past a re-synced thread's newest row.
        const newest = newestCreatedAt(freshItems);
        if (newest && newest > lastSeenRef.current) lastSeenRef.current = newest;
      }
    } catch {
      /* next visibility edge will retry */
    } finally {
      syncInFlight.current = false;
    }
  }, [syncThread]);

  // Edge trigger: a job finished (working → idle) while the tab was visible.
  useEffect(() => {
    if (prevWorking.current && !working) void fetchNewProactive();
    prevWorking.current = working;
  }, [working, fetchNewProactive]);

  // Composer-lock backstop (D2): the running-jobs poll is the AUTHORITATIVE signal that the
  // user's durable chat turn finished. The live stream's terminal is the fast path; if it's
  // stuck/partitioned (no terminal frame), `busy` would lock the composer forever. Once the
  // poll has seen the chat_turn running (`pollSawChatTurn`) and then reports it gone, settle
  // the stuck turn so the composer unlocks. Keyed on `activeTurnId` so it only fires while a turn
  // is active and resets cleanly per turn.
  // `pollSawChatTurn` latches true once the poll has observed the CURRENT turn running; it gates the
  // backstop so it never force-fails a turn the poll hasn't confirmed yet (the pre-first-poll
  // window). `watchedTurn` is the turn identity the per-turn state belongs to — when activeTurnId
  // changes (new turn, or settled to null) the latch + any armed timer are stale and must reset, or
  // a leftover latch/timer from turn N would force-fail turn N+1 before its poll arrives.
  const pollSawChatTurn = useRef(false);
  const watchedTurn = useRef<string | null>(null);
  // Read forceSettleTurn through a ref so the backstop effect doesn't list it as a dep (it's a fresh
  // closure each render — listing it would reset the grace timer on every render). The ref is
  // updated in an effect (not during render) to satisfy react-hooks/refs.
  const forceSettleTurnRef = useRef(forceSettleTurn);
  useEffect(() => {
    forceSettleTurnRef.current = forceSettleTurn;
  });
  const backstopTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    // Turn identity changed (new turn started, or the turn settled to null): the latch + any timer
    // armed for the prior turn are stale. Reset so the backstop re-qualifies for the new turn.
    if (activeTurnId !== watchedTurn.current) {
      watchedTurn.current = activeTurnId;
      pollSawChatTurn.current = false;
      if (backstopTimer.current) {
        clearTimeout(backstopTimer.current);
        backstopTimer.current = undefined;
      }
    }
    if (!activeTurnId) return; // no active durable turn → nothing to backstop
    if (chatTurnRunning) {
      pollSawChatTurn.current = true; // the poll has now confirmed THIS turn running
      // The poll re-reports the turn running → any pending "gone" was a blip; cancel the backstop.
      if (backstopTimer.current) {
        clearTimeout(backstopTimer.current);
        backstopTimer.current = undefined;
      }
      return;
    }
    // Poll reports no running chat_turn. Only meaningful once the poll has actually SEEN this turn
    // running (pollSawChatTurn) — otherwise it's the pre-first-poll window (a just-sent turn the
    // idle-cadence poll hasn't caught yet) and force-failing would re-create the prod incident.
    if (pollSawChatTurn.current) {
      // Don't force-fail immediately — give the resumable stream a grace window to deliver its
      // terminal/final (it can lag the poll). If the stream settles first, activeTurnId flips and
      // this effect re-runs into the reset branch, cancelling the timer.
      if (!backstopTimer.current) {
        backstopTimer.current = setTimeout(() => {
          backstopTimer.current = undefined;
          pollSawChatTurn.current = false;
          forceSettleTurnRef.current();
        }, backstopGraceMs ?? BACKSTOP_SETTLE_GRACE_MS);
      }
    } else if (backstopTimer.current) {
      clearTimeout(backstopTimer.current);
      backstopTimer.current = undefined;
    }
  }, [chatTurnRunning, activeTurnId, backstopGraceMs]);
  // Clear a pending backstop timer on unmount (the effect above only clears it on dep changes).
  useEffect(() => () => clearTimeout(backstopTimer.current), []);

  // Level trigger: a job that started AND finished while the tab was hidden never
  // produced a visible working→idle transition, so catch up on return-to-visible.
  // The `after` cursor makes a redundant call cheap.
  // syncHistory runs strictly AFTER the proactive fetch, never concurrently: the history payload
  // has no source filter, so an unread proactive row appears in BOTH responses. Sequencing makes
  // the outcome deterministic — the proactive append lands (and marks read) first, then the
  // history replace supersedes it with a thread that contains the row exactly once. Fired
  // concurrently, a proactive append resolving after the replace would re-append a row the
  // replaced thread already contains (an intermittent double-render).
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      void fetchNewProactive().then(() => syncHistory());
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [fetchNewProactive, syncHistory]);

  // Collapse the free-text toggle whenever the pending form changes (appears, resolves, or a new
  // one takes its place), so each form opens collapsed. Adjusting state during render is React's
  // recommended alternative to a reset effect.
  const [prevPendingFormIndex, setPrevPendingFormIndex] = useState(pendingFormIndex);
  if (prevPendingFormIndex !== pendingFormIndex) {
    setPrevPendingFormIndex(pendingFormIndex);
    setWriteInstead(false);
  }

  const composer = (
    <ChatComposer
      draft={draft}
      onDraftChange={setDraft}
      busy={composerLocked}
      // Onboarding (no goal yet): a goal-oriented prompt so the user knows to describe their
      // goal here. When busy, ChatComposer's "trainer responds" placeholder overrides this.
      placeholder={hasActiveGoal ? undefined : t('placeholderOnboarding')}
      onSend={(message, photoIds, clipId) => {
        // Optimistically clear for a snappy input; restore on a busy reject so the typed
        // text is never lost (§6.4 — don't drop it until an ack/turn is in hand).
        setDraft('');
        void send(message, undefined, photoIds, clipId).then((outcome) => {
          if (outcome === 'rejected') setDraft(message);
        });
      }}
    />
  );

  return (
    <div className="flex flex-col h-[calc(100dvh-10rem)]">
      <div ref={scrollRef} className="flex-1 overflow-y-auto flex flex-col">
        <div ref={contentRef} className="flex flex-1 flex-col gap-3 pb-3">
        {items.length === 0 && !hasActiveGoal && (
          <div className="m-auto max-w-sm rounded-2xl border border-sky-500/20 bg-sky-500/5 p-5 flex flex-col gap-3 text-center">
            <p className="text-base font-semibold">{t('welcomeTitle')}</p>
            <p className="text-sm text-neutral-300">{t('welcomeBody')}</p>
            <div className="flex flex-col gap-2">
              {(['exampleGoal1', 'exampleGoal2', 'exampleGoal3', 'exampleGoal4'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => void send(t(k))}
                  className="rounded-full border border-neutral-700 bg-neutral-900 px-3 py-1.5 text-sm text-neutral-200 hover:bg-neutral-800"
                >
                  {t(k)}
                </button>
              ))}
            </div>
          </div>
        )}
        <ChatThread
          items={items}
          busy={busy}
          onSubmitForm={submitForm}
          onRetry={() => {
            // Restore the failed turn's original message to the composer so the user resends
            // it (a fresh ack/turn) — the retry-preserves-text mechanism (F1, mirrors §6.4).
            const message = retryFailedTurn();
            if (message !== null) setDraft(message);
          }}
          vapidPublicKey={vapidPublicKey}
          notifyMuted={notifyMuted}
          workingLabel={chatTurnLabel}
          pinnedFormIndex={pendingFormIndex}
          onPinnedFormChange={onPinnedFormChange}
        />
        </div>
      </div>
      {backgroundJobs.length > 0 && (
        <div className="flex flex-col gap-0.5 pb-1">
          {backgroundJobs.map((job) => (
            <p key={job.id} className="text-xs italic text-neutral-400 pl-1 animate-pulse">
              {jobLabel(job, t)}
            </p>
          ))}
        </div>
      )}
      {queued.length > 0 && (
        <div className="flex flex-col gap-0.5 pb-1">
          <p className="text-xs text-neutral-500 pl-1">{t('queueHeading')}</p>
          <ul className="flex flex-col gap-0.5">
            {queued.map((job) => (
              <li key={job.id} className="text-xs text-neutral-400 pl-1">
                {queueLabel(job, t)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {busyRejected && !composerLocked && (
        // The coach rejected this send as busy (active close_day, or a concurrent chat won
        // the one-active turn). Surface a transient notice; the composer is re-enabled so the
        // user can retry — and the typed text was restored (see onSend below, §6.4).
        <p className="text-xs text-amber-400/80 pl-1 pb-1">{t('trainerBusy')}</p>
      )}
      {pendingFormIndex !== undefined && (
        // Pinned form footer (B2): the form's fields still render inline in the thread; only the
        // ACTION moves here. The primary full-width button submits the form via the reported
        // handle (disabled until it can submit / while a photo uploads — mirrors the inline
        // button). The "napisz wiadomość" toggle reveals the composer (below) for a free-text
        // answer (which also resolves the form — its user item makes the form no longer pending).
        <div className="flex flex-col gap-2 border-t border-neutral-800 pt-2">
          <Button
            type="button"
            onClick={() => pinnedFormHandle?.submit()}
            disabled={!pinnedFormHandle || !pinnedFormHandle.canSubmit || pinnedFormHandle.uploading}
            className="w-full"
          >
            {t('submit')}
          </Button>
          <button
            type="button"
            onClick={() => setWriteInstead((v) => !v)}
            aria-expanded={writeInstead}
            className="flex items-center justify-center gap-1 self-center text-xs text-sky-400"
          >
            {t('formWriteInstead')}
            <ChevronDown
              className={`size-3 transition-transform ${writeInstead ? 'rotate-180' : ''}`}
              aria-hidden
            />
          </button>
        </div>
      )}
      {/* The composer is ALWAYS mounted (never conditionally rendered): it owns photo/clip
          attachment state AND registers a window-level file drag/drop guard (unmounting it would
          drop a half-attached photo and re-expose the tab to a stray file-drop navigation). While
          a form is pending we only HIDE it until the "napisz wiadomość" toggle opens it. */}
      <div hidden={pendingFormIndex !== undefined && !writeInstead}>{composer}</div>
    </div>
  );
}
