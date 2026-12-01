# PR 5 Preliminary — Git Baseline Safety Review

- **Date:** 1 December 2026
- **Milestone:** 2 — Authentication (PR 5 preliminary)
- **Scope:** read-only Git review before implementation. No staging, commit, branch, push, file edit, or database change.
- **Result:** **SAFE to baseline.** No secrets, backups, or generated files are staged. One caveat: the index is stale relative to the working tree, so a bare `git commit` would capture outdated content for 5 files.

---

## 1. `git status --short` summary

```text
74 entries total
├── 59 staged additions (54 "A ", 5 "AM")
├── 15 untracked (??)
├── 0 deleted
└── 0 commits (HEAD does not exist)
```

The 5 `AM` entries are staged **and** modified afterward in the working tree:

| File | Unstaged delta |
|---|---|
| `.env.example` | +17 lines (auth/CSRF placeholders) |
| `docker/postgres/init/01-roles.sh` | +36 lines (`app_auth` role creation) |
| `docs/design/milestone-2-auth-session-architecture-v4.md` | +229 lines |
| `docs/implementation/milestone-2-checklist.md` | +86 lines |
| `docs/reports/2026-11-30-milestone-2-balanced-implementation-plan.md` | ±2 lines |

**Consequence:** `git commit` right now would commit the *pre-auth* version of `.env.example` and `01-roles.sh`. A `git add -A` (or targeted re-add) is required first.

---

## 2. Counts by category

| Category | Staged | Untracked | Total |
|---|---:|---:|---:|
| Application source (`src/**`, `messages/**`) | 16 | 0 | **16** |
| Database migrations (`migrations/**`, `scripts/db/**`) | 5 | 2 | **7** |
| Documentation / specifications (`docs/**`) | 22 | 12 | **34** |
| Tests (`tests/**`) | 2 | 1 | **3** |
| Configuration / repo metadata | 14 | 0 | **14** |
| Other | 0 | 0 | **0** |
| **Total** | **59** | **15** | **74** |

### Application source (16)

`src/app/[locale]/layout.tsx`, `src/app/[locale]/page.tsx`, `src/app/api/health/route.ts`, `src/app/favicon.ico`, `src/app/globals.css`, `src/components/ui/button.tsx`, `src/db/env.ts`, `src/db/pool.ts`, `src/db/tx.ts`, `src/i18n/navigation.ts`, `src/i18n/request.ts`, `src/i18n/routing.ts`, `src/lib/utils.ts`, `src/proxy.ts`, `messages/en/common.json`, `messages/ur/common.json`

### Database migrations (7)

`0001_baseline.{up,down}.sql`, `0002_tenancy_identity.{up,down}.sql`, `0003_auth_sessions.{up,down}.sql` (untracked), `scripts/db/migrate.mts`

### Documentation (34)

- `docs/adr/` — 4
- `docs/design/` — 8 (tenancy v1–v4, auth v1–v4)
- `docs/implementation/milestone-2-checklist.md` — 1
- `docs/reports/` — 20 (9 staged, 11 untracked)
- `docs/runbooks/app-auth-role.md` — 1 (untracked)

### Tests (3)

`tests/unit/messages.test.ts`, `tests/unit/migrations.test.ts`, `tests/unit/migrations-0003.test.ts` (untracked)

### Configuration (14)

`package.json`, `package-lock.json`, `tsconfig.json`, `next.config.ts`, `eslint.config.mjs`, `components.json`, `docker-compose.yml`, `.gitignore`, `.env.example`, `vitest.config.mts`, `AGENTS.md`, `README.md`, `IMPLEMENTATION_PLAN.md`, `docker/postgres/init/01-roles.sh`

---

## 3. Unrelated work

**No conflicting or unrelated implementation exists.** Every staged source, migration, and test file belongs to the approved scaffold / tenancy / auth work.

Two untracked files are outside the approved spec trail:

| File | Assessment |
|---|---|
| `docs/reports/2026-11-28-project-status-summary.md` | Historical Hinglish project summary; same project, superseded by the English reports. Redundant, not conflicting. |
| `docs/reports/2026-11-29-project-complete-report.md` | Same — narrative complete-project report. Redundant. |

Everything else (including all `2026-12-01` PR 4 reports and the new PR 5 review) is directly tied to Milestone 2.

`docs/design/*-v1/v2/v3.md` are superseded versions, but they are legitimate history and are already tracked.

---

## 4. Branch and history

