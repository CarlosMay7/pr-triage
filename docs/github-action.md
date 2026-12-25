# GitHub Action

All the inputs and outputs, with their default values, are in [`action.yml`](../action.yml). These are complete workflows for the two commands.

## Report on all the open pull requests

`.github/workflows/pr-triage.yml`:

```yaml
name: PR Triage

on:
  schedule:
    - cron: '17 */4 * * *'
  workflow_dispatch:

permissions:
  contents: read
  pull-requests: read

jobs:
  triage:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
          filter: blob:none

      - uses: CarlosMay7/pr-triage@main
        id: triage
        with:
          base-branches: main
          ignore-hot-files: '*-lock.json,*-lock.yaml'

      # Optional: keep the report as JSON
      - uses: actions/upload-artifact@v7
        with:
          name: pr-triage-report
          path: ${{ steps.triage.outputs.report-path }}
```

The report is in the summary of the job. To have it in an issue too, add `issues: write` to the permissions, and `post-comment: true` and `comment-pr-number: 123` to the inputs. The same comment is updated in every run.

## Check a pull request before it enters the merge queue

`.github/workflows/merge-queue-check.yml`:

```yaml
name: Merge queue check

on:
  pull_request:
    branches: [main]
    types: [opened, synchronize, reopened, ready_for_review, edited] # edited: the base branch can change

permissions:
  contents: read
  pull-requests: read

concurrency:
  group: merge-queue-check-${{ github.ref }}
  cancel-in-progress: true

jobs:
  check-queue:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
          filter: blob:none

      - uses: CarlosMay7/pr-triage@main
        with:
          mode: check-queue
          pr-number: ${{ github.event.pull_request.number }}
```

The step fails unless the pull request is ready. With `fail-on-blocked: false` it only informs, and the next steps can use the `verdict` output: `ready`, `blocked` or `unknown`.

- **Use it as advice, not as a required check.** The result is only valid for the moment when it ran, and the queue changes later. If you do make it required, add `merge_group:` to the triggers and skip the job for that event (`if: github.event_name == 'pull_request'`): GitHub counts a skipped job as passed, and without the trigger the queue would wait for it until it times out.
- To post the result in the pull request, add `post-comment: true` to the inputs and change `pull-requests: read` to `pull-requests: write`.
- If the token cannot read the merge queue, the step fails and says so. Use the `token` input with one that can.

## Good to know

- **The checkout needs all the history** (`fetch-depth: 0`): without it, Git cannot find where the older branches started. `filter: blob:none` skips the content of the files, and Git downloads later only the ones that it needs. A shallow checkout is completed automatically.
- **Private repositories** need the credentials that `actions/checkout` leaves for Git, so do not use `persist-credentials: false`.
- **Pull requests from forks** have a read-only token. The check works, but the comment cannot be posted, which is only a warning. Do not use `pull_request_target` to avoid it unless you know its risks.
- **Use a separate job for this.** The Action installs Node.js 24, and that would change the version for the steps that come after it.
- **Nothing from the pull requests is executed.** Their commits are only read, and the titles and file names are escaped in the summary, the comment and the log.
- **Pin the version** if you need stability: replace `@main` with the SHA of a commit.
