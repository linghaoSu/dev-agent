import { DEFAULT_SYSTEM_LOCALE, isSystemLocale, type SystemLocale } from "@ci-agent/shared";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";

const LocaleContext = createContext({
  locale: DEFAULT_SYSTEM_LOCALE as SystemLocale,
  updateLocale: (_locale: SystemLocale) => {},
});

export function SystemLocaleProvider({ children }: { children: ReactNode }) {
  const [savedLocale, updateLocale] = useState<SystemLocale>();
  const locale = savedLocale ?? DEFAULT_SYSTEM_LOCALE;
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/locale", { signal: controller.signal })
      .then(async response => {
        const data: { locale?: unknown } = response.ok ? await response.json() : {};
        const loadedLocale = data.locale;
        if (!controller.signal.aborted && isSystemLocale(loadedLocale)) updateLocale(current => current ?? loadedLocale);
      }).catch(() => undefined);
    return () => controller.abort();
  }, []);
  useEffect(() => { document.documentElement.lang = locale; }, [locale]);
  return <LocaleContext.Provider value={{ locale, updateLocale }}>{children}</LocaleContext.Provider>;
}

export function useSystemLocale() {
  const context = useContext(LocaleContext);
  const text = useCallback((zh: string, en: string) => context.locale === "en" ? en : zh, [context.locale]);
  return { ...context, text };
}
