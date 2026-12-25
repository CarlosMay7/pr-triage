import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** Settings pinned to Git's defaults, so that the user's own configuration cannot change a verdict. */
const PINNED_CONFIG: Readonly<Record<string, string>> = {
  'merge.default': 'text',
  'merge.directoryRenames': 'conflict',
  'merge.renames': 'true',
  'merge.renameLimit': '7000',
  'merge.renormalize': 'false',
  'core.attributesFile': '',
  'maintenance.auto': 'false', // a fetch must not start a gc in the user's repository
};

/**
 * Isolated view of the user's clone. Git reads the objects of the clone but writes the new ones to a temporary
 * directory, and the settings that can change the result of a merge are pinned.
 */
export class GitSandbox {
  public readonly repoDir: string;
  public readonly tempDir: string;
  public readonly config = PINNED_CONFIG;
  /**
   * Empty working tree for the merges. GitHub ignores .gitattributes, so a file with `merge=union` or with a
   * custom driver conflicts there even if it merges cleanly in a normal checkout.
   */
  public readonly emptyWorkTree: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly gitDir: string;
  private disposed = false;

  constructor(repoDir: string) {
    this.repoDir = path.resolve(repoDir);
    const paths = findGitPaths(this.repoDir);
    this.gitDir = paths.gitDir;
    this.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-triage-'));
    const objectsDir = path.join(this.tempDir, 'objects');
    fs.mkdirSync(objectsDir);
    this.emptyWorkTree = path.join(this.tempDir, 'empty');
    fs.mkdirSync(this.emptyWorkTree);

    this.env = {
      ...process.env,
      LC_ALL: 'C', // the errors are matched in English
      GIT_OBJECT_DIRECTORY: objectsDir,
      // Quoted, because the variable is a list and the path may contain its separator
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(paths.objectsDir),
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

  /** The environment for a git that runs in `emptyWorkTree`. */
  public getMergeEnv(): NodeJS.ProcessEnv {
    return { ...this.getEnv(), GIT_DIR: this.gitDir, GIT_WORK_TREE: this.emptyWorkTree };
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      fs.rmSync(this.tempDir, { recursive: true, force: true });
    } catch {
      // A leftover temp directory is harmless
    }
  }
}

/** Works from the root of the repository, a subdirectory, a linked worktree or a submodule. */
function findGitPaths(repoDir: string): { gitDir: string; objectsDir: string } {
  const args = ['rev-parse', '--path-format=absolute', '--git-dir', '--git-path', 'objects'];
  const res = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
  if (res.status === 0) {
    const [gitDir, objectsDir] = res.stdout.split('\n');
    return { gitDir, objectsDir };
  }
  if (res.error && fs.existsSync(repoDir)) throw new Error(`Could not run git: ${res.error.message}`);
  throw new Error(`Not a git repository: ${repoDir}${res.stderr ? ` (${res.stderr.trim()})` : ''}`);
}
