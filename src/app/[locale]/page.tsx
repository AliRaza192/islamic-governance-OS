import { getLocale, getTranslations } from "next-intl/server";

import { Button } from "@/components/ui/button";
import { Link } from "@/i18n/navigation";

export default async function HomePage() {
  const [locale, t] = await Promise.all([
    getLocale(),
    getTranslations("common.Shell"),
  ]);

  return (
    <div className="flex min-h-full flex-col">
      <header className="border-b border-border">
        <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-4 px-6 py-4">
          <div className="flex flex-col gap-0.5">
            <span className="font-heading text-lg font-semibold tracking-tight">
              {t("brand")}
            </span>
            <span className="text-xs text-muted-foreground">{t("tagline")}</span>
          </div>

          <nav aria-label={t("languageLabel")} className="flex items-center gap-2">
            <Button
              asChild
              size="sm"
              variant={locale === "en" ? "default" : "outline"}
            >
              <Link href="/" locale="en" hrefLang="en">
                {t("english")}
              </Link>
            </Button>
            <Button
              asChild
              size="sm"
              variant={locale === "ur" ? "default" : "outline"}
            >
              <Link href="/" locale="ur" hrefLang="ur" lang="ur">
                {t("urdu")}
              </Link>
            </Button>
          </nav>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-10 px-6 py-14">
        <section className="flex flex-col gap-3">
          <h1 className="font-heading text-3xl font-semibold tracking-tight sm:text-4xl">
            {t("scaffoldTitle")}
          </h1>
          <p className="max-w-2xl text-base leading-7 text-muted-foreground">
            {t("scaffoldBody")}
          </p>
        </section>

        <section className="rounded-xl border border-border bg-card p-6">
          <h2 className="text-sm font-medium text-muted-foreground">
            {t("statusLabel")}
          </h2>
          <p className="mt-1 text-card-foreground">{t("statusValue")}</p>
        </section>

        <aside
          role="note"
          className="rounded-xl border border-amber-600/25 bg-amber-500/5 p-4 text-sm leading-6"
        >
          {t("disclaimer")}
        </aside>
      </main>

      <footer className="border-t border-border">
        <div className="mx-auto w-full max-w-5xl px-6 py-4 text-xs text-muted-foreground">
          {t("footer")}
        </div>
      </footer>
    </div>
  );
}
