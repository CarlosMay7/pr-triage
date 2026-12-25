# 🚦 PR Triage Report: `acme/shop`

> Git 2.52.0 · merge method: merge · 1234 ms · 2026-01-01T00:00:00.000Z

> - #9: not compared with the others, because of the maximum number of files per pull request

## Base Branch: `main`

| Metric | Count |
|---|---|
| PRs Analyzed | **8** |
| ✅ Clean vs Base | **5** |
| 💥 Base Conflicts | **1** |
| ⚔️ Cross-PR Conflicts | **2** |
| 💤 No-Op / Empty | **1** |
| ⚠️ Not Evaluated | **1** |
| ⏳ Stale Base | **3** |
| 🚂 Merge Trains | **3** |

### ⚔️ Conflicts Between Open PRs

Each of these PRs merges cleanly into `main`, but once one lands the other one conflicts.

| PRs | Category | Conflicting Files |
|---|---|---|
| #1 ⚔️ #2 | `content` | `app.ts` |
| #2 ⚔️ #7 | `content` | `app.ts` |

- Only in ignored files: #2 ⚔️ #3

### 🚂 Candidate Merge Trains

The PRs of each train merge one after another, in this order, without conflicts.

1. #1 → #3 (2 files)
2. #2 (2 files)
3. #9 (4 files)

### Open PR Diagnostics

| PR | Title | Author | Base Status | Ahead/Behind | Relationships / Alerts |
|---|---|---|---|---|---|
| #1 | Add coupons | ana | ✅ Clean | +1 / -0 | 🔻 Adds nothing after #7 |
| #2 | Add gift cards | dev | ✅ Clean | +1 / -0 | — |
| #3 | Update zod | renovate | ✅ Clean | +1 / -0 | — |
| #4 | Change the timeout | dev | 💥 Conflict: `config.ts` | +1 / -1 | ⏳ Stale (1 commit behind) |
| #5 | Already merged | ghost | 💤 No-op (changes nothing) | +1 / -1 | ⏳ Stale (1 commit behind) |
| #6 | Imported from elsewhere | dev | ⚠️ Not evaluated: the branches share no history | +1 / -2 | ⏳ Stale (2 commits behind) |
| #7 | More coupons | dev | ✅ Clean | +2 / -0 | 📝 Draft<br/>📦 Includes the commits of #1 |
| #9 | Big change | dev | ✅ Clean | +1 / -0 | — |

## Base Branch: `branch-1`

| Metric | Count |
|---|---|
| PRs Analyzed | **1** |
| ✅ Clean vs Base | **1** |
| 💥 Base Conflicts | **0** |
| ⚔️ Cross-PR Conflicts | **0** |
| 💤 No-Op / Empty | **0** |
| ⏳ Stale Base | **0** |
| 🚂 Merge Trains | **1** |

### 🚂 Candidate Merge Trains

The PRs of each train merge one after another, in this order, without conflicts.

1. #8 (1 file)

### Open PR Diagnostics

| PR | Title | Author | Base Status | Ahead/Behind | Relationships / Alerts |
|---|---|---|---|---|---|
| #8 | Coupon form | dev | ✅ Clean | +1 / -0 | 🥞 Stacked on #1 |