# ADR 0004 — Urdu/English routing, direction, and typography

- **Status:** Accepted
- **Date:** 2026-11-27

## Context

Urdu and English are first-class from the first screen. Direction cannot be
bolted on later: mirroring a finished LTR interface produces broken layouts,
icons, and spacing.

## Decision

- **Routing:** `next-intl` with `localePrefix: "always"`. Every page exists at
  `/en/...` and `/ur/...`; there is no unprefixed content URL. `src/proxy.ts`
  (Next.js 16's replacement for `middleware.ts`) negotiates the locale and must
  never make authentication decisions.
- **Direction:** `src/app/[locale]/layout.tsx` renders
  `<html lang={locale} dir={...}>`. Urdu is `rtl`, English is `ltr`. Components
  do not mirror themselves.
- **Styling:** Tailwind logical utilities only — `ms/me`, `ps/pe`, `start/end`,
  `text-start/end`, `border-s/e`, `rounded-s/e`. Physical utilities
  (`ml/mr/pl/pr/left/right`) are treated as bugs in review.
- **Typography:** Naskh (Noto Naskh Arabic) for Urdu interface text because it
  stays legible in dense forms and tables; Nastaliq (Noto Nastaliq Urdu) for
  headings. Latin locales use Geist. Urdu fonts are not preloaded for English
  visitors.
- **Messages:** `messages/{en,ur}/<namespace>.json`, one namespace per module,
  loaded explicitly in `src/i18n/request.ts`. A unit test fails when the key sets
  diverge.
- **Mixed content:** Latin terms inside Urdu prose are wrapped in
  `<span lang="en" dir="ltr">`.
- **Translation policy:** machine translation is acceptable for interface chrome
  only. Shariah, legal, and regulatory text requires professional translation
  and a recorded reviewer. The platform does not generate rulings or claim
  regulatory approval.

## Consequences

- New UI must be written in both languages in the same change; the parity test
  enforces key coverage, not translation quality.
- Reviewers must reject physical-direction CSS.
- Date, number, and currency formatting uses `Intl` with the active locale;
  storage remains UTC.
- If a third locale (for example Arabic or Sindhi) is added, it must declare its
  direction explicitly rather than inheriting RTL from the language name.
