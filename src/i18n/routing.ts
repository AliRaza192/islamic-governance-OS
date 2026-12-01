import { defineRouting } from "next-intl/routing";

/**
 * Locale routing is always prefixed (`/en/...`, `/ur/...`) so that every URL
 * has an unambiguous language and direction, and so links shared between users
 * never silently change language.
 */
export const routing = defineRouting({
  locales: ["en", "ur"],
  defaultLocale: "en",
  localePrefix: "always",
});

export type Locale = (typeof routing.locales)[number];

export function isLocale(value: string): value is Locale {
  return (routing.locales as readonly string[]).includes(value);
}

export function directionFor(locale: Locale): "ltr" | "rtl" {
  return locale === "ur" ? "rtl" : "ltr";
}
