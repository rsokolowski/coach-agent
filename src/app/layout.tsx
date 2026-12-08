import type { Metadata, Viewport } from 'next';
import { NextIntlClientProvider } from 'next-intl';
import { getLocale, getMessages } from 'next-intl/server';
import { GeistSans } from 'geist/font/sans';
import { GeistMono } from 'geist/font/mono';
import { ServiceWorkerRegister } from '@/ui/pwa/ServiceWorkerRegister';
import './globals.css';

export const metadata: Metadata = {
  metadataBase: new URL('https://coach.example.com'),
  title: 'Trener osobisty',
  description: 'Twój osobisty trener',
  // <link rel="manifest"> is auto-injected by the app/manifest.ts route. These tags make
  // an iOS home-screen launch run standalone with the right title and status-bar style.
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: 'Trener',
  },
};

export const viewport: Viewport = {
  // Tints the Android status bar / address bar to match the neutral-950 dark UI.
  themeColor: '#0a0a0a',
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const locale = await getLocale();
  const messages = await getMessages();
  return (
    <html lang={locale} className={`${GeistSans.variable} ${GeistMono.variable} dark`}>
      <body>
        <ServiceWorkerRegister />
        <NextIntlClientProvider messages={messages} locale={locale}>
          {children}
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
