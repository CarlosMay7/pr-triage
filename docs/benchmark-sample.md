# Sample Real-World Report: `vitest-dev/vitest`

Captured from a real snapshot with (labels reflect the current English `MarkdownFormatter`):

```bash
git clone --filter=blob:none --no-checkout https://github.com/vitest-dev/vitest.git /tmp/vitest
node dist/cli/index.js analyze --cwd /tmp/vitest --repo vitest-dev/vitest --base main --format markdown --time-budget 180000
```

- **Snapshot:** `2026-12-21T04:53:21.127Z`
- **Base commit (`main`):** `eb03e649296d`
- **Environment:** Windows, `git version 2.55.0.windows.2` (`native-trees-2.45+`), blobless partial clone (`--filter=blob:none`)
- **Pruning:** 202 of 231 clean pairs pruned (**87.4%**), 29 pairs evaluated, **7 real cross-conflicts detected**
- **Merge trains:** 2 trains (17 PRs + 5 PRs), zero leaked `refs/triage/*` refs

---

# 🚦 PR Triage Report: `vitest-dev/vitest`

> Generated in **26751 ms** with **Git 2.55.0.windows.2** (`native-trees-2.45+`) on 2026-12-21T04:53:21.127Z.

## Base Branch: `main`

| Metric | Count |
|---|---|
| PRs Analyzed | **35** |
| ✅ Clean vs Base | **22** |
| 💥 Base Conflicts | **13** |
| 💤 No-Op / Empty | **0** |
| ⏳ Stale Base | **23** |
| 🚂 Merge Train Batches | **2** |

### Open PR Diagnostics

| PR | Title | Author | Base Status | Ahead/Behind | Relationships / Alerts |
|---|---|---|---|---|---|
| #12357 | feat\(random\): spread floats by magnitude with \`edgeCases\` | hi-ogawa | ✅ Clean | +1 / -0 | — |
| #12356 | feat\(random\): spread values by magnitude with \`edgeCases\` | hi-ogawa | ✅ Clean | +1 / -0 | — |
| #12227 | feat: enable trace timeline by default | hi-ogawa | ✅ Clean | +8 / -0 | — |
| #12355 | chore\(deps\): update dependency local-pkg to v2 | renovate | ✅ Clean | +1 / -0 | — |
| #12354 | fix\(deps\): update all non-major dependencies | renovate | ✅ Clean | +1 / -0 | — |
| #12352 | feat\(pool\): add @​vitest/pool-node-instances | magurotuna | ✅ Clean | +5 / -6 | — |
| #12346 | feat\(reporter\): html reporter to embed coverage when \`singleFile\` | AriPerkkio | ✅ Clean | +1 / -0 | — |
| #12345 | feat\(ui\): combine trace viewer and live preview | sheremet-va | ✅ Clean | +1 / -0 | — |
| #12224 | chore\(deps\): update dependency @​vite-pwa/vitepress to v2 | renovate | ✅ Clean | +1 / -2 | — |
| #12343 | feat\(random\): add magnitude spread option to \`random.float\(\)\` | hi-ogawa | 💥 **Conflict** (2 files) | +6 / -4 | — |
| #12212 | feat\(ui\): add TraceView playback mode | AriPerkkio | 💥 **Conflict** (1 file) | +3 / -55 | ⏳ *Stale (55 commits behind)* |
| #12344 | docs: add recipe for generators with \`context.random\` | hi-ogawa | ✅ Clean | +7 / -4 | — |
| #12271 | fix\(reporters\): replace flatted in blob and HTML report | hi-ogawa | ✅ Clean | +49 / -6 | — |
| #12187 | fix\(cache\): re-resolve imports of cached modules | sheremet-va | 💥 **Conflict** (2 files) | +1 / -62 | ⏳ *Stale (62 commits behind)* |
| #12294 | feat\(experimental\): add \`preBundleEnvironment\` | magurotuna | 💥 **Conflict** (1 file) | +7 / -17 | ⏳ *Stale (17 commits behind)* |
| #12282 | fix!: apply mocks correctly in non-isolated workers | sheremet-va | ✅ Clean | +3 / -19 | ⏳ *Stale (19 commits behind)* |
| #12286 | fix\(browser\): limit artifact file name length | nomadical | ✅ Clean | +1 / -22 | ⏳ *Stale (22 commits behind)* |
| #12236 | feat\(pool\): add support for \`// @​vitest-isolate\` pragma | AriPerkkio | ✅ Clean | +2 / -51 | ⏳ *Stale (51 commits behind)* |
| #12011 | fix\(experimental\): record the imports a test file leaves loading \(fix #12010\) | maschwenk | ✅ Clean | +1 / -29 | ⏳ *Stale (29 commits behind)* |
| #12268 | fix\(spy\): keep restoring mocks when one restore throws \(fixes #12080\) | aliamanatali | ✅ Clean | +1 / -29 | ⏳ *Stale (29 commits behind)* |
| #11740 | feat: support Vite's full bundle mode | sheremet-va | 💥 **Conflict** (4 files) | +11 / -38 | ⏳ *Stale (38 commits behind)* |
| #12228 | test\(ui\): add trace playback review fixture | hi-ogawa | 💥 **Conflict** (1 file) | +4 / -55 | ⏳ *Stale (55 commits behind)* |
| #12149 | feat\(experimental\): implement sync module runner with lazy evaluation | sheremet-va | 💥 **Conflict** (5 files) | +52 / -64 | ⏳ *Stale (64 commits behind)* |
| #11800 | ci: debug browser hangs and page crashes | sheremet-va | ✅ Clean | +3 / -183 | ⏳ *Stale (183 commits behind)* |
| #12055 | fix\(fakeTimers\): keep stale timer references working | sheremet-va | ✅ Clean | +1 / -93 | ⏳ *Stale (93 commits behind)* |
| #12029 | fix: track glob matches of deleted files in \`--changed\` | sheremet-va | ✅ Clean | +1 / -102 | ⏳ *Stale (102 commits behind)* |
| #11979 | feat\(experimental\): add \`affectedBy\` to test specifications | sheremet-va | 💥 **Conflict** (1 file) | +1 / -114 | ⏳ *Stale (114 commits behind)* |
| #11757 | User-oriented performance reporting. | cpojer | 💥 **Conflict** (1 file) | +2 / -209 | ⏳ *Stale (209 commits behind)* |
| #11909 | feat\(reporters\): add showCodeFrame option to junit | hoanle0126 | 💥 **Conflict** (1 file) | +1 / -135 | ⏳ *Stale (135 commits behind)* |
| #11848 | fix\(browser\): name trace attachments by file name \(fix #9006\) | francesco-agnoletto | ✅ Clean | +2 / -158 | ⏳ *Stale (158 commits behind)* |
| #11643 | fix\(browser\): report mock conflicts between non-isolated files | sheremet-va | 💥 **Conflict** (3 files) | +1 / -252 | ⏳ *Stale (252 commits behind)* |
| #11602 | fix: report runtime events in the order they were sent | sheremet-va | 💥 **Conflict** (1 file) | +1 / -279 | ⏳ *Stale (279 commits behind)* |
| #10627 | fix: clipped \`fullPage\` screenshots | macarie | ✅ Clean | +1 / -702 | ⏳ *Stale (702 commits behind)* |
| #10691 | feat: custom IO operations for \`toMatchScreenshot\` screenshots | macarie | 💥 **Conflict** (5 files) | +1 / -664 | ⏳ *Stale (664 commits behind)* |
| #10275 | feat: add an official skill | sheremet-va | ✅ Clean | +1 / -844 | ⏳ *Stale (844 commits behind)* |

