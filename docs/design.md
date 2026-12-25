# How it works, and why

## The steps

```mermaid
flowchart LR
    A[Read the open PRs<br/>and the queue] --> B[Download their commits<br/>to a temporary store]
    B --> C[analyze]
    C --> D[Merge each PR<br/>into its base] --> E[Merge the pairs<br/>that could interact] --> F[Build the trains]
    B --> G[check-queue]
    G --> H[Land the queue<br/>one PR after another] --> I[Merge the candidate<br/>after it]
```

`src/triage.ts` and `src/merge-queue.ts` are the two commands. `src/session.ts` has what they share: checking the clone, downloading, and cleaning up. `src/core` only knows about Git, `src/github` about GitHub, and `src/formatters` about how the reports look.

## Decisions

### Merge real commits

The question is what GitHub will do, so every step does what GitHub does. After a clean merge, `git commit-tree` creates the commit that GitHub would create, and the next pull request is merged into it.

This matters for stacked pull requests. If #2 was created from the branch of #1, a merge commit keeps the history of #1, and #2 merges cleanly afterwards. A squash replaces that history with a new commit, and the same #2 can conflict. That is why the merge method is an option (`src/core/landing.ts`).

The order can matter too. If `main` has already copied a file to another directory, #1 deletes the old one, and #2 edits it from an older branch, there is a conflict only when #2 lands first. So when one of the branches is behind its base, the pair is merged in both orders, and the report says which one fails.

`tests/real-merges.test.ts` compares the results with `git merge` in a normal checkout, for every pair and train of a group of pull requests that rename, move, delete and edit the same files.

### Never touch the clone

Git writes to a temporary directory (`GIT_OBJECT_DIRECTORY`) and only reads the objects of the clone (`GIT_ALTERNATE_OBJECT_DIRECTORIES`). The pull requests are fetched by commit, without creating any reference. A reference in the clone to an object of the temporary directory would break `git fetch` and `git gc` as soon as that directory is deleted.

The base branch is read from the remote too. The local one can be behind, and then every answer would be about a branch that no longer exists.

### Give the same answer on every machine

`src/core/git-sandbox.ts` pins the settings that change the result of a merge, and runs the merges in an empty working tree, so that no `.gitattributes` applies. [GitHub ignores that file](https://github.com/orgs/community/discussions/9288): two pull requests that edit a `CHANGELOG.md merge=union` merge cleanly in a normal checkout, but they conflict in GitHub.

### Only merge the pairs that could conflict

With 100 pull requests there are 4,950 pairs, and most of them have nothing in common. `src/core/pruner.ts` compares the paths, and a pair is merged only if:

- they change the same file;
- one needs a directory where the other has a file;
- one empties a directory where the other has files: for Git the directory was renamed, and it moves the files of the other one;
- they share commits that are not in the base: Git compares them from those commits, and not from the base;
- one of the branches and the base were merged into each other, so Git has several commits to compare from;
- or one of them touches something that the base branch has deleted or moved since the branch was created. Git looks for the new name of that file among all the new files, so any other pull request can change the result.

This discards from 60% to 95% of the pairs in the repositories that we have tried.

### Check the trains step by step

Being compatible in pairs is not enough. If #1 moves `old/a.ts` to `new/`, #2 moves `old/b.ts` to `new/` and #3 adds `old/c.ts`, any two of them merge cleanly, but the three together conflict: the first two empty `old/`, and Git does not know where `c.ts` goes. So a pull request only joins a train after a real merge on top of it. For the same reason, `check-queue` merges the candidate after the whole queue.

### Say it when something fails

A conflict that is missing from the report is worse than an error. What could not be evaluated is always listed, the report is marked as partial, and `check-queue` answers *unknown* with exit code 2.

`src/core/batch-merge.ts` runs several merges in each `git merge-tree --stdin` process. When one of them crashes or hangs, it repeats that batch one merge at a time to find which one it was, and the others are not affected. The time limit is shared by all the phases, so one slow pull request cannot use it all.

## Git versions

Git 2.39 is the first one that can do several merges in one process (`merge-tree --stdin`). It is the version of Debian 12, and Ubuntu 24.04 has 2.43. The CI tests 2.39, 2.45 and the latest one.
