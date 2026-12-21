# `pr-triage` 🚦

> High-throughput Pull Request triage, cross-conflict diagnosis, and merge train batching using Git object-level mechanics (`merge-ort`) in an isolated ephemeral object store.

[![CI](https://github.com/CarlosMay7/pr-triage/actions/workflows/ci.yml/badge.svg)](https://github.com/CarlosMay7/pr-triage/actions)
[![npm version](https://img.shields.io/npm/v/@carlosmay7/pr-triage.svg)](https://www.npmjs.com/package/@carlosmay7/pr-triage)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

---

## The Problem

In high-velocity repositories with multiple active contributors, open Pull Requests suffer from blind spots invisible to GitHub's standard interface:

1. **Silent Pairwise Cross-Conflicts:** PR #10 and PR #15 are both green against `main`, but merging #10 immediately breaks #15.
2. **"No-Op" & Subsumed PRs:** PRs whose changes have already been introduced, are exact duplicates ($T_A = T_B$), or are fully contained within another PR ($T_{AB} = T_B$).
3. **Stale CI Bases:** PRs whose checks passed against a base commit 50 commits behind the current branch head.
4. **Merge Train Blindness:** Lack of ahead-of-time batching intelligence to know which subsets of PRs can enter CI validation concurrently without semantic interference.

---

## Architectural Principles (RFC v3.0)

- **Zero Repository Pollution (`GitSandbox`):** No orphaned objects in `.git/objects` and zero changes to `.git/config` by redirecting writes to an isolated ephemeral `GIT_OBJECT_DIRECTORY` backed by `GIT_ALTERNATE_OBJECT_DIRECTORIES`.
- **$O(N^2)$ Pairwise Pruning (`PathPruner v3`):** Pre-filtering using touched files (`modifiedFiles`), ancestor directories (`parentDirs`), and vanished directories (`vanishedDirs`). Eliminates 90%+ of merge evaluations while safely capturing directory rename conflicts (`CONFLICT (file location)`).
- **Binary Streaming Protocol (`--stdin -z`):** Multi-task batch execution with state machine parsing, auto-merge filtering, and crash recovery (`exit 128` resilience).
- **Cumulative Merge Train Verification:** Greedy graph partitioning followed by sequential 3-way verification ($T^{(j)} = \text{merge}(T_{base}, T^{(j-1)}, T_j)$) to prevent non-transitive cooperative rename collisions.

---

## Project Structure

```text
src/
├── types.ts                   # Hardened data contracts (RFC v3.0)
├── core/
│   ├── git-sandbox.ts         # Ephemeral GIT_OBJECT_DIRECTORY isolation
│   ├── git-runner.ts          # Git process execution & version validation
│   ├── binary-parser.ts       # merge-tree --stdin -z binary stream parser
│   ├── batch-merge.ts         # Resilient batch execution with crash recovery
│   ├── pruner.ts              # PathPruner v3 with vanishedDirs heuristics
│   ├── train-grouper.ts       # Greedy graph coloring & cumulative verification
│   └── analyzer.ts            # Phase 1, Phase 2, and PR relationship hierarchy
├── github/                    # GitHub GraphQL ingestion & ref fetcher
│   ├── graphql-client.ts      # Paginated open PR GraphQL client
│   ├── ref-ingester.ts        # Explicit refspec fetch, mismatch check & cleanup
│   └── index.ts               # GitHub module exports
├── formatters/
│   ├── markdown.ts            # Sanitized Markdown for GitHub Step Summary
│   └── console.ts             # Pretty CLI output for local terminal
└── index.ts                   # Public library exports
```

---

## Quickstart

### Installation

```bash
npm install -g @carlosmay7/pr-triage
# or run directly with npx:
npx @carlosmay7/pr-triage analyze
```

### Development & Testing

```bash
# Clone the repository
git clone https://github.com/CarlosMay7/pr-triage.git
cd pr-triage

# Install dependencies
npm install

# Run the full test suite (ephemeral git repositories in memory)
npm test

# Build TypeScript to dist/
npm run build
```

---

## Verification Test Matrix

The following RFC v3.0 verification suites currently run against real ephemeral Git repositories created on disk (Tests 1, 2, and 8 are planned):

| Test | Suite | Verifies |
|---|---|---|
| **Test 3** | `tests/pruner.test.ts` | `vanishedDirs` directory rename vs new file conflict detection |
| **Test 4** | `tests/binary-parser.test.ts` | Binary parser with double `\0\0` grammar, auto-merging filter & exit 128 crash recovery |
| **Test 5** | `tests/train-grouper.test.ts` | Cooperative directory rename non-transitivity & merge train expulsion |
| **Test 6** | `tests/analyzer.test.ts` | Fork safety, stacked PRs, identical trees, commit inclusion & subsumption |
| **Test 7** | `tests/git-sandbox.test.ts` | Zero object pollution in `.git/objects` and byte-for-byte `.git/config` preservation |
| **Formatters** | `tests/formatters.test.ts` | `@` mention sanitization and Markdown table safety |

---

## License

MIT © [Carlos May](https://github.com/CarlosMay7)
