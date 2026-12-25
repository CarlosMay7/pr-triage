import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatMergeQueueConsole } from '../src/formatters/console.js';
import { breakGit } from './helpers/broken-git.js';
import { Project } from './helpers/project.js';
import { text } from './helpers/text.js';

describe('check-queue', () => {
  afterEach(() => void vi.unstubAllEnvs());

  it('is ready when the PR merges after all the queue', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'app.ts': text({ 1: 'one' }) } });
    project.openPr(2, { files: { 'app.ts': text({ 5: 'two' }) } });
    project.openPr(3, { files: { 'app.ts': text({ 9: 'three' }) } });
    project.queues.main = { prs: [2, 1] };

    const report = await project.checkQueue(3);

    expect(report).toMatchObject({
      branch: 'main',
      baseSha: project.sha('main'),
      verdict: 'ready',
      reasons: [],
      warnings: [],
      partial: false,
      queueEnabled: true,
      alreadyInQueue: false,
      candidateIsNoOp: false,
      queueEvaluation: { status: 'clean' },
    });
    expect(report.queueEntries.map((e) => [e.position, e.prNumber, e.evaluation.status])).toEqual([[1, 2, 'clean'], [2, 1, 'clean']]);
  });

  it('is blocked by a queued PR, and says which one and where', async () => {
    using project = new Project({ 'app.ts': text(), 'docs.md': text() });
    project.openPr(1, { files: { 'docs.md': text({ 1: 'one' }) } });
    project.openPr(2, { files: { 'app.ts': text({ 5: 'two' }) } });
    project.openPr(3, { files: { 'app.ts': text({ 9: 'three' }) } });
    project.openPr(4, { files: { 'app.ts': text({ 5: 'four' }), 'docs.md': text({ 1: 'four' }) } });
    project.queues.main = { prs: [1, 2, 3] };

    const report = await project.checkQueue(4);

    expect(report.verdict).toBe('blocked');
    expect(report.reasons).toEqual([
      'Conflicts with queued PR #1 (position 1) in docs.md',
      'Conflicts with queued PR #2 (position 2) in app.ts',
    ]);
    expect(report.queueEntries.map((e) => e.conflictsWithCandidate)).toEqual([['docs.md'], ['app.ts'], []]);
  });

  it('is blocked when it only conflicts with several queued PRs together', async () => {
    using project = new Project({ 'old/a.ts': text(), 'old/b.ts': text({ 1: 'b' }) });
    project.openPr(1, { rename: { 'old/a.ts': 'new/a.ts' } });
    project.openPr(2, { rename: { 'old/b.ts': 'new/b.ts' } });
    project.openPr(3, { files: { 'old/c.ts': 'c\n' } });

    project.queues.main = { prs: [1] };
    expect((await project.checkQueue(3)).verdict).toBe('ready');
    project.queues.main = { prs: [1, 2] };
    expect((await project.checkQueue(3)).verdict).toBe('blocked');
  });

  it('is blocked when it conflicts with the branch, as it is on GitHub', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'app.ts': text({ 5: 'one' }) } });
    project.commit('main', { files: { 'app.ts': text({ 5: 'main' }) } });

    const report = await project.checkQueue(1);

    expect(report).toMatchObject({ verdict: 'blocked', reasons: ['Conflicts with "main" in app.ts'], queueEvaluation: null });
  });

  it('works without a queue, and says so', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'app.ts': text({ 5: 'one' }) } });

    const report = await project.checkQueue(1);

    expect(report).toMatchObject({ verdict: 'ready', queueEnabled: false, queueEntries: [], queueEvaluation: null });
    expect(formatMergeQueueConsole(report)).toContain('"main" has no merge queue: PR #1 was only checked against the branch.');
  });

  it.each([
    ['MERGE', 'ready', []],
    ['SQUASH', 'blocked', []],
    ['REBASE', 'ready', [expect.stringContaining('Rebase is checked as a merge')]],
  ] as const)('uses the merge method of the queue: a PR stacked on a queued one, %s', async (mergeMethod, verdict, warnings) => {
    using project = new Project({ 'app.ts': text() });
    const parent = project.openPr(1, { files: { 'app.ts': text({ 5: 'one' }) } });
    project.openPr(2, { parents: [parent], files: { 'app.ts': text({ 5: 'one and two' }) } });
    project.openPr(3, { files: { 'three.ts': 'three\n' } });
    project.queues.main = { prs: [1, 3], mergeMethod };

    const report = await project.checkQueue(2);
    expect(report).toMatchObject({ verdict, mergeMethod: mergeMethod.toLowerCase(), warnings });

    const forced = await project.checkQueue(2, { mergeMethod: 'squash' });
    expect(forced).toMatchObject({ verdict: 'blocked', mergeMethod: 'squash' });
  });

  it('ignores what is behind it when it is already in the queue', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'app.ts': text({ 1: 'one' }) } });
    project.openPr(2, { files: { 'app.ts': text({ 5: 'two' }) } });
    project.openPr(3, { files: { 'app.ts': text({ 5: 'three' }) } });
    project.queues.main = { prs: [1, 2, 3] };

    const report = await project.checkQueue(2);

    expect(report).toMatchObject({ verdict: 'ready', alreadyInQueue: true });
    expect(report.queueEntries.map((e) => e.prNumber)).toEqual([1]);
  });

  it('leaves out a queued PR that GitHub will take out for its conflicts', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'app.ts': text({ 5: 'one' }) } });
    project.openPr(2, { files: { 'app.ts': text({ 5: 'two' }), 'new.ts': 'two\n' } });
    project.openPr(3, { files: { 'new.ts': 'three\n' } });
    project.queues.main = { prs: [1, 2] };

    const report = await project.checkQueue(3);

    expect(report.verdict).toBe('ready');
    expect(report.queueEntries[1].evaluation.status).toBe('conflict');
    expect(report.warnings).toEqual([expect.stringContaining('Queued PR #2 (position 2) conflicts with what is ahead of it')]);
  });

  it('never gives a green light when something could not be evaluated', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { parents: [], files: { 'orphan.ts': 'orphan\n' } });
    project.openPr(2, { files: { 'app.ts': text({ 5: 'two' }) } });
    project.queues.main = { prs: [1] };

    const incomplete = await project.checkQueue(2);
    expect(incomplete).toMatchObject({ verdict: 'unknown', partial: true });
    expect(incomplete.reasons).toEqual([expect.stringContaining('Queued PR #1 (position 1) was not taken into account')]);

    const outOfTime = await project.checkQueue(2, { timeBudgetMs: 0 });
    expect(outOfTime).toMatchObject({ verdict: 'unknown', partial: true, baseEvaluation: { status: 'timeout' } });
  });

  it.skipIf(process.platform === 'win32')('does not take for good a merge after the queue that failed', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'app.ts': text({ 5: 'one' }) } });
    const candidate = project.openPr(2, { files: { 'app.ts': text({ 5: 'two' }) } });
    project.queues.main = { prs: [1] };
    const intoTheBranch = `"${project.sha('main')} "*) ;;`;

    breakGit(project.dir, `${intoTheBranch} *" ${candidate}") kill -9 $$ ;;`);
    expect(await project.checkQueue(2)).toMatchObject({ verdict: 'unknown', partial: true, baseEvaluation: { status: 'clean' } });
    vi.unstubAllEnvs();

    // It conflicts with the queue, and then git fails when looking for the PR to blame
    const once = path.join(project.dir, 'once');
    breakGit(project.dir, `${intoTheBranch} *" ${candidate}") [ -e '${once}' ] && kill -9 $$; touch '${once}' ;;`);
    expect(await project.checkQueue(2)).toMatchObject({ verdict: 'blocked', reasons: ['Conflicts with the queue in app.ts'] });
  });

  it('knows a PR that changes nothing, and one that GitHub cannot merge', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: {} });
    project.openPr(2, { parents: [], files: { 'orphan.ts': 'orphan\n' } });

    expect(await project.checkQueue(1)).toMatchObject({ verdict: 'ready', candidateIsNoOp: true });
    expect(await project.checkQueue(2)).toMatchObject({
      verdict: 'blocked',
      reasons: ['It could not be merged into "main": the branches share no history'],
    });
  });

  it('does not accept a PR that is not open, and warns about drafts and other branches', async () => {
    using project = new Project({ 'app.ts': text() });
    project.commit('next', { parents: [project.sha('main')], files: { 'next.ts': 'next\n' } });
    project.openPr(1, { state: 'MERGED', files: { 'one.ts': 'one\n' } });
    project.openPr(2, { isDraft: true, files: { 'two.ts': 'two\n' } });

    expect(await project.checkQueue(1)).toMatchObject({ verdict: 'blocked', reasons: ['PR #1 is merged'] });
    expect(await project.checkQueue(2, { baseRef: 'next' })).toMatchObject({
      verdict: 'ready',
      branch: 'next',
      warnings: [expect.stringContaining('#2 is a draft'), expect.stringContaining('targets "main", but it was checked against "next"')],
    });
    await expect(project.checkQueue(2, { baseRef: 'gone' })).rejects.toThrow('Branch "gone" does not exist in acme/shop');
    await expect(project.checkQueue(99)).rejects.toThrow('Could not resolve to a PullRequest with the number of 99');
  });
});
