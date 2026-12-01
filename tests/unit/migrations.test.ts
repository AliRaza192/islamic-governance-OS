import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations", import.meta.url));

const UP = /^(\d{4})_([a-z0-9_]+)\.up\.sql$/;
const DOWN = /^(\d{4})_([a-z0-9_]+)\.down\.sql$/;

const files = readdirSync(MIGRATIONS_DIR).sort();
const upFiles = files.filter((file) => UP.test(file));
const downFiles = new Set(files.filter((file) => DOWN.test(file)));

describe("migration files", () => {
  it("has at least one migration", () => {
    expect(upFiles.length).toBeGreaterThan(0);
  });

  it("uses contiguous, four-digit, strictly increasing versions", () => {
    const versions = upFiles.map((file) => Number(UP.exec(file)?.[1]));

    versions.forEach((version, index) => {
      expect(version, upFiles[index]).toBe(index + 1);
    });
  });

  it("pairs every up file with a down file", () => {
    for (const file of upFiles) {
      const match = UP.exec(file);
      expect(match, file).not.toBeNull();

      const downFile = `${match?.[1]}_${match?.[2]}.down.sql`;
      expect(downFiles.has(downFile), `missing ${downFile}`).toBe(true);
    }
  });

  it("has no orphan down files", () => {
    for (const file of downFiles) {
      const match = DOWN.exec(file);
      const upFile = `${match?.[1]}_${match?.[2]}.up.sql`;
      expect(upFiles.includes(upFile), `orphan ${file}`).toBe(true);
    }
  });

  it("contains non-empty SQL", () => {
    for (const file of upFiles) {
      const sql = readFileSync(`${MIGRATIONS_DIR}/${file}`, "utf8");
      expect(sql.trim().length, file).toBeGreaterThan(0);
    }
  });
});
