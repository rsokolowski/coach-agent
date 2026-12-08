'use client';

// Real app components fed landing fixtures. This module is the client boundary:
// sections.tsx (server) renders these as client islands inside the phone-frame chrome.
import { Play } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { PlanWeekGrid } from '@/ui/plan/PlanWeekGrid';
import { PlanItemReadonly } from '@/ui/plan/PlanItemReadonly';
import { StructuredForm } from '@/ui/chat/StructuredForm';
import { Message } from '@/ui/chat/Message';
import { ChartLine } from '@/ui/charts/ChartLine';
import { ChartCardView } from '@/ui/charts/ChartCardView';
import {
  DEMO_TODAY,
  TODAY_ITEM,
  VIDEO_ITEM,
  VIDEO_MAP,
  VIDEO_OPEN_EXERCISE,
  WEEK_ITEMS,
  CHART_NAME,
  CHART_POINTS,
  DAILY_FORM,
  HERO_USER_MSG,
  HERO_AI_MSG,
  CONTEXT_USER_MSG,
  CONTEXT_AI_MSG,
  EQUIPMENT_CAPTION,
  EQUIPMENT_REPLY,
  EQUIPMENT_SRC,
  CLIP_CAPTION,
  CLIP_REPLY,
  CLIP_POSTER_SRC,
  CLIP_FRAME_SRC,
  CLIP_FRAME_LABEL,
  CLIP_DURATION,
} from './fixtures';

const noop = () => {};

// Outgoing (user) chat bubble for the landing's photo/clip scenes. Mirrors the user-bubble
// markup in Message.tsx, which can't be reused directly because its media paths are
// auth-gated (/api/photos, /api/clips); here the media is a static public asset.
function UserBubble({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex justify-end">
      <div className="max-w-[80%] rounded-2xl bg-neutral-800 px-3 py-2 text-sm">{children}</div>
    </div>
  );
}

// Output: today's session, logged (real plan-item card, expanded with results).
export function TodayScreen() {
  return <PlanItemReadonly item={TODAY_ITEM} />;
}

// Output: the rolling week plan (real grid; the day drawer stays interactive).
export function WeekScreen() {
  return (
    <div className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-3">
      <PlanWeekGrid
        today={DEMO_TODAY}
        weeks={2}
        weeksBefore={1}
        items={WEEK_ITEMS}
        videos={VIDEO_MAP}
        scrollToCurrentWeek={false}
      />
    </div>
  );
}

// Output: a progress chart (real Recharts line in the real, shared card chrome).
export function ChartScreen() {
  return (
    <ChartCardView name={CHART_NAME}>
      <ChartLine points={CHART_POINTS} seriesName={CHART_NAME} />
    </ChartCardView>
  );
}

// Feature (hero): the coach reads the logged session back with numbers and history —
// the "knows you" moment a visitor should see first.
export function HeroScreen() {
  return (
    <>
      <Message role="user" text={HERO_USER_MSG} />
      <Message role="assistant" text={HERO_AI_MSG} />
    </>
  );
}

// Feature: tap-to-answer daily check-in (real structured form; submit is a no-op here).
export function QuestionnaireScreen() {
  return <StructuredForm form={DAILY_FORM} onSubmit={noop} />;
}

// Feature: ask a question in context while training (real chat bubbles).
export function ContextScreen() {
  return (
    <>
      <Message role="user" text={CONTEXT_USER_MSG} />
      <Message role="assistant" text={CONTEXT_AI_MSG} />
    </>
  );
}

// Feature: technique videos on the plan (real plan-item with video links; one video
// renders already expanded so an actual player is visible without a tap).
export function VideoScreen() {
  return (
    <PlanItemReadonly item={VIDEO_ITEM} videos={VIDEO_MAP} videoDefaultOpenFor={VIDEO_OPEN_EXERCISE} />
  );
}

// Feature: send an equipment photo, the coach inventories it and plans around it. The
// real photo bubble fetches an auth-gated /api/photos/[id]; here we mirror its
// single-photo markup with a static asset, and reuse the real <Message> for the reply.
export function EquipmentScreen() {
  const t = useTranslations('Chat');
  return (
    <>
      <UserBubble>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={EQUIPMENT_SRC}
          alt={t('photoAlt')}
          width={800}
          height={1109}
          className="mb-1 max-h-56 rounded-lg object-cover"
        />
        {EQUIPMENT_CAPTION}
      </UserBubble>
      <Message role="assistant" text={EQUIPMENT_REPLY} />
    </>
  );
}

// Feature: send a set on video, get a frame-by-frame verdict. The real ClipBubble
// streams an auth-gated /api/clips/[id]; here a static poster with player chrome
// (play button + duration) stands in for the <video>. The coach reply is real, and — as
// in the real clip-analysis flow — the trainer attaches an extracted highlight frame from
// the uploaded clip. That frame renders below the reply, mirroring the expanded look of
// InlineFrameToggle (🖼 label chip + image + caption), served from a static asset instead
// of the auth-gated /api/photos.
export function ClipAnalysisScreen() {
  const t = useTranslations('Clip');
  return (
    <>
      <UserBubble>
        <div className="relative mb-1 overflow-hidden rounded-lg">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={CLIP_POSTER_SRC}
            alt={t('frameAlt')}
            width={900}
            height={1350}
            className="max-h-40 w-full object-cover"
          />
          <span className="absolute inset-0 flex items-center justify-center">
            <span className="flex size-10 items-center justify-center rounded-full bg-black/60">
              <Play className="size-5 fill-white text-white" aria-hidden />
            </span>
          </span>
          <span className="absolute bottom-1.5 right-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-white">
            {CLIP_DURATION}
          </span>
        </div>
        {CLIP_CAPTION}
      </UserBubble>
      <div className="flex flex-col gap-1">
        <Message role="assistant" text={CLIP_REPLY} />
        <div className="flex justify-start">
          <div className="max-w-[85%]">
            <span className="inline-flex items-baseline gap-1 text-sm text-sky-300">
              <span aria-hidden>🖼</span>
              <span>{CLIP_FRAME_LABEL}</span>
            </span>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={CLIP_FRAME_SRC} alt={CLIP_FRAME_LABEL} className="mt-1 w-full rounded" />
          </div>
        </div>
      </div>
    </>
  );
}
