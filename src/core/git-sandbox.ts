import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Windows looks for a program in the current directory first, and a pull request can have a git.exe
process.env.NoDefaultCurrentDirectoryInExePath = '1';

/** Settings pinned so that the user's own configuration cannot change a verdict, or make Git write to the clone. */
const PINNED_CONFIG: Readonly<Record<string, string>> = {
  'merge.default': 'text',
  'merge.directoryRenames': 'conflict',
  'merge.renames': 'true',
  'merge.renameLimit': '7000',
  'merge.renormalize': 'false',
  'attr.tree': '',
  'core.attributesFile': '',
  'core.fsmonitor': 'false',
  // What a fetch would do in the clone besides downloading
  'maintenance.auto': 'false',
  'fetch.bundleURI': '',
  'core.hooksPath': '/dev/null',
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
   * Empty working tree for the merges, so that they give the same result as in GitHub, which ignores
   * .gitattributes (`merge=union`, custom drivers) and does not have the submodules.
   */
  public readonly emptyWorkTree: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly gitDir: string;
  private readonly controller = new AbortController();

  constructor(repoDir: string) {
    this.repoDir = path.resolve(repoDir);
    const paths = findGitPaths(this.repoDir);
    this.gitDir = paths.gitDir;
    this.tempDir = fs.mkdtempSync(path.join(path.resolve(os.tmpdir()), 'pr-triage-'));
    const objectsDir = path.join(this.tempDir, 'objects');
    fs.mkdirSync(objectsDir);
    this.emptyWorkTree = path.join(this.tempDir, 'empty');
    fs.mkdirSync(this.emptyWorkTree);
    // Without this file, Git reads the one of the clone's index or HEAD and opens the submodules that it has
    fs.writeFileSync(path.join(this.emptyWorkTree, '.gitmodules'), '');
    // The merges use tempDir as the common directory, because Git always applies the info/attributes of that one.
    // It needs refs/, and the settings of the clone to download files during the merges if the clone is partial
    fs.mkdirSync(path.join(this.tempDir, 'refs'));
    fs.copyFileSync(paths.configFile, path.join(this.tempDir, 'config'));

    this.env = {
      ...process.env,
      LC_ALL: 'C', // the errors are matched in English
      GIT_OBJECT_DIRECTORY: objectsDir,
      // Quoted, because the variable is a list and the path may contain its separator
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(paths.objectsDir),
      GIT_INDEX_FILE: path.join(this.tempDir, 'index'), // diff-tree reads it, although it does not need it
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_ATTR_NOSYSTEM: '1',
    };
    delete this.env.GIT_ATTR_SOURCE;
    // Added to the settings that the environment already has: a CI can pass the credentials like this
    let count = Number(process.env.GIT_CONFIG_COUNT ?? 0);
    for (const [key, value] of Object.entries(this.config)) {
      this.env[`GIT_CONFIG_KEY_${count}`] = key;
      this.env[`GIT_CONFIG_VALUE_${count}`] = value;
      count += 1;
    }
    this.env.GIT_CONFIG_COUNT = String(count);
  }

  /** Aborted by `dispose`, to stop the git processes that are still running. */
  public get signal(): AbortSignal {
    return this.controller.signal;
  }

  public getEnv(): NodeJS.ProcessEnv {
    if (this.signal.aborted) throw new Error('Cannot use disposed GitSandbox');
    return this.env;
  }

  /** The environment for a git that runs in `emptyWorkTree`. */
  public getMergeEnv(): NodeJS.ProcessEnv {
    return {
      ...this.getEnv(),
      GIT_DIR: this.gitDir,
      GIT_COMMON_DIR: this.tempDir,
      GIT_WORK_TREE: this.emptyWorkTree,
    };
  }

  public dispose(): void {
    if (this.signal.aborted) return;
    this.controller.abort();
    try {
      fs.rmSync(this.tempDir, { recursive: true, force: true });
    } catch {
      // A leftover temp directory is harmless
    }
  }
}

/** Works from the root of the repository, a subdirectory, a linked worktree or a submodule. */
function findGitPaths(repoDir: string): { gitDir: string; objectsDir: string; configFile: string } {
  const args = ['rev-parse', '--path-format=absolute', '--git-dir', '--git-path', 'objects', '--git-path', 'config'];
  const res = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
  if (res.status === 0) {
    const [gitDir, objectsDir, configFile] = res.stdout.split('\n');
    return { gitDir, objectsDir, configFile };
  }
  if (res.error && fs.existsSync(repoDir)) throw new Error(`Could not run git: ${res.error.message}`);
  throw new Error(`Not a git repository: ${repoDir}${res.stderr ? ` (${res.stderr.trim()})` : ''}`);
}
