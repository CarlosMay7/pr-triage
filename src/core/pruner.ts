import type { GitRunner } from './git-runner.js';

/** The paths through which a PR can interact with another one. */
export interface PathProfile {
  /** Files that change on the base when the PR lands. */
  changedFiles: Set<string>;
  /** `changedFiles` plus the files of the PR's own diff, which Git also looks at when the branch is old. */
  files: Set<string>;
  /** Every directory above `files`. */
  parentDirs: Set<string>;
  /** Directories that stop existing: Git treats them as renamed and moves other PRs' new files. */
  vanishedDirs: Set<string>;
  /**
   * The PR touches something that the base has deleted or moved since the branch was created. Git looks for its
   * new name among all the new files, also the ones of other PRs, so any of them could change the result.
   */
  interactsWithAll: boolean;
}

/**
 * @param landed the base's tree before and after the PR lands
 * @param branches the base and the PR's head, when the PR was cut from an older base
 * @param timeout limit for the whole function, in milliseconds
 */
export async function buildPathProfile(
  runner: GitRunner,
  landed: [before: string, after: string],
  branches?: [base: string, head: string],
  timeout = Number.POSITIVE_INFINITY
): Promise<PathProfile> {
  const deadline = Date.now() + timeout;
  const git: RunGit = async (args, stdin) => {
    const res = await runner.exec(args, { stdin, timeout: deadline - Date.now() });
    if (res.exitCode !== 0) throw new Error(`git ${args[0]} failed (exit ${res.exitCode}): ${res.stderr.trim()}`);
    return res.stdout;
  };

  const result = await readDiff(git, ...landed);
  const profile: PathProfile = { ...result, changedFiles: result.files, interactsWithAll: false };
  if (!branches) return profile;

  const [base, head] = branches;
  // There are several merge bases when the two branches were merged into each other
  const mergeBases = (await git(['merge-base', '--all', base, head])).split('\n').filter(Boolean);
  for (const mergeBase of mergeBases) {
    const own = await readDiff(git, mergeBase, head);
    profile.files = profile.files.union(own.files);
    profile.parentDirs = profile.parentDirs.union(own.parentDirs);
    profile.vanishedDirs = profile.vanishedDirs.union(own.vanishedDirs);

    const meanwhile = await readDiff(git, mergeBase, base);
    profile.interactsWithAll ||=
      !own.files.isDisjointFrom(meanwhile.deletedFiles) || !own.parentDirs.isDisjointFrom(meanwhile.vanishedDirs);
  }
  return profile;
}

/** Whether two PRs could conflict. Only these pairs are merged: the others have nothing in common. */
export function canInteract(a: PathProfile, b: PathProfile): boolean {
  return (
    a.interactsWithAll ||
    b.interactsWithAll ||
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
