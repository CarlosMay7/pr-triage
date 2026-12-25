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

  const profile: PathProfile = {
    changedFiles: new Set(),
    files: new Set(),
    parentDirs: new Set(),
    vanishedDirs: new Set(),
  };
  await addDiff(git, profile, ...landed);
  profile.changedFiles = new Set(profile.files);
  if (branches) {
    const [base, head] = branches;
    // There are several merge bases when the two branches were merged into each other
    const mergeBases = (await git(['merge-base', '--all', base, head])).split('\n').filter(Boolean);
    for (const mergeBase of mergeBases) await addDiff(git, profile, mergeBase, head);
  }
  return profile;
}

/**
 * Whether two PRs could conflict. Only these pairs are merged; the rest are safe to skip because they
 * share no file, no file/directory path and no directory that one of them empties.
 */
export function canInteract(a: PathProfile, b: PathProfile): boolean {
  return (
    intersects(a.files, b.files) ||
    intersects(a.files, b.parentDirs) ||
    intersects(b.files, a.parentDirs) ||
    intersects(a.vanishedDirs, b.parentDirs) ||
    intersects(b.vanishedDirs, a.parentDirs)
  );
}

type RunGit = (args: string[], stdin?: string) => Promise<string>;

async function addDiff(git: RunGit, profile: PathProfile, from: string, to: string): Promise<void> {
  const args = ['diff-tree', '-r', '--name-status', '--no-renames', '--ignore-submodules=none', '-z', from, to];
  const fields = (await git(args)).split('\0');
  const dirsWithDeletions = new Set<string>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [status, file] = [fields[i], fields[i + 1]];
    profile.files.add(file);
    for (const dir of parentDirs(file)) {
      profile.parentDirs.add(dir);
      if (status === 'D') dirsWithDeletions.add(dir);
    }
  }
  for (const dir of await missingDirs(git, to, [...dirsWithDeletions])) profile.vanishedDirs.add(dir);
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

function intersects(a: Set<string>, b: Set<string>): boolean {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of small) if (large.has(item)) return true;
  return false;
}

function parentDirs(file: string): string[] {
  const dirs: string[] = [];
  for (let i = file.indexOf('/'); i !== -1; i = file.indexOf('/', i + 1)) dirs.push(file.slice(0, i));
  return dirs;
}
