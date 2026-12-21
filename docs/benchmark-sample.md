# Sample Real-World Report: `vitest-dev/vitest`

Captured verbatim with:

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

> Generado en **26751 ms** con **Git git version 2.55.0.windows.2** (`native-trees-2.45+`) el 2026-12-21T04:53:21.127Z.

## Rama Base: `main`

| Métrica | Total |
|---|---|
| PRs Analizados | **35** |
| ✅ Limpios con Base | **22** |
| 💥 Conflicto con Base | **13** |
| 💤 No-Op / Vacíos | **0** |
| ⏳ Base Desactualizada (Stale) | **23** |
| 🚂 Lotes de Merge Trains | **2** |

### Diagnóstico de PRs Abiertos

| PR | Título | Autor | Estado Base | Ahead/Behind | Relaciones / Alertas |
|---|---|---|---|---|---|
| #12357 | feat\(random\): spread floats by magnitude with \`edgeCases\` | hi-ogawa | ✅ Limpio | +1 / -0 | — |
| #12356 | feat\(random\): spread values by magnitude with \`edgeCases\` | hi-ogawa | ✅ Limpio | +1 / -0 | — |
| #12227 | feat: enable trace timeline by default | hi-ogawa | ✅ Limpio | +8 / -0 | — |
| #12355 | chore\(deps\): update dependency local-pkg to v2 | renovate | ✅ Limpio | +1 / -0 | — |
| #12354 | fix\(deps\): update all non-major dependencies | renovate | ✅ Limpio | +1 / -0 | — |
| #12352 | feat\(pool\): add @​vitest/pool-node-instances | magurotuna | ✅ Limpio | +5 / -6 | — |
| #12346 | feat\(reporter\): html reporter to embed coverage when \`singleFile\` | AriPerkkio | ✅ Limpio | +1 / -0 | — |
| #12345 | feat\(ui\): combine trace viewer and live preview | sheremet-va | ✅ Limpio | +1 / -0 | — |
| #12224 | chore\(deps\): update dependency @​vite-pwa/vitepress to v2 | renovate | ✅ Limpio | +1 / -2 | — |
| #12343 | feat\(random\): add magnitude spread option to \`random.float\(\)\` | hi-ogawa | 💥 **Conflicto** (2 archivos) | +6 / -4 | — |
| #12212 | feat\(ui\): add TraceView playback mode | AriPerkkio | 💥 **Conflicto** (1 archivos) | +3 / -55 | ⏳ *Stale (55 commits atrás)* |
| #12344 | docs: add recipe for generators with \`context.random\` | hi-ogawa | ✅ Limpio | +7 / -4 | — |
| #12271 | fix\(reporters\): replace flatted in blob and HTML report | hi-ogawa | ✅ Limpio | +49 / -6 | — |
| #12187 | fix\(cache\): re-resolve imports of cached modules | sheremet-va | 💥 **Conflicto** (2 archivos) | +1 / -62 | ⏳ *Stale (62 commits atrás)* |
| #12294 | feat\(experimental\): add \`preBundleEnvironment\` | magurotuna | 💥 **Conflicto** (1 archivos) | +7 / -17 | ⏳ *Stale (17 commits atrás)* |
| #12282 | fix!: apply mocks correctly in non-isolated workers | sheremet-va | ✅ Limpio | +3 / -19 | ⏳ *Stale (19 commits atrás)* |
| #12286 | fix\(browser\): limit artifact file name length | nomadical | ✅ Limpio | +1 / -22 | ⏳ *Stale (22 commits atrás)* |
| #12236 | feat\(pool\): add support for \`// @​vitest-isolate\` pragma | AriPerkkio | ✅ Limpio | +2 / -51 | ⏳ *Stale (51 commits atrás)* |
| #12011 | fix\(experimental\): record the imports a test file leaves loading \(fix #12010\) | maschwenk | ✅ Limpio | +1 / -29 | ⏳ *Stale (29 commits atrás)* |
| #12268 | fix\(spy\): keep restoring mocks when one restore throws \(fixes #12080\) | aliamanatali | ✅ Limpio | +1 / -29 | ⏳ *Stale (29 commits atrás)* |
| #11740 | feat: support Vite's full bundle mode | sheremet-va | 💥 **Conflicto** (4 archivos) | +11 / -38 | ⏳ *Stale (38 commits atrás)* |
| #12228 | test\(ui\): add trace playback review fixture | hi-ogawa | 💥 **Conflicto** (1 archivos) | +4 / -55 | ⏳ *Stale (55 commits atrás)* |
| #12149 | feat\(experimental\): implement sync module runner with lazy evaluation | sheremet-va | 💥 **Conflicto** (5 archivos) | +52 / -64 | ⏳ *Stale (64 commits atrás)* |
| #11800 | ci: debug browser hangs and page crashes | sheremet-va | ✅ Limpio | +3 / -183 | ⏳ *Stale (183 commits atrás)* |
| #12055 | fix\(fakeTimers\): keep stale timer references working | sheremet-va | ✅ Limpio | +1 / -93 | ⏳ *Stale (93 commits atrás)* |
| #12029 | fix: track glob matches of deleted files in \`--changed\` | sheremet-va | ✅ Limpio | +1 / -102 | ⏳ *Stale (102 commits atrás)* |
| #11979 | feat\(experimental\): add \`affectedBy\` to test specifications | sheremet-va | 💥 **Conflicto** (1 archivos) | +1 / -114 | ⏳ *Stale (114 commits atrás)* |
| #11757 | User-oriented performance reporting. | cpojer | 💥 **Conflicto** (1 archivos) | +2 / -209 | ⏳ *Stale (209 commits atrás)* |
| #11909 | feat\(reporters\): add showCodeFrame option to junit | hoanle0126 | 💥 **Conflicto** (1 archivos) | +1 / -135 | ⏳ *Stale (135 commits atrás)* |
| #11848 | fix\(browser\): name trace attachments by file name \(fix #9006\) | francesco-agnoletto | ✅ Limpio | +2 / -158 | ⏳ *Stale (158 commits atrás)* |
| #11643 | fix\(browser\): report mock conflicts between non-isolated files | sheremet-va | 💥 **Conflicto** (3 archivos) | +1 / -252 | ⏳ *Stale (252 commits atrás)* |
| #11602 | fix: report runtime events in the order they were sent | sheremet-va | 💥 **Conflicto** (1 archivos) | +1 / -279 | ⏳ *Stale (279 commits atrás)* |
| #10627 | fix: clipped \`fullPage\` screenshots | macarie | ✅ Limpio | +1 / -702 | ⏳ *Stale (702 commits atrás)* |
| #10691 | feat: custom IO operations for \`toMatchScreenshot\` screenshots | macarie | 💥 **Conflicto** (5 archivos) | +1 / -664 | ⏳ *Stale (664 commits atrás)* |
| #10275 | feat: add an official skill | sheremet-va | ✅ Limpio | +1 / -844 | ⏳ *Stale (844 commits atrás)* |

