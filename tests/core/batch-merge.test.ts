import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BatchMergeCoordinator, type MergeTask } from '../../src/core/batch-merge.js';
import { GitSandbox } from '../../src/core/git-sandbox.js';
import { breakGit } from '../helpers/broken-git.js';
import { Project } from '../helpers/project.js';
import { text } from '../helpers/text.js';

describe('BatchMergeCoordinator', () => {
  let project: Project;
  let base: string;
  let clean: string;
  let conflicting: string;
  let unrelated: string;

  beforeAll(() => {
    project = new Project({ 'app.ts': text() });
    clean = project.commit('clean', { parents: [project.sha('main')], files: { 'new.ts': 'new\n' } });
    conflicting = project.commit('conflicting', { parents: [project.sha('main')], files: { 'app.ts': text({ 2: 'a' }) } });
    unrelated = project.commit('unrelated', { parents: [], files: { 'app.ts': text() } });
    base = project.commit('main', { files: { 'app.ts': text({ 2: 'b' }) } });
  });
  afterAll(() => project[Symbol.dispose]());

  const tasks = (...heads: string[]): MergeTask[] => heads.map((theirs, i) => ({ id: `${i}`, ours: base, theirs }));

  async function evaluate(list: MergeTask[], options: { concurrency?: number; deadline?: number } = {}): Promise<string[]> {
    const sandbox = new GitSandbox(project.origin);
    try {
      const coordinator = new BatchMergeCoordinator({ sandbox, concurrency: options.concurrency });
      const results = await coordinator.evaluateBatch(list, options.deadline);
      expect([...results.keys()]).toEqual(list.map((task) => task.id));
      return [...results.values()].map((result) => result.status);
    } finally {
      sandbox.dispose();
    }
  }

  it.each([1, 4])('continues after a merge that makes git fail, with %i processes', async (concurrency) => {
    const heads = Array.from({ length: 8 }, () => [clean, conflicting, unrelated, clean]).flat();
    const expected = Array.from({ length: 8 }, () => ['clean', 'conflict', 'error', 'clean']).flat();
    expect(await evaluate(tasks(...heads), { concurrency })).toEqual(expected);
  });

  it('evaluates nothing when the time is over', async () => {
    expect(await evaluate(tasks(clean, clean), { deadline: Date.now() })).toEqual(['timeout', 'timeout']);
  });

  it('only accepts commits', async () => {
    await expect(evaluate(tasks('--upload-pack=x'))).rejects.toThrow('Invalid commit OID');
  });

  // The fake git is a shell script
  describe.skipIf(process.platform === 'win32')('when git misbehaves with one commit', () => {
    it('repeats once a merge that fails, because it can be temporary', async () => {
      const mark = path.join(project.dir, 'already-failed');
      const failOnce = `[ -f '${mark}' ] || { touch '${mark}'; echo 'fatal: unable to write file' >&2; exit 128; }`;
      breakGit(project.dir, `*${conflicting}*) ${failOnce} ;;`);
      try {
        const results = await evaluate(tasks(clean, conflicting, clean), { concurrency: 1 });
        expect(results).toEqual(['clean', 'conflict', 'clean']);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('is stopped when the session ends', async () => {
      breakGit(project.dir, '*) exec sleep 5 ;;');
      const sandbox = new GitSandbox(project.origin);
      try {
        const merge = new BatchMergeCoordinator({ sandbox }).evaluateBatch(tasks(clean));
        sandbox.dispose();
        await expect(merge).rejects.toThrow('aborted');
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each([
      ['is killed', 'kill -9 $$', 'error'],
      ['hangs', 'exec sleep 20', 'timeout'],
      ['prints something else', 'echo surprise; exit 0', 'error'],
    ])('only that merge is lost: git %s', async (_name, action, status) => {
      const pid = path.join(project.dir, 'pid');
      breakGit(project.dir, `*${unrelated}*) echo $$ > '${pid}'; ${action} ;;`);
      try {
        const heads = [clean, conflicting, clean, unrelated, clean, conflicting];
        const results = await evaluate(tasks(...heads), { concurrency: 1, deadline: Date.now() + 4000 });
        expect(results).toEqual(['clean', 'conflict', 'clean', status, 'clean', 'conflict']);
        expect(() => process.kill(Number(fs.readFileSync(pid, 'utf8')), 0), 'it is still running').toThrow('ESRCH');
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});
