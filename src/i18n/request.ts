import { hasLocale } from "next-intl";
import { getRequestConfig } from "next-intl/server";

import { routing, type Locale } from "./routing";

/**
 * Message namespaces are split per module so that translation files stay
 * reviewable. Add a namespace here when a new module introduces UI strings.
 *
 * Loaders are explicit rather than template-literal imports so the bundler can
 * resolve them statically.
 */
const messageLoaders: Record<
  Locale,
  Record<string, () => Promise<{ default: Record<string, unknown> }>>
> = {
  en: {
    common: () => import("../../messages/en/common.json"),
  },
  ur: {
    common: () => import("../../messages/ur/common.json"),
  },
};

export default getRequestConfig(async ({ requestLocale }) => {
  const requested = await requestLocale;
  const locale = hasLocale(routing.locales, requested)
    ? requested
    : routing.defaultLocale;

  const entries = await Promise.all(
    Object.entries(messageLoaders[locale]).map(async ([namespace, load]) => {
      const loaded = await load();
      return [namespace, loaded.default] as const;
    }),
  );

  return {
    locale,
    messages: Object.fromEntries(entries),
  };
});