| Item | Value |
|---|---|
| Current branch | `main`, unborn (no first commit) |
| HEAD | Does not exist (`fatal: Needed a single revision`) |
| Commit count | **0** |
| `git log` | `your current branch 'main' does not have any commits yet` |
| Remotes | none configured |
| Upstream | none |
| `user.name` / `user.email` | **unset** |
| `.git` size | 892 KB |
| Symlinks / submodules | none |

---

## 5. Can a safe baseline commit be created?

**Yes**, subject to three conditions:

1. **Set Git identity first.** `user.name` and `user.email` are unset; `git commit` will fail until configured.
2. **Re-stage the 5 `AM` files.** The index holds stale versions.
3. **Decide on the two narrative reports** (§3) — include for completeness or exclude as superseded.

### Secret / artifact scan results

| Check | Result |
|---|---|
| Staged files containing private keys | **0** |
| Staged files containing real connection strings | **0** — 2 matches, both literal `change-me` placeholders in `.env.example` |
| `.env.local` | **Ignored** (`.gitignore:14` → `.env.*`), not tracked |
| `.env` / other env files | None present |
| Database dumps in repo | **None** (backups live outside at `~/Desktop/islamic-governance-os-backups/`) |
| `.pem`, `.key`, `id_rsa`, `.p12` | **None** |
| `node_modules/` | Ignored |
| `.next/`, `out/`, `build/` | Ignored |
| `tsconfig.tsbuildinfo`, `next-env.d.ts` | Ignored |
| `.freebuff/` | Ignored via `.git/info/exclude` (local-only) |
| Non-`100644` mode | Only `01-roles.sh` = `100755` — correct for an init script |
| Largest staged file | `package-lock.json`, 443 KB — expected |

---

## 6. Files that must never be committed

**Currently ignored and must stay ignored**

- `.env.local`, `.env`, any `.env.*` except `.env.example`
- `node_modules/`
- `.next/`, `out/`, `build/`
- `tsconfig.tsbuildinfo`, `next-env.d.ts`
- `.freebuff/`
- `.DS_Store`, `.idea/`, `.vscode/`, `*.log`

**Outside the repo — never copy in**

- `~/Desktop/islamic-governance-os-backups/*.dump`
- `~/Desktop/islamic-governance-os-backups/*.dump.sha256`
- Any authenticator exports, SSH keys, cloud credentials

**Not yet covered by `.gitignore` (recommendation, not applied)**

`*.dump`, `*.sql.gz`, `*.pem`, `*.key`, `*.p12`, `id_rsa*` — a future in-repo backup or key would currently be stageable. Add these patterns in a small follow-up commit.

---

## 7. Recommended baseline strategy

### Primary recommendation — one baseline commit at the PR 4 completion boundary

```text
message: "chore: baseline Milestone 2 through PR 4"
```

Steps (for later approval, not executed):

1. `git config user.name "<name>"` and `git config user.email "<email>"`
2. Decide inclusion of the two 2026-11-28/29 narrative reports
3. `git add -A` (or explicit paths) so the 5 stale `AM` files are re-staged
4. `git diff --cached --stat` and `git diff --cached -- .env.example docker/postgres/init/01-roles.sh` to confirm only placeholders/role code
5. `git diff --cached --check` for whitespace errors
6. Commit once

**Why one commit:** everything present is the completed, verified PR 4 state. PR 5 code has not started, so the next diff will be exactly PR 5 — which is what review needs.

### Optional alternative — three logical commits

| # | Scope |
|---|---|
| 1 | Scaffold, config, i18n, `0001`, `0002`, early docs |
| 2 | Auth design v1–v4, `0003`, `app_auth` role/runbook, PR 3–4 reports |
| 3 | PR 5 Step 1 review |

This produces a readable history but requires manual path grouping and more room for error. Use it only if history quality matters more than simplicity.

---

## 8. Decisions needed before a baseline commit

1. **Git identity** — `user.name` / `user.email` are unset; must be provided.
2. **Narrative reports** — include or exclude `2026-11-28-project-status-summary.md` and `2026-11-29-project-complete-report.md`.
3. **Commit granularity** — one baseline or three logical commits.
4. **`.gitignore` hardening** — add `*.dump`, `*.sql.gz`, `*.pem`, `*.key` now or in a follow-up.

---

## State confirmation

**Read-only review only.** No file was staged, unstaged, edited, deleted, or restored; no commit, branch, or remote was created; nothing was pushed; no database connection or SQL was run; `.env.local` was not read — only its **filename** appeared in ignore/scan output, and no environment value was printed.

*This report file was created at the user's explicit request after the review; it changes no Git index, commit, database, application, or environment state.*
