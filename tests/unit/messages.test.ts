import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const LOCALES = ["en", "ur"] as const;

function readMessages(locale: string): Record<string, unknown> {
  const url = new URL(`../../messages/${locale}/common.json`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as Record<string, unknown>;
}

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) {
    return [prefix];
  }

  return Object.entries(value).flatMap(([key, child]) =>
    flattenKeys(child, prefix ? `${prefix}.${key}` : key),
  );
}

function emptyKeys(value: unknown, prefix = ""): string[] {
  if (typeof value === "string") {
    return value.trim() === "" ? [prefix] : [];
  }

  if (typeof value !== "object" || value === null) {
    return [];
  }

  return Object.entries(value).flatMap(([key, child]) =>
    emptyKeys(child, prefix ? `${prefix}.${key}` : key),
  );
}

describe("translation messages", () => {
  const messages = Object.fromEntries(
    LOCALES.map((locale) => [locale, readMessages(locale)]),
  );

  it("parses every locale file", () => {
    for (const locale of LOCALES) {
      expect(Object.keys(messages[locale]).length).toBeGreaterThan(0);
    }
  });

  it("has identical key sets across locales", () => {
    const reference = flattenKeys(messages.en).sort();

    for (const locale of LOCALES) {
      expect(flattenKeys(messages[locale]).sort(), locale).toEqual(reference);
    }
  });

  it("contains no empty translations", () => {
    for (const locale of LOCALES) {
      expect(emptyKeys(messages[locale]), locale).toEqual([]);
    }
  });
});
