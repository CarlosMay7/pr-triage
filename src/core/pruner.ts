import type { GitRunner } from './git-runner.js';

/** How a PR can interact with another one. */
export interface PathProfile {
  /** Files that change on the base when the PR lands. */
  changedFiles: Set<string>;
  /** `changedFiles` plus the files of the PR's own diff, which Git also looks at when the branch is old. */
  files: Set<string>;
  /** Every directory above `files`. */
  parentDirs: Set<string>;
  /** Directories that stop existing: Git treats them as renamed and moves other PRs' new files. */
  vanishedDirs: Set<string>;
  /** Commits that are not in the base. When two PRs share one, Git compares them from it and not from the base. */
  commits: Set<string>;
  /** Its paths are not enough to know with which PRs it interacts. */
  interactsWithAll: boolean;
}

export interface PrChange {
  /** The base's tree before and after the PR lands. */
  landed: [before: string, after: string];
  commits: Set<string>;
  /** The base and the PR's head, when the PR was cut from an older base. */
  branches?: [base: string, head: string];
}

/** @param timeout limit for the whole function, in milliseconds */
export async function buildPathProfile(
  runner: GitRunner,
  { landed, commits, branches }: PrChange,
  timeout = Number.POSITIVE_INFINITY
): Promise<PathProfile> {
  const deadline = Date.now() + timeout;
  const git: RunGit = (args, stdin) => runner.read(args, { stdin, timeout: deadline - Date.now() });

  const result = await readDiff(git, ...landed);
  const profile: PathProfile = { ...result, changedFiles: result.files, commits, interactsWithAll: false };
  if (!branches) return profile;

  const [base, head] = branches;
  const mergeBases = (await git(['merge-base', '--all', base, head])).split('\n').filter(Boolean);
  // Two branches that were merged into each other have several: Git merges them into one that is not in the history
  if (mergeBases.length > 1) return { ...profile, interactsWithAll: true };

  const own = await readDiff(git, mergeBases[0], head);
  const meanwhile = await readDiff(git, mergeBases[0], base);
  return {
    ...profile,
    files: result.files.union(own.files),
    parentDirs: result.parentDirs.union(own.parentDirs),
    vanishedDirs: result.vanishedDirs.union(own.vanishedDirs),
    // The PR touches something that the base has deleted or moved since the branch was created. Git looks for its
    // new name among all the new files, also the ones of other PRs, so any of them could change the result.
    interactsWithAll:
      !own.files.isDisjointFrom(meanwhile.deletedFiles) || !own.parentDirs.isDisjointFrom(meanwhile.vanishedDirs),
  };
}

/** Whether two PRs could conflict. Only these pairs are merged: the others have nothing in common. */
export function canInteract(a: PathProfile, b: PathProfile): boolean {
  return (
    a.interactsWithAll ||
    b.interactsWithAll ||
    !a.commits.isDisjointFrom(b.commits) ||
    !a.files.isDisjointFrom(b.files) ||
    !a.files.isDisjointFrom(b.parentDirs) ||
    !b.files.isDisjointFrom(a.parentDirs) ||
    !a.vanishedDirs.isDisjointFrom(b.parentDirs) ||
    !b.vanishedDirs.isDisjointFrom(a.parentDirs)
  );
}

interface Diff {
  files: Set<string>;
  deletedFiles: Set<string>;
  parentDirs: Set<string>;
  vanishedDirs: Set<string>;
}

type RunGit = (args: string[], stdin?: string) => Promise<string>;

async function readDiff(git: RunGit, from: string, to: string): Promise<Diff> {
  const args = ['diff-tree', '-r', '--name-status', '--no-renames', '--ignore-submodules=none', '-z', from, to];
  const fields = (await git(args)).split('\0');
  const files = new Set<string>();
  const deletedFiles = new Set<string>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    files.add(fields[i + 1]);
    if (fields[i] === 'D') deletedFiles.add(fields[i + 1]);
  }
  const vanishedDirs = await missingDirs(git, to, [...parentDirsOf(deletedFiles)]);
  return { files, deletedFiles, parentDirs: parentDirsOf(files), vanishedDirs: new Set(vanishedDirs) };
}

/** Which of `dirs` do not exist in `tree`. */
async function missingDirs(git: RunGit, tree: string, dirs: string[]): Promise<string[]> {
  if (dirs.length === 0) return [];
  const names = dirs.map((dir) => `${tree}:${dir}\0`).join('');
  const types = (await git(['cat-file', '--batch-check=%(objecttype)', '-z'], names)).trimEnd().split('\n');
  // One line per directory, unless a name contains a line break: then assume that they all vanished,
  // which only costs a few extra merges
  return types.length === dirs.length ? dirs.filter((_, i) => types[i] !== 'tree') : dirs;
}

function parentDirsOf(files: Iterable<string>): Set<string> {
  const dirs = new Set<string>();
  for (const file of files) {
    for (let i = file.indexOf('/'); i !== -1; i = file.indexOf('/', i + 1)) dirs.add(file.slice(0, i));
  }
  return dirs;
}
