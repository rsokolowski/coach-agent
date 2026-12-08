import Link from 'next/link';
import { getTranslations } from 'next-intl/server';
import { Bell, Smartphone, Timer } from 'lucide-react';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { AppScreen } from './AppScreen';
import { SignInButton, primaryPillClasses } from './signin';
import { AccessRequestForm } from './AccessRequestForm';
import { ZoomOnScroll } from './ZoomOnScroll';
import {
  HeroScreen,
  QuestionnaireScreen,
  ContextScreen,
  VideoScreen,
  EquipmentScreen,
  ClipAnalysisScreen,
  TodayScreen,
  WeekScreen,
  ChartScreen,
} from './screens';

const GLOW = {
  background: 'radial-gradient(120% 90% at 80% -20%, #3b2a6b 0%, #14101f 55%, #0b0a12 100%)',
};

// Shared card + section-heading styling for the HowItWorks and Extras grids.
const CARD = 'rounded-2xl border border-[#2a2440] bg-[#14111f] p-5';
const SECTION_HEADING = 'text-center text-2xl font-semibold text-[#e9e7f0]';

export async function Nav() {
  const t = await getTranslations('Landing');
  return (
    <header className="sticky top-0 z-20 border-b border-[#2a2440]/60 bg-[#0b0a12]/80 backdrop-blur">
      <div className="mx-auto flex max-w-5xl items-center justify-between px-5 py-3">
        <span className="text-sm font-bold tracking-tight text-[#e9e7f0]">◆ {t('brand')}</span>
        <SignInButton label={t('navSignIn')} variant="ghost" className="px-4 py-1.5 text-xs" />
      </div>
    </header>
  );
}

export async function Hero() {
  const t = await getTranslations('Landing');
  return (
    <section
      className="relative overflow-hidden border-b border-[#3a2f63]/40 px-5 pb-20 pt-14"
      style={GLOW}
    >
      <div className="mx-auto grid max-w-5xl items-center gap-10 md:grid-cols-2">
        <div>
          <p className="text-[11px] uppercase tracking-[0.14em] text-[#8b82b3]">{t('heroEyebrow')}</p>
          <h1 className="mt-4 text-4xl font-bold leading-[1.03] tracking-tight text-[#fafafa] sm:text-5xl">
            {t('heroTitleLead')}{' '}
            <span className="bg-gradient-to-r from-[#a78bfa] to-[#60a5fa] bg-clip-text text-transparent">
              {t('heroTitleAccent')}
            </span>
          </h1>
          <p className="mt-4 max-w-md text-base leading-relaxed text-[#bcb8cc]">{t('heroSubtitle')}</p>
          <div className="mt-7 flex flex-wrap items-center gap-3">
            <a href="#dostep" className={cn(buttonVariants({ size: 'lg' }), primaryPillClasses)}>
              {`${t('heroCtaRequest')} →`}
            </a>
            <a href="#jak-to-dziala" className="text-sm text-[#c4b5fd] hover:text-[#d9d4ec]">
              {t('heroSecondary')} ↓
            </a>
          </div>
        </div>
        {/* pointer-events-none: at mobile zoom the enlarged frame overlays the hero CTA and
            would intercept its taps; the hero screen is display-only, so taps must pass through. */}
        <ZoomOnScroll className="md:mr-0 pointer-events-none">
          <AppScreen activeTab={3}>
            <HeroScreen />
          </AppScreen>
        </ZoomOnScroll>
      </div>
    </section>
  );
}

