import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** Settings pinned to Git's defaults, so that the user's own configuration cannot change a verdict. */
const PINNED_CONFIG: Readonly<Record<string, string>> = {
  'merge.directoryRenames': 'conflict',
  'merge.renames': 'true',
  'merge.renameLimit': '7000',
  'merge.renormalize': 'false',
  'core.attributesFile': '',
  'maintenance.auto': 'false', // a fetch must not start a gc in the user's repository
};

/** What Git does when the driver named in .gitattributes is not installed, which is the case on GitHub. */
const DEFAULT_MERGE_DRIVER = 'git merge-file -q --marker-size=%L %A %O %B';

/**
 * Isolated view of the user's clone. Git reads the objects of the clone but writes the new ones to a temporary
 * directory, and the settings that can change the result of a merge are pinned.
 */
export class GitSandbox {
  public readonly repoDir: string;
  public readonly scratchObjDir: string;
  /** The pinned settings, plus the merge drivers that were replaced. */
  public readonly config: Readonly<Record<string, string>>;
  private readonly env: NodeJS.ProcessEnv;
  private disposed = false;

  constructor(repoDir: string) {
    this.repoDir = path.resolve(repoDir);
    const repoObjectsDir = findObjectsDir(this.repoDir);
    const drivers = listMergeDrivers(this.repoDir);
    this.config = { ...PINNED_CONFIG, ...Object.fromEntries(drivers.map((key) => [key, DEFAULT_MERGE_DRIVER])) };
    this.scratchObjDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-triage-objs-'));

    this.env = {
      ...process.env,
      LC_ALL: 'C', // the errors are matched in English
      GIT_OBJECT_DIRECTORY: this.scratchObjDir,
      // Quoted, because the variable is a list and the path may contain its separator
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(repoObjectsDir),
      GIT_NO_REPLACE_OBJECTS: '1',
    };
    // Added to the settings that the environment already has: a CI can pass the credentials like this
    let count = Number(process.env.GIT_CONFIG_COUNT ?? 0);
    for (const [key, value] of Object.entries(this.config)) {
      this.env[`GIT_CONFIG_KEY_${count}`] = key;
      this.env[`GIT_CONFIG_VALUE_${count}`] = value;
      count += 1;
    }
    this.env.GIT_CONFIG_COUNT = String(count);
  }

  public getEnv(): NodeJS.ProcessEnv {
    if (this.disposed) throw new Error('Cannot use disposed GitSandbox');
    return this.env;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      fs.rmSync(this.scratchObjDir, { recursive: true, force: true });
    } catch {
      // A leftover temp directory is harmless
    }
  }
}

/** Works from the root of the repository, a subdirectory, a linked worktree or a submodule. */
function findObjectsDir(repoDir: string): string {
  const args = ['rev-parse', '--path-format=absolute', '--git-path', 'objects'];
  const res = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
  if (res.status === 0) return res.stdout.trim();
  if (res.error && fs.existsSync(repoDir)) throw new Error(`Could not run git: ${res.error.message}`);
  throw new Error(`Not a git repository: ${repoDir}${res.stderr ? ` (${res.stderr.trim()})` : ''}`);
}

/** Names of the `merge.<driver>.driver` settings of the user. */
function listMergeDrivers(repoDir: string): string[] {
  const args = ['config', '--name-only', '-z', '--get-regexp', '^merge\\..+\\.driver$'];
  return spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' }).stdout.split('\0').filter(Boolean);
}
