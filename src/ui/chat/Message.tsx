import { memo, useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import { cn } from '@/lib/utils';
import { useTranslations } from 'next-intl';
import { ToolUseChip } from './ToolUseChip';
import type { ToolChip } from './chatClient';
import { CitationsFooter } from './CitationsFooter';
import { PhotoGrid } from './PhotoGrid';
import { formatTimeHM } from './timeFormat';
import type { Citation, FormAnswerDisplay, InlineVideoRef, InlineFrameRef } from '@/server/agent/types';
import { ExerciseVideoToggle } from '@/ui/video/ExerciseVideoToggle';
import { VideoFallbackList } from '@/ui/video/VideoFallbackList';
import { InlineFrameToggle } from '@/ui/clips/InlineFrameToggle';
import { FrameFallbackList } from '@/ui/clips/FrameFallbackList';
import { ClipBubble } from '@/ui/clips/ClipBubble';

// Older production replies leaked internal plan-item UUIDs as "[b3e8bc8e-…]" asides.
// The system prompt now forbids them, but stored history still contains them — scrub
// bracketed UUID groups at render time as a backstop.
const BRACKETED_UUIDS =
  /\s*\[[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\s*,\s*[0-9a-f-]{36})*\]/gi;

// The model sometimes runs two technique links together — `[A](#video:a)[B](#video:b)`.
// CommonMark parses the first and spills the second's `](#video:b)` as literal text. Insert
// a space between a closing `)` and an immediately-following `[label](#video:` so each is a
// standalone inline link. Narrow on purpose: only `#video:` adjacency, never general prose.
const ADJACENT_VIDEO_LINKS = /\)(\[[^\]]*\]\(#video:)/g;

// A slug counts as "inlined" (hidden from the fallback list) only when its link is
// well-formed: a non-empty, bracket-balanced label feeding a `#video:slug` destination —
// inline `[label](#video:slug)` or reference-style `[ref]: #video:slug`. A malformed inline
// link (e.g. nested brackets in the label) fails react-markdown's parse, so it must NOT be
// counted here — otherwise the video would vanish from both the inline render and the
// fallback list. The reference-style alternative has no label to balance.
const INLINED_VIDEO_SLUG = /\[[^[\]]+\]\(#video:([a-z0-9-]+)\)|\]:\s*#video:([a-z0-9-]+)/g;

// A highlight-frame id counts as "inlined" (hidden from the fallback list) only when a
// well-formed, non-empty, bracket-balanced label feeds a `#frame:<uuid>` destination. Mirrors
// INLINED_VIDEO_SLUG; ids are photo UUIDs (hex + dashes), so the capture is `[0-9a-f-]+`.
const INLINED_FRAME_ID = /\[[^[\]]+\]\(#frame:([0-9a-f-]+)\)|\]:\s*#frame:([0-9a-f-]+)/g;

function displayValue(value: unknown, yes: string, no: string): string {
  if (Array.isArray(value)) return value.map((v) => displayValue(v, yes, no)).join(', ');
  if (typeof value === 'boolean') return value ? yes : no;
  return String(value);
}

// Working-card timing (exported for the Message tests). A pulse counts as "alive" (faster,
// brighter dots) while it's fresher than this; the escalating wait hints fire at 20s / 60s.
export const ACTIVITY_ALIVE_MS = 6_000;
export const SLOW_HINT_1_MS = 20_000;
export const SLOW_HINT_2_MS = 60_000;


// `streaming` is trustworthy only on the live working card. Even there, only the NEWEST chip
// can spin: earlier chips are a quiet done-trace, and a not-yet-settled last chip is the one
// tool still running. History/settled cards pass no `streaming`, so nothing spins forever.
function ToolChips({ chips, streaming = false }: { chips: ToolChip[]; streaming?: boolean }) {
  if (chips.length === 0) return null;
  return (
    <div className="-mt-0.5 mb-1 flex flex-wrap">
      {chips.map((c, i) => (
        <ToolUseChip
          key={`${c.name}-${i}`}
          name={c.name}
          running={streaming && i === chips.length - 1 && !c.settled}
        />
      ))}
    </div>
  );
}

// Memoized: ChatPanel re-renders on every SSE delta, and assistant bubbles run
// a full markdown parse — without memo all ~40 history bubbles re-parse per delta.
export const Message = memo(function Message({
  role,
  text,
  streaming = false,
  toolChips,
  source = 'chat',
  citations,
  formAnswers,
  exerciseName,
  photos,
  createdAt,
  videos,
  frames,
  clip,
  workingLabel,
  activity,
}: {
  role: 'user' | 'assistant';
  text: string;
  streaming?: boolean;
  toolChips?: ToolChip[];
  source?: 'chat' | 'proactive';
  citations?: Citation[];
  formAnswers?: FormAnswerDisplay[];
  exerciseName?: string;
  photos?: { id: string }[];
  createdAt?: string;
  videos?: InlineVideoRef[];
  frames?: InlineFrameRef[];
  clip?: { id: string; mime: string };
  // Neutral label for the live working card (the chat reply). Falls back to t('trainerWorking').
  workingLabel?: string;
  // Live turn pulse: the phase the coach is in (thinking vs writing) + client-receipt time of
  // the last pulse. Drives the phase label and the "alive" dot animation. Absent → reading copy.
  activity?: { phase: 'thinking' | 'writing'; at: string };
}) {
  const t = useTranslations('Chat');
  const isUser = role === 'user';
  const isProactive = !isUser && source === 'proactive';
  const chips = toolChips ?? [];

  // Inline technique videos: the trainer authors each fetched exercise as [label](#video:<slug>);
  // resolve the sentinel against the videos[] that ships with the message (no round-trip). A slug
  // with no collected video renders as plain text. Videos not linked inline drop to a fallback list.
  // The pre-scan must mark a slug "inlined" for exactly the cases renderAnchor will turn into a
  // toggle — a WELL-FORMED markdown link destination, whether inline `[label](#video:slug)` or
  // reference-style `[ref]: #video:slug`. Requiring a balanced, non-empty inline label (and not
  // a bare-prose `#video:slug` mention) keeps: a reference-style link isn't double-shown, a bare
  // mention isn't hidden, and a malformed inline link (which react-markdown won't parse) still
  // falls back to the video list instead of vanishing.
  const videoList = videos ?? [];
  const videoBySlug = new Map(videoList.map((v) => [v.slug, v] as const));
  // Pre-scan the NORMALISED text (run-together links split apart) so adjacency-fixed links
  // are counted, and require a well-formed link so a malformed one still falls back.
  const normalizedText = text.replace(ADJACENT_VIDEO_LINKS, ') $1');
  const inlinedSlugs = new Set<string>();
  for (const m of normalizedText.matchAll(INLINED_VIDEO_SLUG)) inlinedSlugs.add((m[1] ?? m[2])!);
  const fallbackVideos = videoList.filter((v) => !inlinedSlugs.has(v.slug));

  // Inline highlight frames: the trainer authors each as [label](#frame:<photoId>); resolve the
  // sentinel against the frames[] that ships with the message. Same lifecycle as videos — an
  // unknown id renders as plain text (the label), and a frame not linked inline drops to the
  // FrameFallbackList. The pre-scan mirrors the video one (well-formed inline or reference link).
  const frameList = frames ?? [];
  const frameById = new Map(frameList.map((f) => [f.id, f] as const));
  const inlinedFrameIds = new Set<string>();
  for (const m of normalizedText.matchAll(INLINED_FRAME_ID)) inlinedFrameIds.add((m[1] ?? m[2])!);
  const fallbackFrames = frameList.filter((f) => !inlinedFrameIds.has(f.id));
  const renderAnchor: Components['a'] = ({ href, children }) => {
    const fm = typeof href === 'string' ? /^#frame:(.+)$/.exec(href) : null;
    if (fm) {
      const f = frameById.get(fm[1]!);
      if (f) return <InlineFrameToggle id={f.id} label={children} caption={f.caption} />;
      return <>{children}</>;
    }
    const m = typeof href === 'string' ? /^#video:(.+)$/.exec(href) : null;
    if (m) {
      const v = videoBySlug.get(m[1]!);
      if (v) {
        return (
          <ExerciseVideoToggle
            videoId={v.videoId}
            startSec={v.startSec}
            label={children}
            name={v.namePl}
            title={v.title}
            author={v.author}
          />
        );
      }
      return <>{children}</>;
    }
    // The only sanctioned link on the chat surface is the `#video:` sentinel; the trainer
    // has no legitimate reason to emit a raw URL in prose (citations render separately). A
    // fabricated bare `https://www.youtube.com` (no id) reaching here would be a dead-end
    // link — render the label as plain text instead, mirroring the unknown-slug branch.
    return <>{children}</>;
  };

  // Live "working" card: the answer hasn't arrived yet (it lands only on `final`), so
  // show the trainer's activity (animated dots + tool chips) instead of a bare placeholder.
  const showWorkingCard = !isUser && streaming && !text.trim();

  // Wall-clock state for the working card: `nowMs` ticks every 1s while the card shows;
  // `anchorMs` pins when the wait started (bubble createdAt, else first show). State, not a
  // ref + Date.now()-in-render: render must stay pure (react-hooks/purity), and resetting
  // on hide also restarts the hints cleanly if the same instance shows a card again.
  const [nowMs, setNowMs] = useState<number | null>(null);
  const [anchorMs, setAnchorMs] = useState<number | null>(null);
  // Syncing to the wall clock (an external system) on show/hide is the intended use of an
  // effect; the synchronous seeds/resets are bounded (once per card show/hide), so the
  // set-state-in-effect cascade warning doesn't apply.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!showWorkingCard) {
      setAnchorMs(null);
      setNowMs(null);
      return;
    }
    const parsed = createdAt ? Date.parse(createdAt) : NaN;
    setAnchorMs((a) => a ?? (Number.isFinite(parsed) ? parsed : Date.now()));
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [showWorkingCard, createdAt]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const pulseAt = activity ? Date.parse(activity.at) : NaN;
  const alive = nowMs !== null && Number.isFinite(pulseAt) && nowMs - pulseAt < ACTIVITY_ALIVE_MS;
  const elapsedMs = nowMs !== null && anchorMs !== null ? nowMs - anchorMs : 0;
  const slowHint =
    showWorkingCard && elapsedMs >= SLOW_HINT_2_MS
      ? t('workingSlowHint2')
      : showWorkingCard && elapsedMs >= SLOW_HINT_1_MS
        ? t('workingSlowHint1')
        : null;
  const phaseLabel = activity
    ? activity.phase === 'writing'
      ? t('workingChat')
      : t('workingThinking')
    : (workingLabel ?? t('trainerWorking'));

  return (
    <div className={cn('flex', isUser ? 'justify-end' : 'justify-start')}>
      <div
        className={cn(
          'rounded-2xl px-3 py-2 text-sm max-w-[80%]',
          isUser
            ? 'bg-neutral-800 whitespace-pre-wrap'
            : isProactive
              ? 'bg-amber-500/10 border border-amber-500/30'
              : 'bg-sky-500/10 border border-sky-500/20',
        )}
      >
        {isProactive && (
          <p className="text-[10px] uppercase tracking-wider text-amber-300 mb-1">
            📣 {t('proactiveLabel')}
          </p>
        )}
        {showWorkingCard ? (
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <span className="flex items-center gap-1" aria-hidden>
                <span className={cn('trainer-dot inline-block h-1.5 w-1.5 rounded-full bg-sky-400', alive && 'trainer-dot-active')} />
                <span className={cn('trainer-dot inline-block h-1.5 w-1.5 rounded-full bg-sky-400', alive && 'trainer-dot-active')} />
                <span className={cn('trainer-dot inline-block h-1.5 w-1.5 rounded-full bg-sky-400', alive && 'trainer-dot-active')} />
              </span>
              <span className="text-[10px] uppercase tracking-wider text-neutral-400">
                {phaseLabel}
              </span>
            </div>
            <ToolChips chips={chips} streaming />
            {slowHint && <p className="text-[10px] italic text-neutral-500">{slowHint}</p>}
          </div>
        ) : (
          <>
            <ToolChips chips={chips} />
            {isUser && exerciseName && (
              <p className="text-[10px] uppercase tracking-wider text-neutral-400 mb-1">
                {t('exerciseContextLabel')}: {exerciseName}
              </p>
            )}
            {isUser && photos && photos.length > 0 && <PhotoGrid photos={photos} />}
            {isUser && clip && <ClipBubble clipId={clip.id} mime={clip.mime} />}
            {isUser && formAnswers && formAnswers.length > 0 ? (
              <div className="flex flex-col gap-1">
                <p className="text-[10px] uppercase tracking-wider text-neutral-400">
                  {t('formAnswersTitle')}
                </p>
                {formAnswers.map((a) => (
                  <p key={a.key} className="text-sm">
                    <span className="text-neutral-400">{a.label}</span>{' '}
                    <span className="font-medium">
                      {displayValue(a.value, t('boolYes'), t('boolNo'))}
                    </span>
                    {a.note && <span className="text-neutral-400 italic"> — {a.note}</span>}
                  </p>
                ))}
              </div>
            ) : isUser ? (
              text
            ) : (
              // remark-breaks turns soft line breaks into <br>; no whitespace-pre-wrap here —
              // it would render the newlines BETWEEN block elements as stray blank lines.
              <div className="chat-markdown flex flex-col gap-2 [&_ol]:list-decimal [&_ul]:list-disc [&_ol]:pl-5 [&_ul]:pl-5 [&_li+li]:mt-1 [&_a]:underline [&_a]:text-sky-300">
                <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]} components={{ a: renderAnchor }}>
                  {normalizedText.replace(BRACKETED_UUIDS, '')}
                </ReactMarkdown>
              </div>
            )}
          </>
        )}
        {!isUser && !showWorkingCard && fallbackVideos.length > 0 && (
          <VideoFallbackList videos={fallbackVideos} />
        )}
        {!isUser && !showWorkingCard && fallbackFrames.length > 0 && (
          <FrameFallbackList frames={fallbackFrames} />
        )}
        {citations && citations.length > 0 && <CitationsFooter citations={citations} />}
        {createdAt && (
          <p className="text-[10px] text-neutral-500 mt-1 text-right">{formatTimeHM(createdAt)}</p>
        )}
      </div>
    </div>
  );
});
