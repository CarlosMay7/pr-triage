# `pr-triage`

> High-throughput Pull Request triage, pairwise cross-conflict diagnosis, and merge train batching powered by Git object-level `merge-ort` in an isolated ephemeral object store — **zero runtime dependencies**.

[![CI](https://github.com/CarlosMay7/pr-triage/actions/workflows/ci.yml/badge.svg)](https://github.com/CarlosMay7/pr-triage/actions)
[![Node >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org/)
[![Git >= 2.40](https://img.shields.io/badge/git-%3E%3D2.40-orange.svg)](https://git-scm.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

---

## The Problem

In active repositories, GitHub's UI only checks each Pull Request against its base branch in isolation. That hides four expensive failure modes:

1. **Silent Pairwise Cross-Conflicts:** PR #10 and PR #15 are both green against `main`, yet merging #10 immediately breaks #15.
2. **No-Op, Duplicate, and Subsumed PRs:** PRs whose net tree matches `main` (`isNoOp`), matches another PR identically (`T_A = T_B`), or is strictly contained inside another PR (`T_AB = T_B`).
3. **Stale CI Bases:** PRs whose last green check ran against an outdated `baseSha` dozens or hundreds of commits behind `main`.
4. **Merge Train Blindness:** Maintainers lack ahead-of-time batching visibility into which subsets of clean PRs can safely enter a merge queue together without textual or directory-rename interference.

---

## Architecture

```mermaid
flowchart TD
    GQL["GitHub GraphQL Client<br/>(src/github/graphql-client.ts)"] --> REF["Explicit Refspec Ingester<br/>(refs/triage/pr/N, force-push check)"]
    SBX["GitSandbox<br/>(ephemeral GIT_OBJECT_DIRECTORY<br/>+ GIT_ALTERNATE_OBJECT_DIRECTORIES)"] --> RUN["GitRunner<br/>(Git >= 2.40 detection &<br/>commit-tree fallback)"]
    REF --> P1["Phase 1: TriageAnalyzer<br/>Base evaluation via BatchMergeCoordinator"]
    RUN --> P1
    P1 --> POOL["BatchMergeCoordinator Worker Pool<br/>(K x git merge-tree --write-tree --stdin -z,<br/>binary parser & exit 128 crash recovery)"]
    POOL --> PRUNE["PathPruner v3<br/>(modifiedFiles, parentDirs, vanishedDirs,<br/>hot files & mega-PR limits)"]
    PRUNE --> P2["Phase 2: Cross-Evaluation<br/>Projected tree merge (or commit-tree fallback)"]
    P2 --> POOL2["BatchMergeCoordinator Worker Pool<br/>(deadline-aware timeBudgetMs)"]
    POOL2 --> REL["Relationship Graph<br/>(fork-safe stacked, O(N) rev-list ancestry,<br/>identical & subsumed trees)"]
    REL --> TRAIN["Phase 3: MergeTrainGrouper<br/>(greedy graph coloring + cumulative<br/>sequential 3-way verification)"]
    TRAIN --> OUT["Formatters<br/>(Console / Sanitized Markdown / JSON)"]
    OUT --> CLI["CLI (pr-triage analyze)"]
    OUT --> ACT["GitHub Action<br/>(Step Summary <= 1 MiB,<br/>sticky PR comment <= 65,536 chars)"]
```

### Key Engineering Decisions

| Decision | Why |
|---|---|
| **`git merge-tree --write-tree` inside `GitSandbox`** | Working-tree merges are slow, mutate the checkout, and leave garbage. `GitSandbox` redirects all object writes to an ephemeral `GIT_OBJECT_DIRECTORY` while reading existing objects via `GIT_ALTERNATE_OBJECT_DIRECTORIES`, preserving `.git/config` byte-for-byte and adding zero loose objects to `.git/objects`. |
| **`vanishedDirs` heuristic in `PathPruner v3`** | Checking only `modifiedFiles` and `parentDirs` misses directory rename conflicts (`PR A: git mv src/foo src/bar`, `PR B: add src/foo/new.ts`). Tracking directories that existed in `T_base` and became empty in `T_i` prunes 61–93% of disjoint pairs in real repos while still capturing `CONFLICT (file location)`. |
| **Multi-process `--stdin -z` worker pool with binary state machine** | Conflict output contains **two** `\0\0` terminators per block, so `.split('\0\0')` corrupts parsing. A strict byte-level state machine parses clean and conflict blocks, filters `Auto-merging` pseudo-conflicts, recovers from `exit 128` fatal errors (e.g. unrelated histories) by restarting only the remaining chunk, and scales across up to `min(availableParallelism, 4)` worker processes. |
| **Cumulative verification in `MergeTrainGrouper`** | Pairwise compatibility is **not transitive** in `merge-ort`. If PR A moves `src/foo/x.ts -> src/bar/x.ts`, PR B moves `src/foo/y.ts -> src/bar/y.ts`, and PR C adds `src/foo/new.ts`, all three pairs merge cleanly — yet `(A + B) + C` empties `src/foo/` and triggers `CONFLICT (file location)`. Every greedy-colored train is sequentially re-verified (`T^(j) = merge(T_base, T^(j-1), T_j)`), expelling incompatible PRs. |
| **`commit-tree` fallback for Git 2.40–2.44** | Passing raw `Tree OID`s to `merge-tree --merge-base` requires Git >= 2.45, leaving Ubuntu 24.04 LTS (Git 2.43) and Debian 12 unsupported. Wrapping each clean projected tree `T_i` in one synthetic commit with parent `B` adds only O(N) lightweight objects inside the sandbox and produces identical verdicts on Git 2.40–2.44 (verified in CI on Git 2.40.4). |
| **O(N) ancestry lookup & global `timeBudgetMs`** | Per-PR `rev-list --left-right --count` runs with bounded concurrency and caches shared `lastCiBaseSha` distances. `includesCommitsOfPRs` computes `rev-list baseSha..headSha` sets at most once per candidate PR in O(N) and checks strict-subset ancestry in O(1) in memory. A monotonic deadline across Phases 1–3 marks unevaluated pairs as `skipped: 'time_budget_exceeded'` and returns `partial: true` without hanging. |

---

## Real-World Benchmarks

Measured end-to-end with the compiled CLI (`node dist/cli/index.js analyze --base main`) on fresh blobless partial clones (`git clone --filter=blob:none --no-checkout`) on `2026-12-21` (Windows, `git version 2.55.0.windows.2`, `native-trees-2.45+`). Wall-clock times include network fetching of PR refs and lazy blobs.

| Repository | `main` SHA | Open PRs | Clean | Base Conflicts | Errors | Stale | Pairs Pruned | Pairs Evaluated | Cross-Conflicts | Merge Trains (sizes) | Time |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|
| [`colinhacks/zod`](https://github.com/colinhacks/zod) | `a68a1aee7b3b` | 20 | 9 | 11 | 0 | 16 | 22 / 36 (**61.1%**) | 14 | **1** | 2 (`8`, `1`) | 12.6 s |
| [`vitest-dev/vitest`](https://github.com/vitest-dev/vitest) | `eb03e649296d` | 35 | 22 | 13 | 0 | 23 | 202 / 231 (**87.4%**) | 29 | **7** | 2 (`17`, `5`) | 29.4 s |
| [`honojs/hono`](https://github.com/honojs/hono) | `d21b2d8711dc` | 96 | 21 | 75 | 0 | 95 | 195 / 210 (**92.9%**) | 15 | 0 | 1 (`21`) | 74.7 s |

All three runs returned `partial: false`, `0` git errors, and left zero `refs/triage/*` references behind.

### Real Cross-Conflict Excerpt (`vitest-dev/vitest`)

Individual PRs that both merged cleanly against `main`, caught colliding before merge:

| PR Pair | Category | Conflicting Files |
|---|---|---|
| `#11848` vs `#12286` | `content` | `packages/browser-playwright/src/commands/trace.ts` |
| `#12011` vs `#12282` | `content` | `packages/vitest/src/runtime/moduleRunner/moduleRunner.ts` |
| `#12345` vs `#12346` | `content` | `packages/ui/client/components/Coverage.vue` |
| `#12356` vs `#12357` | `content` | `docs/api/random.md`, `packages/utils/src/random-source.ts`, `test/unit/test/random-source.test.ts`, `test/unit/test/shrink.test.ts` |
| `#12224` vs `#12354` | `content` | `pnpm-lock.yaml` *(filterable via `--ignore-hot-files`)* |
| `#12352` vs `#12354` | `content` | `pnpm-lock.yaml`, `pnpm-workspace.yaml` |
| `#12354` vs `#12355` | `content` | `packages/vitest/package.json` |

See the full verbatim Markdown report in [`docs/benchmark-sample.md`](./docs/benchmark-sample.md).

---

## Quickstart

### CLI Usage

Requires **Node.js >= 22** and **Git >= 2.40**.

```bash
# Run directly with npx inside any cloned repository
npx @carlosmay7/pr-triage analyze

# Analyze specific base branch(es) and emit Markdown or JSON
npx @carlosmay7/pr-triage analyze \
  --repo owner/repo \
  --base main \
  --format markdown \
  --output triage-report.md \
  --ignore-hot-files "pnpm-lock.yaml,package-lock.json" \
  --stale-threshold 15 \
  --time-budget 60000
# Pre-check a PR against active GitHub Merge Queue entries (exit 0 if clean, 1 if blocked)
npx @carlosmay7/pr-triage check-queue --pr 42 --base main --format markdown
```

Token resolution order: `--token` → `GITHUB_TOKEN` → `GH_TOKEN` → `gh auth token`.

Run `npx @carlosmay7/pr-triage --help` for all flags (`--cwd`, `--max-files`, `--ci`, `--version`, etc.).

### GitHub Action

Use the composite GitHub Action to write a sanitized Markdown Step Summary (`<= 1 MiB`) and optionally upsert a sticky PR comment (`<= 65,536` chars) with minimal permissions. See [`docs/github-action.md`](./docs/github-action.md) for the complete workflow example, `fetch-depth: 0` + `filter: blob:none` guidance, security notes, and full inputs/outputs reference.

---

## Project Structure

```text
action.yml                     # Composite GitHub Action definition
docs/
├── benchmark-sample.md        # Real OSS Markdown output (vitest-dev/vitest)
└── github-action.md           # Action workflow guide & inputs/outputs reference
src/
├── types.ts                   # RFC v3.0 data contracts
├── triage.ts                  # End-to-end runTriage() orchestrator
├── index.ts                   # Public library exports
├── core/
│   ├── git-sandbox.ts         # Ephemeral GIT_OBJECT_DIRECTORY isolation
│   ├── git-runner.ts          # Git execution, version check & commit-tree helper
│   ├── binary-parser.ts       # merge-tree --stdin -z binary state machine
│   ├── batch-merge.ts         # Multi-process worker pool & exit 128 recovery
│   ├── pruner.ts              # PathPruner v3 with vanishedDirs & hot files
│   ├── train-grouper.ts       # Greedy graph coloring & cumulative verification
│   └── analyzer.ts            # Phases 1–3, O(N) ancestry & time budget
├── github/
│   ├── graphql-client.ts      # Paginated open PR GraphQL client
│   ├── ref-ingester.ts        # Explicit refspec fetch, mismatch check & cleanup
│   └── index.ts               # GitHub module exports
├── formatters/
│   ├── markdown.ts            # Sanitized Markdown & truncation formatter
│   └── console.ts             # ANSI-safe terminal output formatter
├── cli/
│   └── index.ts               # Zero-dependency CLI (node:util parseArgs)
└── action/
    └── index.ts               # GitHub Action entrypoint (summary & sticky comment)
```

---

## Verification Test Matrix

CI runs the full suite across an **8-job matrix** (Node 22 & 24 × Git 2.40.4, Git 2.45.4, Git latest on Ubuntu, and Windows latest) against real ephemeral Git repositories:

| Suite | Verifies |
|---|---|
| `tests/asymmetric-rename.test.ts` | **RFC Test 2:** Cross-conflicts and clean merges across asymmetric renames on `main` |
| `tests/pruner.test.ts` | **RFC Test 3:** `vanishedDirs` directory rename vs new file (`CONFLICT (file location)`), hot files, mega-PR limits |
| `tests/binary-parser.test.ts` | **RFC Test 4:** Double `\0\0` grammar, `Auto-merging` filtering, `oidLabels` word boundaries, `exit 128` recovery |
| `tests/train-grouper.test.ts` | **RFC Test 5:** Cooperative directory rename non-transitivity, train expulsion, real commit-chain verification |
| `tests/analyzer.test.ts` | **RFC Test 6:** Fork safety, stacked PRs, identical/subsumed trees, stale CI metadata, Git 2.40–2.44 fallback |
| `tests/git-sandbox.test.ts` | **RFC Test 7:** Zero `.git/objects` pollution, byte-for-byte `.git/config` preservation, sandboxed `commit-tree` |
| `tests/differential.test.ts` | **RFC Test 8:** Verdict, conflict category, and exact `treeOid` parity against real sequential commit merges |
| `tests/perf.test.ts` | Worker pool equivalence (`concurrency: 1/2/4`), O(N) ancestry, `lastCiBaseSha` cache, time budgets & early timeouts |
| `tests/formatters.test.ts` | Markdown/HTML/mention sanitization, balanced `<details>` truncation, ANSI stripping |
| `tests/github/*.test.ts` | Paginated GraphQL ingestion, explicit refspecs, force-push detection, shallow/CI mode |
| `tests/cli/*.test.ts` | End-to-end offline `runTriage` + CLI argument parsing & credential redaction |
| `tests/action/action.test.ts` | Composite action input parsing, `<= 1 MiB` summary, `<= 65,536` char sticky comment, secret redaction |
| `tests/merge-queue.test.ts` | Merge Queue pre-check (`check-queue`), pairwise & cooperative non-transitive queue-tail conflicts, fallback mode |

### Future Work

- **Automated Merge Queue Feeder:** Optionally auto-enqueue the largest conflict-free `MergeTrainCandidate` via GitHub's `enqueuePullRequest` GraphQL mutation once required reviews and CI checks pass.

### Development

```bash
git clone https://github.com/CarlosMay7/pr-triage.git
cd pr-triage
npm ci
npm run build
npm test
```

---

## License

[MIT](./LICENSE) © 2026 [Carlos May](https://github.com/CarlosMay7)