export async function HowItWorks() {
  const t = await getTranslations('Landing');
  const steps = [t('howStep1'), t('howStep2'), t('howStep3')];
  return (
    <section id="jak-to-dziala" className="mx-auto max-w-5xl px-5 py-16">
      <h2 className={SECTION_HEADING}>{t('howTitle')}</h2>
      <div className="mt-8 grid gap-4 sm:grid-cols-3">
        {steps.map((s, i) => (
          <div key={s} className={CARD}>
            <span className="text-2xl font-bold text-[#a78bfa]">{i + 1}</span>
            <p className="mt-2 text-sm text-[#cfc9e3]">{s}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

// Alternating feature block: copy first in the DOM so on mobile the description sits
// ABOVE the screen (you read what you're about to look at); md:order-* restores the
// desktop left/right alternation.
export function FeatureBlock({
  title,
  body,
  screen,
  flip = false,
}: {
  title: string;
  body: string;
  screen: React.ReactNode;
  flip?: boolean;
}) {
  return (
    <div className="mx-auto grid max-w-5xl items-center gap-8 px-5 py-10 md:grid-cols-2">
      <div className={flip ? 'md:order-1' : 'md:order-2'}>
        <h3 className="text-2xl font-semibold text-[#e9e7f0]">{title}</h3>
        <p className="mt-3 max-w-md text-[15px] leading-relaxed text-[#bcb8cc]">{body}</p>
      </div>
      <div className={flip ? 'md:order-2' : 'md:order-1'}>
        <ZoomOnScroll>{screen}</ZoomOnScroll>
      </div>
    </div>
  );
}

export async function Features() {
  const t = await getTranslations('Landing');
  return (
    <section>
      <FeatureBlock
        title={t('featEquipmentTitle')}
        body={t('featEquipmentBody')}
        screen={
          <AppScreen activeTab={3}>
            <EquipmentScreen />
          </AppScreen>
        }
      />
      <FeatureBlock
        flip
        title={t('featContextTitle')}
        body={t('featContextBody')}
        screen={
          <AppScreen activeTab={3}>
            <ContextScreen />
          </AppScreen>
        }
      />
      <FeatureBlock
        title={t('featClipTitle')}
        body={t('featClipBody')}
        screen={
          <AppScreen activeTab={3}>
            <ClipAnalysisScreen />
          </AppScreen>
        }
      />
      <FeatureBlock
        flip
        title={t('featVideoTitle')}
        body={t('featVideoBody')}
        screen={
          <AppScreen activeTab={1}>
            <VideoScreen />
          </AppScreen>
        }
      />
      <FeatureBlock
        title={t('featQuestionnaireTitle')}
        body={t('featQuestionnaireBody')}
        screen={
          <AppScreen activeTab={3}>
            <QuestionnaireScreen />
          </AppScreen>
        }
      />
    </section>
  );
}

export async function OutputsTrio() {
  const t = await getTranslations('Landing');
  return (
    <section className="mx-auto max-w-5xl px-5 py-16">
      <h2 className={SECTION_HEADING}>{t('outputsTitle')}</h2>
      <div className="mt-8 grid items-start gap-4 sm:grid-cols-3">
        <div className="flex flex-col gap-2">
          <p className="text-[10px] uppercase tracking-[0.14em] text-[#8b82b3]">{t('outputsPlanLabel')}</p>
          <TodayScreen />
        </div>
        <div className="flex flex-col gap-2">
          <p className="text-[10px] uppercase tracking-[0.14em] text-[#8b82b3]">{t('outputsWeekLabel')}</p>
          <WeekScreen />
        </div>
        <div className="flex flex-col gap-2">
          <p className="text-[10px] uppercase tracking-[0.14em] text-[#8b82b3]">{t('outputsProgressLabel')}</p>
          <ChartScreen />
        </div>
      </div>
    </section>
  );
}

// The supporting toolbox: everything around the plan itself (reminders, rest timer,
// installable PWA). Small cards, no phone frames.
export async function Extras() {
  const t = await getTranslations('Landing');
  const items = [
    { Icon: Bell, title: t('extrasReminderTitle'), body: t('extrasReminderBody') },
    { Icon: Timer, title: t('extrasTimerTitle'), body: t('extrasTimerBody') },
    { Icon: Smartphone, title: t('extrasPwaTitle'), body: t('extrasPwaBody') },
  ];
  return (
    <section className="mx-auto max-w-5xl px-5 pb-16">
      <h2 className={SECTION_HEADING}>{t('extrasTitle')}</h2>
      <div className="mt-8 grid gap-4 sm:grid-cols-3">
        {items.map(({ Icon, title, body }) => (
          <div key={title} className={CARD}>
            <Icon className="size-5 text-[#a78bfa]" aria-hidden />
            <h3 className="mt-3 text-sm font-semibold text-[#e9e7f0]">{title}</h3>
            <p className="mt-1.5 text-sm leading-relaxed text-[#bcb8cc]">{body}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

// Closing section: the access-request form is the final call to action (it replaces the old
// sign-in-only ClosingCta — the nav and hero CTAs still serve returning allowlisted users).
export async function AccessRequestSection() {
  const t = await getTranslations('Landing');
  const ta = await getTranslations('AccessRequest');
  return (
    <section id="dostep" className="border-y border-[#3a2f63]/40 px-5 py-20" style={GLOW}>
      <div className="mx-auto max-w-lg text-center">
        <h2 className="text-3xl font-bold tracking-tight text-[#fafafa]">{ta('sectionTitle')}</h2>
        <p className="mx-auto mt-4 max-w-md text-sm leading-relaxed text-[#bcb8cc]">
          {ta('sectionSubtitle')}
        </p>
        <div className="mt-8">
          <AccessRequestForm />
        </div>
        <p className="mt-5 text-sm text-[#bcb8cc]">🔒 {t('inviteOnly')}</p>
      </div>
    </section>
  );
}

export async function Footer() {
  const t = await getTranslations('Landing');
  return (
    <footer className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 px-5 py-8 text-center text-xs text-[#7d75a3]">
      <span>{t('footer')}</span>
      <Link href="/privacy" className="underline hover:text-[#bcb8cc]">
        {t('footerPrivacy')}
      </Link>
      <Link href="/sub-processors" className="underline hover:text-[#bcb8cc]">
        {t('footerSubProcessors')}
      </Link>
    </footer>
  );
}
