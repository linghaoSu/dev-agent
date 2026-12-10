export const SYSTEM_LOCALES = ["zh-CN", "en"] as const;
export type SystemLocale = (typeof SYSTEM_LOCALES)[number];
export const DEFAULT_SYSTEM_LOCALE: SystemLocale = "zh-CN";

export function isSystemLocale(value: unknown): value is SystemLocale {
  return value === "zh-CN" || value === "en";
}