### 💥 Conflictos Cruzados entre PRs Abiertos
> Estos PRs son compatibles individualmente con `main`, pero si uno se aprueba, el otro entrará en conflicto.

| Par de PRs | Categoría | Archivos en Conflicto | Detalle |
|---|---|---|---|
| #11848 ⚔️ #12286 | `content` | `packages/browser-playwright/src/commands/trace.ts` | CONFLICT \(content\): Merge conflict in packages/browser-playwright/src/commands/trace.ts |
| #12011 ⚔️ #12282 | `content` | `packages/vitest/src/runtime/moduleRunner/moduleRunner.ts` | CONFLICT \(content\): Merge conflict in packages/vitest/src/runtime/moduleRunner/moduleRunner.ts |
| #12224 ⚔️ #12354 | `content` | `pnpm-lock.yaml` | CONFLICT \(content\): Merge conflict in pnpm-lock.yaml |
| #12345 ⚔️ #12346 | `content` | `packages/ui/client/components/Coverage.vue` | CONFLICT \(content\): Merge conflict in packages/ui/client/components/Coverage.vue |
| #12352 ⚔️ #12354 | `content` | `pnpm-lock.yaml`, `pnpm-workspace.yaml` | CONFLICT \(content\): Merge conflict in pnpm-lock.yaml; CONFLICT \(content\): Merge conflict in pnpm-workspace.yaml |
| #12354 ⚔️ #12355 | `content` | `packages/vitest/package.json` | CONFLICT \(content\): Merge conflict in packages/vitest/package.json |
| #12356 ⚔️ #12357 | `content` | `docs/api/random.md`, `packages/utils/src/random-source.ts`, `test/unit/test/random-source.test.ts`, `test/unit/test/shrink.test.ts` | CONFLICT \(content\): Merge conflict in docs/api/random.md; CONFLICT \(content\): Merge conflict in packages/utils/src/random-source.ts; CONFLICT \(content\): Merge conflict in test/unit/test/random-source.test.ts; CONFLICT \(content\): Merge conflict in test/unit/test/shrink.test.ts |

### 🚂 Candidatos para Merge Trains / CI Unificado
> Grupos independientes validados secuencialmente en memoria sin interferencia.

<details>
<summary><b>Lote 1 (train-52018966)</b>: 17 PRs (<b>#10275</b> → <b>#10627</b> → <b>#11800</b> → <b>#11848</b> → <b>#12011</b> → <b>#12029</b> → <b>#12055</b> → <b>#12224</b> → <b>#12227</b> → <b>#12236</b> → <b>#12268</b> → <b>#12271</b> → <b>#12344</b> → <b>#12345</b> → <b>#12352</b> → <b>#12355</b> → <b>#12356</b>)</summary>

- **Orden de Fusión:** **#10275** → **#10627** → **#11800** → **#11848** → **#12011** → **#12029** → **#12055** → **#12224** → **#12227** → **#12236** → **#12268** → **#12271** → **#12344** → **#12345** → **#12352** → **#12355** → **#12356**
- **Tree OID Resultante:** `6f2618d1ea67fc80d5e7c5281f8efbe64e11c604`
- **Archivos Modificados:** 126
- **Verificado por Cadena Real:** No ❌
</details>

<details>
<summary><b>Lote 2 (train-86158506)</b>: 5 PRs (<b>#12282</b> → <b>#12286</b> → <b>#12346</b> → <b>#12354</b> → <b>#12357</b>)</summary>

- **Orden de Fusión:** **#12282** → **#12286** → **#12346** → **#12354** → **#12357**
- **Tree OID Resultante:** `a61d44665b265f6f81029bbc3ab39f15e1318b5d`
- **Archivos Modificados:** 47
- **Verificado por Cadena Real:** No ❌
</details>