### 💥 Cross-Conflicts Between Open PRs
> These PRs are individually compatible with `main`, but merging one will cause the other to conflict.

| PR Pair | Category | Conflicting Files | Detail |
|---|---|---|---|
| #11848 ⚔️ #12286 | `content` | `packages/browser-playwright/src/commands/trace.ts` | CONFLICT \(content\): Merge conflict in packages/browser-playwright/src/commands/trace.ts |
| #12011 ⚔️ #12282 | `content` | `packages/vitest/src/runtime/moduleRunner/moduleRunner.ts` | CONFLICT \(content\): Merge conflict in packages/vitest/src/runtime/moduleRunner/moduleRunner.ts |
| #12224 ⚔️ #12354 | `content` | `pnpm-lock.yaml` | CONFLICT \(content\): Merge conflict in pnpm-lock.yaml |
| #12345 ⚔️ #12346 | `content` | `packages/ui/client/components/Coverage.vue` | CONFLICT \(content\): Merge conflict in packages/ui/client/components/Coverage.vue |
| #12352 ⚔️ #12354 | `content` | `pnpm-lock.yaml`, `pnpm-workspace.yaml` | CONFLICT \(content\): Merge conflict in pnpm-lock.yaml; CONFLICT \(content\): Merge conflict in pnpm-workspace.yaml |
| #12354 ⚔️ #12355 | `content` | `packages/vitest/package.json` | CONFLICT \(content\): Merge conflict in packages/vitest/package.json |
| #12356 ⚔️ #12357 | `content` | `docs/api/random.md`, `packages/utils/src/random-source.ts`, `test/unit/test/random-source.test.ts`, `test/unit/test/shrink.test.ts` | CONFLICT \(content\): Merge conflict in docs/api/random.md; CONFLICT \(content\): Merge conflict in packages/utils/src/random-source.ts; CONFLICT \(content\): Merge conflict in test/unit/test/random-source.test.ts; CONFLICT \(content\): Merge conflict in test/unit/test/shrink.test.ts |

### 🚂 Candidate Merge Trains / Unified CI
> Independent groups verified sequentially in memory without interference.

<details>
<summary><b>Batch 1 (train-52018966)</b>: 17 PRs (<b>#10275</b> → <b>#10627</b> → <b>#11800</b> → <b>#11848</b> → <b>#12011</b> → <b>#12029</b> → <b>#12055</b> → <b>#12224</b> → <b>#12227</b> → <b>#12236</b> → <b>#12268</b> → <b>#12271</b> → <b>#12344</b> → <b>#12345</b> → <b>#12352</b> → <b>#12355</b> → <b>#12356</b>)</summary>

- **Merge Order:** **#10275** → **#10627** → **#11800** → **#11848** → **#12011** → **#12029** → **#12055** → **#12224** → **#12227** → **#12236** → **#12268** → **#12271** → **#12344** → **#12345** → **#12352** → **#12355** → **#12356**
- **Resulting Tree OID:** `6f2618d1ea67fc80d5e7c5281f8efbe64e11c604`
- **Modified Files:** 126
- **Verified by Real Commit Chain:** No ❌
</details>

<details>
<summary><b>Batch 2 (train-86158506)</b>: 5 PRs (<b>#12282</b> → <b>#12286</b> → <b>#12346</b> → <b>#12354</b> → <b>#12357</b>)</summary>

- **Merge Order:** **#12282** → **#12286** → **#12346** → **#12354** → **#12357**
- **Resulting Tree OID:** `a61d44665b265f6f81029bbc3ab39f15e1318b5d`
- **Modified Files:** 47
- **Verified by Real Commit Chain:** No ❌
</details>
