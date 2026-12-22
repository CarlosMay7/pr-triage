# GitHub Action Usage (`pr-triage`)

`pr-triage` runs as a **stateless diagnostic advisor** before GitHub Merge Queue: it inspects open Pull Requests in memory using isolated Git `merge-ort` operations and reports cross-PR conflicts, no-op/duplicate/subsumed PRs, stale CI, and verified merge-train candidates.

## Recommended Workflow

Copy this example into `.github/workflows/pr-triage.yml`:

```yaml
name: PR Triage

on:
  push:
    branches: [main]
  schedule:
    - cron: '0 */4 * * *'
  workflow_dispatch:

# Cancel superseded runs during push bursts
concurrency:
  group: pr-triage-${{ github.ref }}
  cancel-in-progress: true

permissions:
  contents: read
  pull-requests: read
  # Add `pull-requests: write` ONLY if you enable `post-comment: 'true'`.

jobs:
  triage:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository (full history, blobless filter)
        uses: actions/checkout@v4
        with:
          fetch-depth: 0
          filter: blob:none

      - name: Run PR Triage
        id: triage
        uses: CarlosMay7/pr-triage@main
        with:
          base-branches: main
          stale-threshold: '10'
          max-files-per-pr: '500'
          time-budget-ms: '60000'
          ignore-hot-files: 'package-lock.json,pnpm-lock.yaml'
          write-summary: 'true'

      - name: Upload JSON report
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: pr-triage-report
          path: ${{ steps.triage.outputs.report-path }}
```

### Why `fetch-depth: 0` and `filter: blob:none`?

A shallow checkout (`fetch-depth: 1`) cannot compute merge bases for PRs branched before the cutoff commit and fails with `fatal: refusing to merge unrelated histories`. Configuring `fetch-depth: 0` with `filter: blob:none` keeps the full commit graph while fetching blobs lazily. If the checkout is still shallow, `pr-triage` in CI mode automatically runs `git fetch --unshallow --filter=blob:none origin` before analysis.

> **Never pass `--filter` in a developer's local clone.** That behavior is strictly restricted to CI mode (`ciMode: true`).

## Security Notes

- **Never use `pull_request_target` to execute untrusted fork code.** `pr-triage` only reads Git objects and PR metadata; run it on `push`, `schedule`, or `workflow_dispatch`.
- **Minimal permissions:** use `contents: read` and `pull-requests: read` by default. Grant `pull-requests: write` **only** when `post-comment: 'true'` is enabled.
- **Input & output safety:** PR titles, branch names, file paths, and conflict messages are escaped against Markdown/HTML injection and `@mention` spam (`@\u200b`). Step summaries are capped at **1 MiB** (UTF-8 bytes) and PR comments at **65,536 characters**.
- **Secret handling:** tokens are never logged or included in error messages.

## Optional Sticky PR Comment

To maintain a single updated comment (`<!-- pr-triage-report -->`) on a tracking issue or PR:

```yaml
permissions:
  contents: read
  pull-requests: write

# Inside job steps:
      - name: Run PR Triage with sticky comment
        uses: CarlosMay7/pr-triage@main
        with:
          post-comment: 'true'
          comment-pr-number: '42'
```

## Merge Queue Pre-Check (`mode: check-queue`)

Run a fast read-only check on every PR targeting a Merge Queue-enabled branch (e.g. `Dev`) before enqueueing it:

```yaml
name: Merge Queue Pre-Check (Dev)

on:
  pull_request:
    branches: [Dev]

permissions:
  contents: read
  pull-requests: read # use write only if post-comment: 'true'

concurrency:
  group: pr-triage-mq-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  check-queue:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          ref: Dev
          fetch-depth: 0
          filter: blob:none

      - name: Pre-check against Dev Merge Queue
        uses: CarlosMay7/pr-triage@v0.1.0
        with:
          mode: check-queue
          base-branches: Dev
          pr-number: ${{ github.event.pull_request.number }}
          fail-on-blocked: 'true'
          write-summary: 'true'
```

## Inputs

| Input | Required | Default | Description |
|---|---|---|---|
| `mode` | No | `'analyze'` | Execution mode: `'analyze'` or `'check-queue'`. |
| `pr-number` | Conditional | `''` | Candidate PR number (required when `mode` is `'check-queue'`). |
| `fail-on-blocked` | No | `'true'` | In `check-queue` mode, fail the step (exit 1) when blocked. |
| `token` | No | `${{ github.token }}` | GitHub token for GraphQL metadata and optional comments. |
| `repository` | No | `${{ github.repository }}` | Repository slug in `owner/repo` format. |
| `base-branches` | No | `''` | Optional comma-separated list of base branch names. |
| `stale-threshold` | No | `'10'` | Commits behind base (or last CI base) before marking a PR stale. |
| `max-files-per-pr` | No | `'500'` | Max changed files per PR before skipping pairwise checks. |
| `time-budget-ms` | No | `'60000'` | Overall time budget in milliseconds before returning a partial report. |
| `ignore-hot-files` | No | `''` | Optional comma-separated hot file globs ignored during pruning. |
| `write-summary` | No | `'true'` | Append Markdown report to `GITHUB_STEP_SUMMARY` (≤ 1 MiB UTF-8). |
| `post-comment` | No | `'false'` | Create or update sticky comment (`<!-- pr-triage-report -->`). |
| `comment-pr-number` | Conditional | `''` | Target PR/issue number (required when `post-comment` is `'true'`). |
| `working-directory` | No | `'.'` | Path to the checked-out Git repository. |

## Outputs

| Output | Description |
|---|---|
| `partial` | `'true'` if the run stopped early due to `time-budget-ms`, else `'false'`. |
| `total-prs` | Total number of open PRs analyzed. |
| `base-conflicts` | Number of PRs conflicting directly with their base branch. |
| `cross-conflicts` | Number of PR pairs with cross-PR conflicts. |
| `merge-trains` | Number of candidate merge trains computed. |
| `report-path` | Filesystem path to the serialized JSON report. |
| `can-enqueue` | In `check-queue` mode, `'true'` if the candidate PR can cleanly enter the Merge Queue, else `'false'`. |
