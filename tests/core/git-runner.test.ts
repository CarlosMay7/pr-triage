import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitTimeoutError } from '../../src/core/budget.js';
import { GitRunner } from '../../src/core/git-runner.js';
import { GitSandbox } from '../../src/core/git-sandbox.js';
import { Project } from '../helpers/project.js';

describe('GitRunner', () => {
  let project: Project;
  let sandbox: GitSandbox;
  let runner: GitRunner;

  beforeAll(() => {
    project = new Project({ 'app.ts': 'app\n' });
    sandbox = new GitSandbox(project.clone);
    runner = new GitRunner(sandbox);
  });
  afterAll(() => {
    sandbox.dispose();
    project[Symbol.dispose]();
  });

  it('stops a command that takes too long', async () => {
    const slow = runner.exec(['-c', 'alias.wait=!sleep 2', 'wait'], { timeout: 100 });
    await expect(slow).rejects.toThrow(GitTimeoutError);
  });

  it.skipIf(process.platform === 'win32')('does not take for good a command that the system killed', async () => {
    const killed = await runner.exec(['-c', 'alias.die=!kill -9 $PPID', 'die']);
    expect(killed).toMatchObject({ exitCode: 128, stderr: expect.stringContaining('git was killed by SIGKILL') });
  });

  it.each([
    ['git version 2.39.5 (Apple Git-154)', true],
    ['git version 2.52.0.windows.1', true],
    ['git version 2.38.1', false],
    ['git version 1.99.9', false],
    ['git version 3.0.0', true],
  ])('%s: supported: %s', async (stdout, supported) => {
    class FakeRunner extends GitRunner {
      public override exec = async () => ({ stdout: `${stdout}\n`, stderr: '', exitCode: 0 });
    }
    const version = new FakeRunner(sandbox).getVersion();
    await (supported ? expect(version).resolves.toBe(stdout) : expect(version).rejects.toThrow('needs Git 2.39 or later'));
  });
});
