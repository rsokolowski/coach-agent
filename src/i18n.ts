import { getRequestConfig } from 'next-intl/server';

export const locales = ['pl'] as const;
export const defaultLocale = 'pl' as const;

export default getRequestConfig(async () => {
  return {
    locale: defaultLocale,
    messages: (await import('../messages/pl.json')).default,
  };
});
