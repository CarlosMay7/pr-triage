# pr-triage

[![CI](https://github.com/CarlosMay7/pr-triage/actions/workflows/ci.yml/badge.svg)](https://github.com/CarlosMay7/pr-triage/actions)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

Find out which open pull requests will break each other **before** you merge them.

GitHub only checks each pull request against its base branch. `pr-triage` also merges the open ones with each other, in the same way that GitHub would, and tells you what happens. It works on your local clone without changing anything in it.

| Command | Question that it answers |
|---|---|
| `analyze` | Which open pull requests conflict with each other, which ones are empty or repeated, and which ones can be merged together? |
| `check-queue` | Will this pull request still merge after everything that is ahead of it in the merge queue? |

```text
$ pr-triage analyze
  [CLEAN]    #1 "Add coupons" by @ana
  [CLEAN]    #2 "Add gift cards" by @dev
  [CLEAN]    #3 "Update zod" by @renovate
  [CONFLICT] #4 "Change the timeout" by @dev [stale(-12)]
             config.ts
  [NO-OP]    #5 "Already merged" by @dev

  💥 Cross-PR Conflicts:
     #1 vs #2 -> app.ts

  🚂 Candidate Merge Trains:
     1. #1 -> #3 (2 files)
     2. #2 (2 files)
```

**A real case.** On 21 December 2026 it reported that [#12345](https://github.com/vitest-dev/vitest/pull/12345) and [#12346](https://github.com/vitest-dev/vitest/pull/12346) of vitest, two open pull requests without conflicts, would conflict in `Coverage.vue`. The next day #12346 was merged, and #12345 was left with a conflict in that file.

## Quickstart

You need Node.js 22 or later, Git 2.39 or later, and a clone of the repository.

```bash
npx --allow-git=root github:CarlosMay7/pr-triage analyze
```

```bash
npx --allow-git=root github:CarlosMay7/pr-triage check-queue --pr 42
```

`--allow-git=root` lets npm 12 install from GitHub; the older versions ignore it. The token is read from `GITHUB_TOKEN`, `GH_TOKEN` or `gh auth token`. These are the options that you may need; `--help` has all of them, with the exit codes:

| Option | When to use it |
|---|---|
| `--merge-method squash` | Your repository squashes the pull requests. It matters when some are stacked on others. `check-queue` reads it from the queue. |
| `--remote upstream` | `origin` is your fork, and the pull requests are in another repository. |
| `--base main` | You only want the pull requests of one base branch. |
| `--ignore-hot-files "*-lock.json"` | There are too many conflicts in lockfiles. They are listed apart. |
| `--time-budget 300000` | The report is partial for lack of time. The default is one minute. |
| `--format markdown`, `--format json` | You want to share the report ([sample](./tests/snapshots/analyze.md)) or to process it. |

## GitHub Action

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0
    filter: blob:none
- uses: CarlosMay7/pr-triage@main
```

It writes the report to the summary of the job. See the [complete workflows](./docs/github-action.md) for both commands, with the permissions that they need.

## Reading the report

| Label | Meaning |
|---|---|
| no-op | Merging it changes nothing. |
| dup | It gives exactly the same result as another pull request. |
| includes | It contains all the commits of another one. |
| subsumed | It adds nothing once the other one is merged. |
| stacked | Its base branch is the branch of another pull request. |
| stale | It is many commits behind its base branch (more than 10 by default). |
| draft | GitHub does not merge it until it is ready for review, so it is not in the trains. |
| merge train | These pull requests merge one after another, in this order, without conflicts. |

`check-queue` answers *ready*, *blocked*, or *unknown* when something could not be evaluated, which is never a green light.

## Limits

- It finds merge conflicts, not logic errors: two pull requests can merge cleanly and still break the tests.
- The answer is only valid for the moment when you ask. Run it again when the branch or the queue changes.
- With rebase, it does not check that the commits of each pull request can be replayed one by one. GitHub shows that in the pull request.
- `merge=union` and the custom merge drivers of `.gitattributes` are ignored, because [GitHub ignores them too](https://github.com/orgs/community/discussions/9288).

## More

- [How it works, and why](./docs/design.md)
- [GitHub Action: workflows, permissions and security](./docs/github-action.md)

To work on the code: `npm ci`, `npm test` and `npm run typecheck`. To try your changes on any clone: `npm run build` and `node dist/cli/index.js analyze --cwd ../some-repo`.

[MIT](./LICENSE) © 2026 [Carlos May](https://github.com/CarlosMay7)
